
# RelayMesh — Product Definition

## 1. Product Vision

RelayMesh is an offline-first, store-and-forward communication and synchronization platform designed for environments where continuous network connectivity cannot be guaranteed.

It enables independent devices and applications to exchange information through intermediate relay nodes whenever communication opportunities become available.

**Vision:** Build communication infrastructure that continues operating even when the internet does not.

## 2. Inspiration

RelayMesh draws inspiration from the architectural principles of historical networking systems such as UUCP and FidoNet.

These systems demonstrated that computers could exchange information without requiring simultaneous connectivity.

RelayMesh brings this store-and-forward philosophy into a modern software architecture using persistent queues, independent nodes, secure message exchange and intelligent synchronization.

RelayMesh is not intended to reproduce these historical protocols. It modernizes their underlying principles.

## 3. Problem Statement

Modern applications commonly depend on continuous connectivity and centralized services.

This creates problems in:
- Disaster-affected regions.
- Remote and rural communities.
- Field operations with unreliable connectivity.
- Environments with intermittent or expensive internet access.
- Networks frequently affected by interruptions.

When connectivity disappears, information exchange and synchronization can stop.

RelayMesh addresses this problem by allowing nodes to operate independently and exchange stored information when a communication opportunity becomes available.

## 4. Target Users

Primary users:
- Disaster-response teams.
- Emergency coordinators.
- Local authorities.
- Remote community operators.
- Field personnel.

Potential future users:
- Healthcare outreach teams.
- Rural educational institutions.
- Maritime operations.
- Remote industrial facilities.
- Applications requiring offline-first synchronization.

## 5. Flagship Application

The initial application is a Disaster Response Coordination Platform powered by RelayMesh.

It demonstrates communication between three independent communities:

- Village A: Connected to the internet.
- Village B: Completely disconnected.
- Village C: Intermittently connected.

A rescue worker in Village B can create an emergency report while offline.

When B connects to C, the message is transferred and stored by C. Later, C forwards the message to A when connectivity becomes available.

The application must remain usable during disconnections.

## 6. Core Product Capabilities

### Offline-First Operation
- Create and update records without internet access.
- Persist local data.
- Maintain an outgoing message queue.
- Recover pending work after application or node restarts.

### Store-and-Forward Delivery
- Transfer messages between neighboring nodes.
- Store messages when destinations are unreachable.
- Forward messages through intermediate nodes.
- Prevent duplicate message processing.
- Track delivery acknowledgements.

### Intelligent Message Scheduling
- Support critical, high, normal and low priorities.
- Prioritize emergency information.
- Support message expiry and retry policies.
- Avoid starvation of lower-priority messages.

### Synchronization
- Exchange changes between independent nodes.
- Detect duplicate and conflicting updates.
- Preserve data consistency.
- Support deterministic merging where safe.
- Allow manual conflict resolution for critical contradictory updates.

### Security
- Authenticate participating nodes.
- Protect message confidentiality and integrity.
- Verify message authenticity.
- Prevent replay and unauthorized operations.

### Network Simulation
- Create independent nodes.
- Connect and disconnect nodes.
- Simulate network interruptions.
- Observe pending messages and delivery paths.
- Demonstrate multi-hop communication.

## 7. MVP Priorities

The first release must demonstrate:

1. Three independent relay nodes.
2. Independent persistent storage for each node.
3. Offline incident creation.
4. Persistent outgoing queues.
5. Multi-hop store-and-forward delivery.
6. Duplicate message detection.
7. Delivery acknowledgements.
8. Basic priority scheduling.
9. Secure message exchange.
10. A functional disaster-response dashboard.
11. An interactive network simulator.

Advanced capabilities should not compromise completion of these core requirements.

## 8. Product Constraints

- Software-only implementation.
- No mandatory physical hardware.
- The system must run locally on a developer machine.
- Network partitions must be reproducible through simulation.
- Nodes must not depend on a permanently available central server.
- Core synchronization logic must remain reusable independently of the disaster-response application.

## 9. Success Criteria

RelayMesh is successful when:

- A node can create information without connectivity.
- Information survives node restarts.
- A message can travel through an intermediate node.
- Delivery succeeds after connectivity is restored.
- Duplicate transmissions do not create duplicate application records.
- Critical messages receive scheduling priority.
- Users can inspect message delivery history.
- The disaster-response application remains usable offline.

## 10. Product Philosophy

- Connectivity is opportunistic, not guaranteed.
- Local operations should never require a remote server.
- Messages must be durable before transmission.
- Reliability is more important than superficial synchronization speed.
- Security must be considered throughout the architecture.
- Build a reusable networking foundation, not merely a single-purpose application.
