# MathGraph MCP — Architecture

**Status:** Proposed implementation specification (not an implemented system)  
**Version:** 0.1.0  
**Date:** 2026-12-19  
**Audience:** Human developers, AI coding agents, maintainers and reviewers  
**Scope:** Local web application + official Desmos JavaScript API first; authorized browser extension later.

## 1. Purpose

Build a reusable, model-independent MCP server that lets AI agents create, inspect, calculate, edit and validate interactive mathematical graphs and simulations. The user and agent should be able to work on the same graph. Desmos provides the mathematical rendering and evaluation engine; this project provides the orchestration, synchronization, persistence and standardized tool interface.

A user should be able to ask a compatible agent to create projectile motion, a probability distribution, a Fourier approximation or another simulation, see the result in an interactive calculator, adjust parameters manually, and ask the agent to modify the graph again.

The initial product is a **local-first modular monolith** with a browser UI that embeds the official Desmos calculator. Later integration with the actual Desmos website must be implemented as a separate, capability-aware adapter, subject to authorization and documented or otherwise permitted integration methods.

### 1.1 Goals

- Model-independent MCP tools usable by compatible clients, including custom non-LLM clients.
- Interactive 2D graphs, functions, inequalities, parametric curves, sliders, tables, and supported calculator actions.
- Bidirectional human/agent editing, including inspection of user-created expressions.
- Persistent graph identity, snapshots, revisions, import/export and recoverable edits.
- Deterministic, schema-validated command execution with meaningful results.
- Mathematical diagnostics, evaluated numerical/list values and screenshots.
- Local installation on Windows, Linux and macOS; no mandatory cloud services or built-in LLM.
- Stable calculator adapter boundary permitting future integrations.

### 1.2 Non-goals for V1

- Reimplementing Desmos or copying its proprietary website interface.
- Controlling desmos.com tabs, saving to Desmos accounts, or publishing Desmos share links.
- Public multi-tenant hosting, collaborative CRDT editing, distributed microservices, 3D/geometry calculators, RAG, AI-generated code execution or built-in agent orchestration.
- Guaranteed offline operation: the official API may need network access and an appropriately licensed API key.
- General symbolic algebra or numerical simulation engine. External mathematical solvers may be added separately.

### 1.3 Licensing gate

Use a legitimately issued Desmos API key and comply with its terms. Personal prototyping is distinct from public production distribution. Desmos differentiates basic versus full integration; commercial full integration covers programmatic/LLM graph generation. Open-sourcing this project's code does not license Desmos software or establish permission to redistribute a public integration. Confirm the proposed distribution model with Desmos Studio before publishing.

The official API controls embedded calculator instances; it does not establish a supported interface for arbitrary existing desmos.com tabs. Do not rely on reverse engineering or circumvention. V2 is contingent on a permitted and feasible mechanism.

## 2. Architecture decisions

| Decision | Selected approach | Rationale |
|---|---|---|
| Runtime / language | Node.js LTS + TypeScript strict mode | Browser/server shared contracts |
| MCP | Official TypeScript SDK v2, pinned compatible release | Protocol interoperability; avoid mixing SDK versions |
| Structure | Modular monolith, workspace packages | Separation of concerns without distributed-system complexity |
| Calculator | Official Desmos GraphingCalculator API | Existing tested mathematical engine |
| UI | React + Vite, original workspace shell | Browser-native calculator |
| Communication | MCP stdio or Streamable HTTP externally; WebSocket internally | Agent compatibility and bidirectional calculator control |
| Persistence | SQLite with migrations, one writer in daemon | Local-first durability |
| Domain model | Versioned GraphSpec plus opaque native snapshot | Portable semantic editing and faithful restoration |
| Graph mutations | Typed command batches | Fewer tool calls, predictable validation |
| Concurrency | Per-graph queue + optimistic revisions | Avoid lost updates |
| Extensibility | Adapter interface + capability negotiation | Embedded, mock, later extension |
| Testing | Vitest + Playwright + MCP Inspector | Unit, contract and real-browser verification |
| Distribution | Local npm CLI; optional remote integration later | No required cloud backend |

## 3. System context

```mermaid
flowchart TD
    U[User] <-->|Manual edits| WEB[Local web workspace]
    A[Compatible AI host] <-->|MCP stdio| GW[MCP gateway]
    A <-->|Optional Streamable HTTP| D[Workspace daemon]
    GW <-->|Authenticated local IPC| D
    D --> MCP[Tool and application services]
    MCP --> CORE[Graph domain and command processor]
    CORE --> SESS[Session and revision managers]
    SESS --> STORE[(SQLite)]
    SESS --> AD[Calculator adapter registry]
    AD <-->|Authenticated WebSocket| WEB
    WEB --> CTRL[Browser calculator controller]
    CTRL --> DES[Official Desmos API]
    AD -. Future authorized connection .-> EXT[Browser extension adapter]
```

The actual Desmos calculator runs in a browser DOM, not in Node.js. The Node-side embedded adapter is a proxy for that calculator. Do not import the browser API into the domain layer.

### 3.1 Deployment and process lifetime

Final V1 architecture:
- One persistent daemon per local workspace. It hosts the frontend, graph services, SQLite and the calculator bridge.
- A lightweight stdio MCP gateway per client forwards requests to that daemon without owning the graph database.
- Optional local Streamable HTTP MCP endpoint uses the same service layer.
- Browser tabs connect/disconnect independently. Closing one AI conversation must not destroy the graph.

The first vertical slice may combine the gateway and daemon in one process; split them before testing multi-client persistence. Do not run independent database writers in each gateway.

Proposed CLI (not existing commands): `mathgraph start`, `mathgraph open`, `mathgraph status`, `mathgraph mcp`, `mathgraph stop`.
- Default loopback: `127.0.0.1:4317`; configurable if busy.
- Frontend: `http://127.0.0.1:4317/`.
- Browser bridge: `ws://127.0.0.1:4317/bridge`.
- Optional MCP HTTP endpoint: `http://127.0.0.1:4317/mcp`.
- Local IPC may use authenticated loopback HTTP or OS-specific sockets/pipes.
- Use a lock or OS-level singleton mechanism so only one daemon owns a workspace; stale locks must be recovered safely.
- A cloud-hosted AI client cannot ordinarily access localhost directly; use a supported secure tunnel or authorized remote deployment later. Never expose a local endpoint publicly by default.

## 4. Modules and dependency rules

```text
mathgraph-mcp/
  apps/
    daemon/                 # HTTP, WebSocket, process lifecycle
    mcp-server/             # tool registration, stdio gateway
    web/                    # React UI, browser Desmos controller
    extension/              # V2 only
  packages/
    graph-core/              # GraphSpec, operations, validation
    graph-service/           # use cases, sessions, revisions, queues
    adapter-contract/        # calculator contracts/capabilities
    adapter-embedded/        # Node-side WebSocket proxy
    adapter-mock/            # deterministic test adapter
    adapter-extension/       # V2 only
    bridge-protocol/         # message schemas and error envelopes
    persistence/             # repository implementation, migrations
    simulation-examples/     # reusable GraphSpec fixtures
  tests/
    unit/
    contract/
    integration/
    e2e/
    agent-evaluations/
  docs/
    Architecture.md
    decisions/
    graph-spec.md
    bridge-protocol.md
    tool-reference.md
    security.md
  package.json
  tsconfig.base.json
  README.md
  LICENSE
```

| Module | Owns | Must not own |
|---|---|---|
| graph-core | Domain schema, typed commands, pure validation | Browser, MCP, transport, SQL |
| graph-service | Application orchestration, authorization checks, queues, revision policy | React or concrete Desmos APIs |
| adapter-contract | Shared adapter types, supported capabilities | Implementations |
| bridge-protocol | Runtime schemas, message envelopes and compatibility | Calculator-specific behavior |
| adapter-embedded | Proxy calls and connection errors | Graph persistence or MCP tools |
| apps/web | Calculator initialization, API mapping, user-facing UI | Authoritative revision allocation, direct database writes |
| persistence | SQLite repositories and migrations | Tool handlers, browser operations |
| apps/mcp-server | Protocol registration, argument conversion, results | Direct calculator calls or SQL |
| apps/daemon | Composition root, connections, auth and service lifetime | Mathematical reasoning |
| simulation-examples | Examples and fixtures | Agent orchestration |

Dependencies point inward toward contracts and domain logic. Use dependency injection, explicit interfaces and composition at executable entry points. Avoid circular imports and a shared mutable global calculator.

## 5. Domain model

### 5.1 Identity

| Identifier | Meaning |
|---|---|
| graphId | Stable persisted project UUID |
| sessionId | Live attachment of a calculator to a graph |
| calculatorId | Calculator instance identity |
| connectionId | Specific transport connection (changes on reconnect) |
| clientId | Authenticated actor identity |
| revision | Monotonic committed graph version |
| requestId | Transport correlation ID, scoped to a connection |
| idempotencyKey | Mutation retry identity, scoped to actor and graph |
| eventSequence | Ordered browser event counter within an attachment epoch |

V1 allows one authoritative writable calculator per graph. Different graphs may have independent sessions; additional views of the same graph are read-only until explicit ownership transfer. Do not silently select a graph based on the last active tab.

### 5.2 GraphSpec v1

GraphSpec is the application's normalized editable document, not the native Desmos state format. Zod runtime schemas are the source of truth for wire validation; infer public TypeScript types from them. Example shape:

```typescript
type GraphBounds = {
  left: number; right: number; bottom: number; top: number;
};
type MathExpression = {
  id: string;
  type: "expression";
  latex: string;
  color?: string;
  hidden?: boolean;
  sliderBounds?: { min: string; max: string; step?: string };
  parametricDomain?: { min: string; max: string };
};
type TableExpression = {
  id: string;
  type: "table";
  columns: Array<{ latex: string; values: string[]; color?: string }>;
};
type GraphExpression = MathExpression | TableExpression;
interface GraphSpec {
  schemaVersion: "1.0";
  id: string;
  title: string;
  description?: string;
  calculatorType: "graphing";
  expressions: GraphExpression[];
  viewport: GraphBounds;
  settings: { showGrid?: boolean };
  metadata?: { tags?: string[]; simulationType?: string };
}
```

Extend with supported styling, actions, labels, folders and notes only after verifying official public API creation/readback behavior. Use discriminated unions instead of accepting arbitrary properties. The graph revision is stored in the containing record, not duplicated in GraphSpec.

Invariants:
- IDs unique and stable within a graph; update existing IDs rather than creating duplicates.
- Bounds finite, ordered and within configured resource constraints.
- Validate expression lengths, list/table sizes and batch counts.
- Preserve LaTeX as a string; do not interpret it as executable JavaScript.
- Do not guess how unsupported types serialize.
- Version schema and implement migrations for breaking changes.

Example:

```json
{
  "schemaVersion": "1.0",
  "id": "graph_example",
  "title": "Interactive quadratic",
  "calculatorType": "graphing",
  "expressions": [
    {"id":"coefficient_a","type":"expression","latex":"a=1",
     "sliderBounds":{"min":"-5","max":"5","step":"0.1"}},
    {"id":"curve","type":"expression","latex":"y=ax^2","color":"#2563eb"}
  ],
  "viewport":{"left":-10,"right":10,"bottom":-10,"top":10},
  "settings":{"showGrid":true}
}
```

### 5.3 Native state and ownership

The native value returned by Desmos `getState()` is opaque. Store it alongside the normalized GraphSpec and API/adapter version. Never edit undocumented fields or treat native snapshots as interchangeable with GraphSpec.

- During a live attachment, the browser calculator is authoritative for currently displayed mathematical content.
- The daemon is authoritative for graph identity, committed revisions, access rights and durable history.
- During disconnection, only the last committed snapshot is available. Mark reads as cached and do not claim live evaluation.
- Prefer a compatible native snapshot for exact restore. On another adapter, reconstruct supported GraphSpec fields and report any unsupported or lossy content.
- A GraphSpec export is not automatically a native desmos.com graph file or share URL.

## 6. Adapter contract

The interface below is a proposed TypeScript contract. Keep implementation-specific objects out of it.

```typescript
interface CalculatorCapabilities {
  readExpressions: boolean;
  writeExpressions: boolean;
  editViewport: boolean;
  sliders: boolean;
  tables: boolean;
  actions: boolean;
  evaluate: boolean;
  validate: boolean;
  snapshot: boolean;
  restore: boolean;
  screenshot: boolean;
  accountSave: boolean;
  publishShareLink: boolean;
}
interface CalculatorAdapter {
  readonly type: string;
  readonly sessionId: string;
  isConnected(): boolean;
  getCapabilities(): Promise<CalculatorCapabilities>;
  readGraph(): Promise<CalculatorGraphView>;
  applyOperations(request: CalculatorOperationRequest): Promise<CalculatorOperationResult>;
  evaluate(latex: string): Promise<EvaluationResult>;
  validate(): Promise<ValidationResult>;
  captureState(): Promise<unknown>;
  restoreState(state: unknown): Promise<void>;
  screenshot(options: ScreenshotOptions): Promise<ScreenshotResult>;
  disconnect(): Promise<void>;
}
```

Define referenced result types in the adapter contract; include normalized expressions/settings/diagnostics, optional native snapshots, correlation metadata, and explicit outcomes. Transport and persistence identifiers stay in envelopes, not in raw calculator expressions.

Implementations:
1. EmbeddedDesmosAdapter — forwards validated messages to a locally embedded calculator.
2. MockCalculatorAdapter — deterministic fixture implementation for core and MCP tests; never silently masquerades as live Desmos.
3. BrowserExtensionAdapter — future authorized live tab integration.

Check capabilities before dispatch. Return UNSUPPORTED_CAPABILITY rather than silently falling back or inventing data. No account-save or share-link tool in V1.

## 7. MCP public contract

Use stable snake_case tool names, camelCase JSON fields and explicit graph IDs. Tools return structured machine-readable results plus appropriate text or image content. Use documented SDK error semantics and read/write annotations where supported; annotations are not security controls.

| Tool | Input | Expected result |
|---|---|---|
| create_graph | title, optional initial GraphSpec | graphId, revision, status |
| list_graphs | optional status | graph summaries |
| get_graph | graphId | GraphSpec, revision, live/cached flag, capabilities |
| open_graph | graphId | local viewer URL, attachment status |
| apply_operations | graphId, expectedRevision, operations, idempotencyKey, optional validationMode | committed revision, diagnostics |
| set_slider | graphId, expressionId, value, expectedRevision, idempotencyKey | updated value and revision |
| undo_graph | graphId, expectedRevision, idempotencyKey | new revision restoring prior content |
| evaluate_expression | graphId, latex | number/list/undefined/error/timeout, evaluated revision |
| validate_graph | graphId | diagnostics and revision |
| get_screenshot | graphId, optional dimensions | MCP image content, revision |
| save_snapshot | graphId, label | snapshotId, revision |
| restore_snapshot | graphId, snapshotId, expectedRevision, idempotencyKey | committed new revision |
| export_graph | graphId, format | GraphSpec or supported snapshot data |
| import_graph | validated graph data | new graphId, revision |

MVP first four tools: create_graph, apply_operations, get_graph, validate_graph. Add open_graph early if needed by the user to attach a calculator. Create may return a persisted but disconnected graph; do not implicitly execute a batch against a nonexistent calculator. Require attachment before live mutation or evaluation.

Optional resources: desmos://documentation/syntax, desmos://graphs/{graphId}, desmos://graphs/{graphId}/expressions. Optional prompts: create_mathematical_simulation, repair_graph, explain_graph. Tools alone must remain sufficient.

## 8. Command and result schemas

```typescript
type GraphOperation =
  | { op: "upsert_expression"; expression: GraphExpression }
  | { op: "remove_expression"; expressionId: string }
  | { op: "set_slider"; expressionId: string; value: number }
  | { op: "set_viewport"; bounds: GraphBounds }
  | { op: "update_settings"; settings: GraphSpec["settings"] };

interface ApplyOperationsInput {
  graphId: string;
  expectedRevision: number;
  idempotencyKey: string;
  validationMode?: "strict" | "draft";
  operations: GraphOperation[];
}
```

Slider updates must target a recognized editable scalar definition, not perform arbitrary textual replacement. Preserve its ID/config and confirm the resulting value. If the adapter cannot reliably identify it, return UNSUPPORTED_CAPABILITY or INVALID_INPUT.

Example:

```json
{
  "graphId":"graph_001",
  "expectedRevision":3,
  "idempotencyKey":"edit_aa72",
  "validationMode":"strict",
  "operations":[
    {"op":"upsert_expression","expression":{"id":"a","type":"expression","latex":"a=2"}},
    {"op":"upsert_expression","expression":{"id":"curve","type":"expression","latex":"y=ax^2"}}
  ]
}
```

Success:
```json
{"status":"committed","graphId":"graph_001","previousRevision":3,"revision":4,
 "appliedOperations":2,"diagnostics":[]}
```

Failure:
```json
{"status":"rejected","code":"REVISION_CONFLICT","message":"Graph changed since your last read.",
 "expectedRevision":3,"currentRevision":4,"retryable":true}
```

Stable domain errors: INVALID_INPUT, UNAUTHORIZED, GRAPH_NOT_FOUND, SESSION_NOT_READY, GRAPH_BUSY, REVISION_CONFLICT, IDEMPOTENCY_CONFLICT, UNSUPPORTED_CAPABILITY, EXPRESSION_ERROR, EVALUATION_TIMEOUT, BRIDGE_TIMEOUT, EXECUTION_UNCERTAIN, PERSISTENCE_ERROR. Include safe actionable details, never secrets or internal stack traces.

## 9. Mutation workflow and failure semantics

```mermaid
sequenceDiagram
    participant A as Agent
    participant D as Daemon
    participant B as Browser controller
    participant S as SQLite
    A->>D: apply_operations(expectedRevision, key)
    D->>D: Auth, queue, idempotency, revision
    D->>S: Record pending operation
    D->>B: Apply validated batch
    B->>B: Snapshot, check local version, apply, analyze
    B-->>D: Result, actual state, diagnostics
    D->>S: Commit revision + operation result
    D-->>B: Acknowledge committed revision
    D-->>A: Committed result
```

Implementation rules:
1. Authenticate actor and authorize graph access. Parse and enforce bounds.
2. Acquire per-graph mutation lock. Check idempotency record first; replay completed result for the same request hash, reject same key with different payload. Pending/uncertain entries require reconciliation.
3. Check expectedRevision and reconcile pending user edits; require ready adapter and capabilities.
4. Record pending operation durably, capture pre-operation calculator state and local event sequence.
5. Execute a bounded batch; prevent or detect overlapping manual changes.
6. Await analysis of affected expressions and read back actual calculator state.
7. In strict mode roll back on newly introduced unexpected errors if safe; draft mode may commit incomplete expressions with diagnostics.
8. Commit GraphSpec, native state, new revision and operation outcome in one SQLite transaction; acknowledge revision to browser.
9. Release lock and return confirmed result. If operation may have applied but final state is unknown, return EXECUTION_UNCERTAIN.

This is application-level atomic-style behavior, not a true ACID transaction across browser and database. Never claim success merely because a command was sent. Never blindly retry uncertain writes or overwrite later human edits during rollback. Reconcile by reading the actual calculator and comparing pre-state, intended operation and observed state. Preserve conflicting snapshots for user review.

## 10. Bridge protocol

Versioned internal WebSocket JSON envelopes. This is not a second MCP implementation.

```json
{"protocolVersion":1,"type":"request","requestId":"req_1","sessionId":"s1",
 "method":"calculator.apply_operations","params":{"expectedRevision":3,"operations":[]}}
```
```json
{"protocolVersion":1,"type":"response","requestId":"req_1",
 "result":{"status":"applied","expressions":[],"diagnostics":[]}}
```
```json
{"protocolVersion":1,"type":"event","sessionId":"s1","event":"calculator.changed",
 "payload":{"source":"user","eventSequence":19,"baseRevision":3}}
```

The example change event omits state/diff payload for brevity; real changes must include the bounded data necessary to reconcile them. The browser handshake includes adapter kind, capabilities, calculator ID and connection epoch. Assign session ownership on the server after pairing. Reject nonmatching sessions, stale epochs, invalid messages and unknown methods.

| Message | Direction |
|---|---|
| session.attach / session.detach | browser to daemon |
| calculator.read | daemon to browser |
| calculator.apply_operations | daemon to browser |
| calculator.validate / evaluate | daemon to browser |
| calculator.capture_state / restore_state | daemon to browser |
| calculator.screenshot | daemon to browser |
| calculator.changed | browser to daemon |
| graph.committed | daemon to browser |

Use correlation IDs, bounded in-flight requests, heartbeats, deadlines, cancellation where supported and payload limits. Reject pending promises on disconnect. Use binary WebSocket payloads or bounded base64 image content with correlation IDs; do not include large screenshots in graph events.

## 11. Browser integration and synchronization

Browser controller owns the calculator instance and maps GraphSpec explicitly to documented API methods.

| Operation | Desmos API |
|---|---|
| expression create/update | setExpression / setExpressions |
| delete | removeExpression / removeExpressions |
| inspect | getExpressions |
| viewport | setMathBounds |
| settings | updateSettings |
| opaque state | getState / setState |
| evaluations | HelperExpression |
| diagnostics | observed expressionAnalysis |
| images | screenshot / asyncScreenshot |
| manual changes | observeEvent("change", callback) |
| cleanup | destroy, documented observer cleanup |

Initialize once per mounted calculator container; do not recreate it on React re-render. Cleanup observers, timers, helpers and calculator on unmount. Never expose arbitrary page JavaScript execution.

Desmos change events distinguish user-initiated changes from API changes. Track in-flight operations and event sequence numbers in addition to isUserInitiated. Debounce/coalesce user changes (initial target 200–500 ms, tune via testing). Acknowledge durable revisions; flush pending edits before agent mutation. Persist meaningful user edits and animation checkpoints rather than every animation frame.

```mermaid
stateDiagram-v2
    [*] --> Persisted
    Persisted --> Attaching: open
    Attaching --> Ready: handshake and restore
    Ready --> Executing: authorized mutation
    Executing --> Ready: confirmed commit or safe rollback
    Ready --> Disconnected: connection lost
    Executing --> Uncertain: outcome unknown
    Uncertain --> Attaching: reconnect and reconcile
    Disconnected --> Attaching: reconnect
    Attaching --> Disconnected: attach failed
```

Only Ready sessions accept new live mutations. Cached reads are permitted with freshness metadata. Reconnection must compare live versus committed state; never overwrite unexpected user work without preserving both versions.

## 12. Mathematics and validation

- Level 1: structural/schema validation.
- Level 2: calculator syntax, graphability and evaluation diagnostics.
- Level 3: mathematical reference values, invariants and domain checks.
- Level 4: visual checks, screenshots, viewport and interaction behavior.

The calculator evaluates asynchronously. Do not read expressionAnalysis immediately after dispatch and assume it is current. Subscribe before mutation where appropriate, wait for relevant analysis/readback under a bounded deadline, identify stale results and report pending/timeout truthfully.

Use helper expressions for numeric/list evaluations without visible expression entries. Cleanup observers after completion; resource-limit repeated evaluations. Represent undefined/nonfinite results explicitly, not invalid JSON numbers. A valid non-graphable definition is not an error. A parsed expression is not proof of mathematical correctness.

External SymPy/SciPy/Math.js verification is optional future functionality, not required in the core daemon. No mandatory LLM inside the server. The connected agent plans, executes, inspects and repairs via tools.

## 13. Persistence

SQLite, migrations, foreign keys enabled; single daemon owns writes. Consider WAL after testing target platforms. Suggested schema:

| Table | Key fields |
|---|---|
| graphs | id PK, title, current_revision, created_at, updated_at |
| graph_revisions | (graph_id, revision) PK, graph_spec_json, native_state_json nullable, adapter_type, api_version, actor_id, created_at |
| operations | operation_id PK, graph_id FK, actor_id, idempotency_key, request_hash, status, result_json, created_at, unique(actor_id, graph_id, idempotency_key) |
| snapshots | snapshot_id PK, graph_id + revision FK, label, created_at |
| sessions | session_id PK, graph_id FK, adapter_type, status, last_seen |

In-memory network handles cannot be restored from SQLite; mark unconfirmed sessions disconnected at startup. Increment revision only for meaningful confirmed mutations. Undo and restore create new revisions; never delete history to undo. Preserve named snapshots and configurable history retention. Store full snapshots initially; compressed/delta representations are a later optimization. Use OS user-data directories for database/config, not the installed npm package or repository.

## 14. Frontend

Original local workspace shell, not a clone of the Desmos website:
- Project sidebar: create, select, open and inspect saved graphs.
- Graph toolbar: title, revision, connection status, save/snapshot/restore/export.
- Calculator panel: authorized embedded calculator instance.
- Agent activity: actor, operation, outcome, diagnostics and timestamps.
- Settings: API setup, local pairing, session management, revoke access.

Show disconnected/cached, executing, uncertain and validated statuses honestly. Provide user feedback on destructive actions, errors and reconnection. UI should allow pausing or revoking agent editing. No built-in chat required.

React manages application UI state; Desmos manages its mathematical controls. Frontend never allocates committed revisions or writes directly to database.

## 15. Security

- Bind to loopback; validate HTTP Host, Origin and WebSocket Origin against configured local origins to mitigate cross-site access and DNS rebinding.
- Authenticate gateway-to-daemon IPC and browser bridge independently. Use randomly generated, expiring pairing secrets; never hardcode tokens or include them in logs/URLs that may leak. Scope sessions to graphs and revoke on disconnect or user action.
- Serve static frontend and bridge from the same local origin where practical. Use narrowly scoped CSP compatible with the licensed Desmos API; avoid arbitrary scripts, HTML injection or broad CORS.
- Enforce per-actor graph permissions, tool input validation, capability checks and confirmation for consequential deletion/reset/restore as appropriate.
- No arbitrary JavaScript, shell, filesystem or SQL execution tool. Treat imported graph content and notes as untrusted data.
- Limit expression complexity, table/list sizes, dimensions, batch counts, timeouts, open sessions, payload size and concurrency. Initial limits are configurable and must be benchmarked.
- Sanitize graph titles/notes, reject path traversal, avoid unrestricted URL fetching and redact credentials from errors/logs.
- Local API key is distinct from pairing secrets; official browser-loaded key is visible to the browser. Use issued keys and follow applicable terms; never commit credentials or distribute shared personal keys.
- Respect host approval controls; server authorization remains mandatory. Never rely on tool annotations for actual security.
- Graceful shutdown, durable pending-operation recovery, least privilege and safe default configuration.

## 16. Version 2 browser extension

Do not implement website integration before V1 is stable and permitted mechanisms are confirmed.

```mermaid
flowchart TD
    MCP[MCP gateway] --> GS[Graph service]
    GS --> REG[Adapter registry]
    REG --> EMB[Embedded adapter]
    REG --> EXT[Extension adapter]
    EMB --> WEB[Local web calculator]
    EXT <-->|Paired WebSocket or native messaging| SW[Extension service worker]
    SW --> CS[Authorized content bridge]
    CS --> TAB[Selected Desmos tab]
```

Extension components: Manifest V3, service worker, popup with attach/revoke controls, authorized page adapter, validated messaging and connection manager. Prefer temporary user-selected tab access (activeTab) or narrowly scoped permission, not all-sites access. Validate sender origin, tab ID, attachment epoch and command schema. Never access unrelated tabs, cookies or credentials.

Choose authenticated loopback WebSocket for initial permitted experiments, or native messaging for robust packaged integration where appropriate. Native messaging requires OS-specific registration and an allowlisted extension identity; its framing is distinct from MCP stdio. Handle service worker suspension/reconnect and tab closure/navigation.

Attach workflow: user opens calculator -> explicitly enables extension -> daemon pairs and authenticates -> adapter advertises capabilities -> read current authorized graph -> create attached session / import supported projection -> agent edits scoped graph -> revoke on user request/navigation. Unsupported operations return capability errors.

Keep MCP tools, GraphSpec, graph service, persistence and command semantics unchanged. Do not promise programmatic website control or account save/share unless supported and permitted.

## 17. Quality gates and tests

- Unit tests: schema, IDs, command rules, revision conflicts, idempotency, queue, permissions, history and migration.
- Contract tests: same capability-aware suite for mock and live adapters; unsupported operations must fail predictably.
- Bridge integration: malformed message, timeout, lost acknowledgement, duplicate request, stale epoch, ordering, disconnect, reconnect and payload limits.
- Browser E2E: render/import graph, upsert/read/remove expression, slider manual edit reflected in tool read, diagnostics, screenshot, restore state, select multiple graphs.
- Persistence E2E: restart daemon, snapshot migration, pending-operation recovery, revision atomicity and absence of data loss during recoverable failures.
- Security: cross-origin access rejected, unpaired clients blocked, graph permissions enforced, no secret logging, destructive confirmation and input limits.
- MCP Inspector: discover tools, send valid/invalid calls, obtain structured results, test images/errors and at least two supported clients before release.
- Agent evaluation suite: basic plots, adjustable parameters, parametric curves, projectile motion (no drag), normal distributions, Fourier approximation, repair invalid expression, edit existing graph without touching unrelated expressions, concurrency conflict, restoration.

Proposed V1 targets (not measured): >=85% domain coverage, all supported deterministic contract tests passing, >=90% success on a defined basic agent benchmark, no data loss in recovery tests, median local lightweight mutation under 300 ms excluding inference and heavy evaluation. Measure actual p50/p95 with hardware and workload disclosed; revise unrealistic targets based on evidence.

## 18. Delivery roadmap

| Phase | Deliverable | Exit criterion |
|---|---|---|
| 0. Feasibility | Licensed personal API access; embedded calculator proof | Can set/read expressions, observe edits, evaluate and snapshot using documented methods |
| 1. Vertical slice | MCP + bridge + browser controller + mock | create_graph, apply_operations, get_graph, validate_graph work through Inspector and real calculator |
| 2. Core | Typed GraphSpec/commands, adapter contract, capabilities | Unit and contract tests pass, unsupported features return errors |
| 3. Persistence | SQLite, graph sessions, revisions, restore/import/export | Reopen graph after process restart without losing committed content |
| 4. Live editing | Manual sync, queue, idempotency, reconnect/uncertain recovery | Concurrent edits do not silently overwrite work; recovery tests pass |
| 5. Simulations | Sliders/tables/actions where supported, evaluations, screenshots | Benchmark graphs created, inspected and repaired by agent |
| 6. Packaging | Daemon/gateway separation, CLI, auth and docs | Clean install on supported OS, multiple clients share workspace safely |
| 7. Release | License review, npm and MCP Registry metadata | Distribution permitted, installation/README verified, tests green |
| 8. Extension | Authorized website adapter | Explicit tab permissions, capabilities and adapter tests pass |

Do not delay the first vertical slice to build every abstract layer. Build and verify an actual authorized calculator interaction early, then evolve it behind the stable contracts.

## 19. Instructions for AI coding agents and contributors

This document is a design contract, not evidence that features already exist. Inspect the repository, manifests, tests and any AGENTS.md before editing. Prefer small, runnable vertical slices.

1. Start by identifying the module and acceptance criteria for the task. Read relevant contracts and existing tests.
2. Preserve boundaries: MCP tools call services; services use interfaces; adapters own calculator-specific mapping; browser owns rendering; daemon owns persistence and revisions.
3. Do not add a cloud backend, LLM dependency, database engine, multi-agent runtime or extension without an approved requirement.
4. Use strict TypeScript, shared Zod schemas, explicit result/error types, deterministic fixtures, and pinned SDK/API compatibility. Avoid any, unsafe casts, uncontrolled globals and broad exception swallowing.
5. Verify official documentation before using APIs; do not invent Desmos methods, SDK imports or response fields. If unsupported, implement capability failure and document limitations.
6. Never implement unrestricted eval, shell, arbitrary page scripting, secret exposure or unauthorized website control.
7. Test success, malformed input, permission rejection and failure paths. Mock tests must not be reported as live calculator verification.
8. Do not overwrite unrelated working changes. Make shared schema changes deliberately; update affected adapters, tools, tests and documentation together. Breaking contract revisions require an architecture decision record.
9. Keep dependencies lean. Put code in the smallest suitable existing package. No premature microservices or CRDTs.
10. Report files changed, commands run, actual test outcomes, unverified behavior and any decisions made. Do not claim tests were run when they were not.

Suggested parallel ownership after contracts are agreed: graph-core/adapter-contract; MCP/daemon; browser controller/frontend; persistence; testing/security. Avoid having multiple agents edit shared contracts concurrently. The maintainer owns integration and contract changes.

### Definition of done for a code change

- Type checking, lint and relevant tests pass.
- Runtime inputs and outputs validated at trust boundaries.
- Supported and unsupported states are explicit; no silent data loss.
- No credentials or machine-specific paths committed.
- Public contract and docs updated for behavior changes.
- Live calculator verification performed if the feature claims live API behavior, or limitation clearly recorded.
- Changes remain compatible with the future adapter model.

### Proposed developer commands

These command names are targets; implement corresponding package scripts before relying on them.

```bash
npm install
npm run dev
npm run build
npm run typecheck
npm run lint
npm test
npm run test:integration
npm run test:e2e
```

## 20. MVP definition of done

A user can start the local application, attach an officially embedded Desmos calculator, connect a compatible MCP client, prompt an agent to generate an interactive mathematical graph, manually change parameters, ask the agent to inspect and edit the same graph, and save/reopen it. Tool outcomes accurately report success, diagnostics or failure. No mandatory built-in LLM or cloud database. The same tool contract is usable by a mock adapter and ready for a later authorized browser extension.

## 21. Open decisions and assumptions

- Project/package name MathGraph MCP is provisional; verify npm availability and branding before release.
- API version, SDK release, supported calculator features and permissions must be verified against installed dependencies and issued key. Examples are illustrative contracts, not executed code.
- V1 assumes single-user local operation and one writable calculator per graph; actual performance and OS compatibility require testing.
- Decide precise IPC mechanism, data directory paths, history retention and resource limits after the vertical slice.
- Confirm distribution terms before publishing and obtain an authorized website integration mechanism before implementing V2.
- For local-only MCP clients use stdio initially; optional HTTP/tunnel support depends on host compatibility and security review.

## 22. References

- Desmos API: https://www.desmos.com/api/v1.11/docs/index.html
- Desmos API access/plans: https://www.desmos.com/my-api
- Desmos API terms: https://www.desmos.com/api-terms
- Desmos website terms: https://www.desmos.com/terms
- Model Context Protocol: https://modelcontextprotocol.io/
- TypeScript SDK v2: https://ts.sdk.modelcontextprotocol.io/v2/
- MCP Inspector: https://github.com/modelcontextprotocol/inspector
- MCP Registry: https://modelcontextprotocol.io/registry/about
- Chrome activeTab: https://developer.chrome.com/docs/extensions/develop/concepts/activeTab
- Chrome native messaging: https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging
- Chrome content scripts: https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts

---

**Implementation principle:** Keep GraphSpec, command handling and calculator adapter contracts stable. Start with one real end-to-end graph, then improve reliability and distribution before expanding to new calculator environments.
