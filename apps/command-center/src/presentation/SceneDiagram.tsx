import type { SceneId } from "./scenes.js";

interface DiagramState {
  linkUp: boolean;
  storedA: boolean;
  storedB: boolean;
  packet: boolean;
  receipt: boolean;
}

const STATES: Partial<Record<SceneId, DiagramState>> = {
  problem: { linkUp: false, storedA: false, storedB: false, packet: false, receipt: false },
  persistence: { linkUp: false, storedA: true, storedB: false, packet: false, receipt: false },
  restoration: { linkUp: true, storedA: true, storedB: false, packet: false, receipt: false },
  "store-forward": { linkUp: true, storedA: true, storedB: true, packet: true, receipt: false },
  "hop-receipt": { linkUp: true, storedA: false, storedB: true, packet: false, receipt: true },
};

function Node({ x, name, stored, caption }: { x: number; name: string; stored: boolean; caption: string }) {
  return (
    <g transform={`translate(${x} 70)`}>
      <rect className="pd-node" width="200" height="140" rx="18" />
      <text className="pd-node-name" x="100" y="40" textAnchor="middle">
        {name}
      </text>
      <rect className={`pd-store${stored ? " pd-store-on" : ""}`} x="50" y="62" width="100" height="40" rx="8" />
      <text className="pd-store-text" x="100" y="87" textAnchor="middle">
        {stored ? "bundle stored" : "empty"}
      </text>
      <text className="pd-node-cap" x="100" y="128" textAnchor="middle">
        {caption}
      </text>
    </g>
  );
}

/** Illustrative two-node diagram. Shapes are driven by the scene, not by live data. */
export function SceneDiagram({ scene }: { scene: SceneId }) {
  const s = STATES[scene];
  if (s === undefined) return null;
  const y = 140;
  return (
    <svg className="pres-diagram" viewBox="0 0 900 280" role="img" aria-label={`Diagram for scene: ${scene}`}>
      <line className={`pd-link${s.linkUp ? " pd-link-up" : ""}`} x1="250" y1={y} x2="650" y2={y} />
      {!s.linkUp && (
        <g className="pd-break">
          <line x1="430" y1={y - 22} x2="470" y2={y + 22} />
          <line x1="470" y1={y - 22} x2="430" y2={y + 22} />
        </g>
      )}
      <text className="pd-link-label" x="450" y={y - 34} textAnchor="middle">
        {s.linkUp ? "HTTP link available" : "link unavailable"}
      </text>
      {s.packet && <rect className="pd-packet" x="-12" y={y - 9} width="24" height="18" rx="4" />}
      {s.receipt && <circle className="pd-receipt" cx="0" cy={y} r="9" />}
      <Node x={50} name="Node A" stored={s.storedA} caption={scene === "hop-receipt" ? "queue entry settled" : "sender"} />
      <Node x={650} name="Node B" stored={s.storedB} caption="neighbor" />
    </svg>
  );
}
