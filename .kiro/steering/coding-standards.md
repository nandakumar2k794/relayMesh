
# RelayMesh — Coding Standards

## 1. General Principles

- Use TypeScript for frontend, backend and shared packages.
- Prefer strict TypeScript configuration.
- Write modular, readable and maintainable code.
- Follow separation of concerns.
- Prefer composition over unnecessary inheritance.
- Avoid unnecessary abstractions.
- Use descriptive names for variables, functions, classes and types.
- Keep functions focused on one responsibility.
- Avoid duplicated business logic.

## 2. TypeScript Standards

- Enable strict mode.
- Avoid `any`; use explicit types or `unknown`.
- Define shared interfaces and types in appropriate modules.
- Use enums or string literal unions for fixed protocol values.
- Validate external data at runtime.
- Use explicit return types for important public APIs.
- Prefer immutable data where practical.

## 3. Project Organization

- Keep files organized by responsibility.
- Separate domain logic from infrastructure.
- Keep protocol definitions in the shared core package.
- Keep database access inside storage modules.
- Keep transport implementation inside transport adapters.
- Avoid circular dependencies.
- Do not import frontend code into backend packages.

## 4. Asynchronous Programming

- Use async/await.
- Handle rejected promises.
- Avoid blocking the Node.js event loop.
- Implement appropriate timeouts for network operations.
- Ensure interrupted operations leave storage in a consistent state.
- Never assume that an asynchronous operation will complete successfully.

## 5. Protocol and Messaging Rules

- Every message must have a stable, globally unique identifier.
- Every message must identify its originating node.
- Validate message structure before processing.
- Persist outgoing messages before attempting transmission.
- Make message processing idempotent.
- Detect and reject duplicate processing.
- Distinguish message receipt from destination delivery.
- Enforce message expiry and hop limits.
- Preserve message identity while forwarding.
- Do not silently discard messages.
- Record meaningful delivery and failure states.

## 6. Storage Rules

- Use SQLite for relay-node persistent storage.
- Use IndexedDB for browser-side offline persistence.
- Use transactions for related database operations.
- Handle database errors explicitly.
- Design database operations to survive application restarts.
- Use migrations for schema changes.
- Never assume in-memory queues are sufficient for reliable delivery.

## 7. Security Rules

- Never hardcode secrets, private keys or credentials.
- Never commit sensitive configuration files.
- Validate all external input.
- Authenticate trusted node communication.
- Verify signatures and message integrity.
- Use established cryptographic libraries.
- Do not invent custom encryption algorithms.
- Avoid logging decrypted sensitive payloads.
- Apply appropriate authorization checks.
- Protect against replay and malformed-message attacks.

## 8. Error Handling and Observability

- Use meaningful error types.
- Handle expected network failures gracefully.
- Distinguish temporary failures from permanent failures.
- Log message identifiers and node identifiers where useful.
- Never expose secrets in logs.
- Track retries, delivery attempts and forwarding history.
- Provide actionable error messages.
- Avoid empty catch blocks.

## 9. Testing Standards

Use Vitest for unit and integration tests.

Use Playwright for frontend end-to-end tests.

Test at least:
- Message creation.
- Message persistence.
- Direct delivery.
- Multi-hop forwarding.
- Duplicate detection.
- Acknowledgement handling.
- Node restart recovery.
- Message expiry.
- Priority scheduling.
- Interrupted connections.
- Invalid messages.
- Unauthorized nodes.
- Concurrent updates.

Use property-based testing where invariants can be expressed across many generated inputs.

Tests must verify observable behavior rather than merely checking implementation details.

## 10. Reliability and Distributed Systems

- Assume network partitions are normal.
- Assume messages can be delivered more than once.
- Assume connections can fail during transmission.
- Avoid relying on synchronized system clocks.
- Use deterministic conflict-resolution rules.
- Avoid race conditions in queue processing.
- Ensure retry operations cannot corrupt state.
- Do not claim exactly-once delivery.

## 11. Documentation

- Document public interfaces.
- Document protocol message structures.
- Explain non-obvious routing decisions.
- Update documentation when changing shared contracts.
- Include setup and execution instructions.
- Record important architectural decisions.

## 12. Kiro Development Instructions

Before implementing a feature:
1. Read the relevant steering documents.
2. Read the associated specification.
3. Identify dependencies and existing interfaces.
4. Propose a plan for complex changes.
5. Implement only the requested scope.
6. Run relevant tests.
7. Report changed files and test results.

Do not:
- Generate the entire application in one step.
- Invent undocumented protocol behavior.
- Change shared interfaces without considering dependent modules.
- Add dependencies without explaining why.
- Replace working implementations unnecessarily.
- Claim tests passed without executing them.
- Claim functionality exists when it is only a placeholder.

## 13. Definition of Done

A feature is complete only when:

- Its implementation matches the specification.
- Relevant tests pass.
- Error cases are handled.
- Security implications are considered.
- Documentation is updated where necessary.
- No unrelated functionality is broken.
