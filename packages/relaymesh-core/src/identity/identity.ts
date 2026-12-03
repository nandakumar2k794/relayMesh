import sodium from "libsodium-wrappers";
import type { NodeId } from "../protocol/schemas.js";

/**
 * Ed25519 node identity. The private key and seed are never properties of this
 * object; they live in module-private WeakMaps (see `getIdentitySeed`).
 */
export interface NodeIdentity {
  readonly nodeId: NodeId;
  readonly publicKey: Uint8Array;
  sign(bytes: Uint8Array): Uint8Array;
  toJSON(): { nodeId: NodeId; publicKey: string };
}

interface SecretMaterial {
  readonly seed: Uint8Array;
  readonly privateKey: Uint8Array;
}

const secrets = new WeakMap<NodeIdentity, SecretMaterial>();

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/**
 * Internal: build an identity from a 32-byte seed. Used by `generateIdentity`
 * and by key-file loading. Not exported from the package index.
 */
export async function identityFromSeed(seed: Uint8Array): Promise<NodeIdentity> {
  await sodium.ready;
  if (seed.length !== sodium.crypto_sign_SEEDBYTES) {
    throw new RangeError(`seed must be ${sodium.crypto_sign_SEEDBYTES} bytes`);
  }
  const ownSeed = Uint8Array.from(seed);
  const keypair = sodium.crypto_sign_seed_keypair(ownSeed);
  const privateKey = keypair.privateKey;
  const publicKey = keypair.publicKey;
  const nodeId = toHex(publicKey) as NodeId;
  const publicKeyBase64 = Buffer.from(publicKey).toString("base64");

  const identity: NodeIdentity = {
    nodeId,
    publicKey,
    sign(bytes: Uint8Array): Uint8Array {
      // sodium is guaranteed ready: an identity can only exist after `ready` resolved.
      return sodium.crypto_sign_detached(bytes, privateKey);
    },
    toJSON() {
      return { nodeId, publicKey: publicKeyBase64 };
    },
  };
  secrets.set(identity, { seed: ownSeed, privateKey });
  return identity;
}

/** Generate a new random Ed25519 identity. */
export async function generateIdentity(): Promise<NodeIdentity> {
  await sodium.ready;
  const seed = sodium.randombytes_buf(sodium.crypto_sign_SEEDBYTES);
  return identityFromSeed(seed);
}

/**
 * Internal accessor for key-file saving (task 4.2). Returns a copy of the seed,
 * or undefined if the identity was not created by this module.
 */
export async function getIdentitySeed(identity: NodeIdentity): Promise<Uint8Array | undefined> {
  await sodium.ready;
  const material = secrets.get(identity);
  return material === undefined ? undefined : Uint8Array.from(material.seed);
}
