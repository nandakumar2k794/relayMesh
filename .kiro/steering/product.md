
# RelayMesh — System Architecture

## 1. Architectural Overview

RelayMesh follows a modular, distributed, offline-first architecture.

The system consists of:

1. Disaster Response Application
2. RelayMesh Client / Local API
3. RelayMesh Synchronization Engine
4. Bundle and Routing Engine
5. Transport Adapters
6. Independent Relay Nodes
7. Persistent Local Storage

Each node operates independently and communicates with neighboring nodes when a connection becomes available.

There must be no mandatory central server in the message-delivery path.

## 2. Technology Stack

### Frontend
- React
- TypeScript
- Vite
- Progressive Web Application capabilities
- IndexedDB for browser-side local persistence

### Relay Runtime
- Node.js
- TypeScript
- Fastify for local APIs
- WebSocket and HTTP transports

### Persistence
- SQLite for independent relay-node storage
- IndexedDB for browser-local application data

### Message Serialization
- JSON during initial development and debugging.
- CBOR as the planned compact binary bundle format.

### Security
- libsodium for cryptographic operations.
- Authenticated node identities.
- Digital signatures and message integrity verification.
- End-to-end encryption.

### Testing
- Vitest for unit and integration testing.
- Playwright for application testing.
- Property-based testing for protocol invariants.

## 3. Monorepo Structure

The repository should follow this organization:

- apps/disaster-response/
  React application and disaster-response interface.

- packages/relaymesh-core/
  Reusable synchronization, message, routing and protocol logic.

- nodes/relay-agent/
  Independent Node.js relay-node runtime.

- tests/
  Cross-module and system-level tests.

- docs/
  Architecture, protocol and development documentation.

- .kiro/
  Kiro specifications, steering, hooks and custom agents.

Keep application-specific logic out of the reusable core package.

## 4. Major Components

### A. Disaster Response Application

Responsibilities:
- Display incidents and emergency reports.
- Create rescue requests.
- Manage resource availability.
- Display node connectivity.
- Display synchronization status.
- Show message delivery history.

The frontend must remain usable without internet access.

It must not communicate directly with remote relay databases.

### B. RelayMesh Client / Local API

Responsibilities:
- Accept local application changes.
- Persist local records.
- Convert application changes into protocol events.
- Submit events to the synchronization engine.
- Expose synchronization status to the frontend.

### C. Synchronization Engine

Responsibilities:
- Manage outgoing and incoming messages.
- Maintain durable queues.
- Detect duplicates.
- Track delivery state.
- Apply retry and expiry policies.
- Coordinate synchronization.
- Detect conflicting updates.

### D. Bundle and Routing Engine

Responsibilities:
- Construct and validate bundles.
- Identify source and destination nodes.
- Maintain message identifiers.
- Track forwarding history.
- Select eligible neighboring nodes.
- Prevent routing loops.
- Manage hop limits and message expiry.
- Generate delivery acknowledgements.

Implement a simple, testable routing strategy first.

### E. Priority Scheduler

Support four priority levels:

- CRITICAL
- HIGH
- NORMAL
- LOW

The scheduler must:
- Prefer higher-priority messages.
- Consider message expiry.
- Avoid starvation.
- Support retry backoff.
- Respect configured transfer limits.

### F. Transport Adapters

Initial transports:
- HTTP
- WebSocket

Transport adapters must be independent of message routing and application logic.

The architecture should allow future transport implementations without rewriting the synchronization engine.

### G. Independent Relay Nodes

Every node must have:
- A unique identity.
- Its own SQLite database.
- Its own incoming queue.
- Its own outgoing queue.
- A known-neighbor registry.
- A message deduplication mechanism.
- A forwarding history.
- Its own synchronization state.

No node should require another node's database to operate.

## 5. Message Lifecycle

Every application event follows this lifecycle:

1. An application creates or updates a record.
2. The local API validates the operation.
3. The event is persisted locally.
4. A message bundle is constructed.
5. The bundle enters the outgoing queue.
6. The scheduler selects an eligible message.
7. A transport sends it to a neighboring node.
8. The receiving node validates and persists it.
9. Duplicate detection is performed.
10. The node acknowledges receipt.
11. The receiving node forwards the message when appropriate.
12. Delivery status is updated when the destination confirms receipt.

A transport acknowledgement must not be confused with final destination delivery.

## 6. Storage Architecture

Each relay node maintains independent persistent storage.

Initial logical entities:

- nodes
- neighbors
- messages
- outgoing_queue
- incoming_queue
- delivery_receipts
- forwarding_history
- application_events
- synchronization_metadata

Use SQLite transactions for operations that must update related records atomically.

Messages must be persisted before transmission.

Do not remove a message simply because a transport connection was established.

## 7. Reliability Requirements

- Assume connections can disappear at any time.
- Persist messages before sending.
- Make message processing idempotent.
- Detect duplicates using stable message identifiers.
- Use retry with exponential backoff.
- Support message expiration.
- Enforce configurable hop limits.
- Recover pending queues after restart.
- Distinguish hop-level receipt from end-to-end delivery.

Design delivery semantics around at-least-once transmission with idempotent processing. Do not claim exactly-once network delivery.

## 8. Conflict Resolution

Independent nodes may modify the same record while disconnected.

The synchronization architecture should support:
- Event identity.
- Causal metadata.
- Version vectors for detecting concurrent changes.
- Deterministic merges for non-conflicting fields.
- Explicit conflict records for critical contradictory changes.

Do not use wall-clock timestamps alone to determine the correct version of conflicting records.

## 9. Security Architecture

- Assign identities to relay nodes.
- Authenticate communication between trusted nodes.
- Sign messages or authenticated metadata.
- Encrypt application payloads end-to-end.
- Validate message integrity before processing.
- Prevent replay attacks.
- Enforce message expiry and storage limits.
- Keep private keys outside source control.
- Ensure intermediate relay nodes cannot read encrypted application payloads.

## 10. Network Simulation

The simulator must model:

- Multiple independent nodes.
- Available and unavailable connections.
- Bandwidth limits.
- Latency.
- Packet loss.
- Connection interruptions.
- Message queues.
- Forwarding paths.
- Delivery acknowledgements.

Use independent node processes and logical network links for the local demonstration.

Do not simulate network failure by simply hiding UI elements; the underlying transport and forwarding behavior must actually be affected.

## 11. Architectural Boundaries

- The frontend must not contain relay-routing logic.
- The core package must not depend on React.
- Relay agents must not depend on frontend components.
- Transport adapters must not contain application-specific business rules.
- Storage operations must be separated from routing decisions.
- Protocol contracts must be shared across modules.

## 12. Development Strategy

Implement in this order:

1. Shared protocol types and node identity.
2. Independent node storage.
3. Local message creation and persistent queues.
4. Direct node-to-node delivery.
5. Multi-hop store-and-forward.
6. Duplicate detection and acknowledgements.
7. Priority scheduling and expiry.
8. Security.
9. Disaster-response application.
10. Network simulation and integration testing.

Do not implement all modules simultaneously without agreed interfaces and contracts.
