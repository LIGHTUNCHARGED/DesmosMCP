# Software Requirements Specification (SRS)
## Project: Desmos MCP Server & Local Interactive Graphing Host

**Version:** 1.0 (Draft)  
**Date:** December 19, 2026  
**Status:** Specification Baseline  

---

## 1. Introduction

### 1.1 Purpose
This Software Requirements Specification (SRS) defines the functional, non-functional, interface, and architectural requirements for **Desmos MCP**—an open-source Model Context Protocol (MCP) server and local web host that enables AI agents to programmatically create, inspect, evaluate, and simulate mathematical graphs using the official Desmos Graphing Calculator API.

### 1.2 Scope
The system acts as a local-first bridge between MCP-compatible AI clients (e.g., Claude Desktop, Cursor, CLI agents) and a live or headless Desmos calculator instance.
* **Version 1 (v1):** Delivers a local MCP server bundled with an original, lightweight web application hosting the authorized embedded Desmos 2D Graphing Calculator, plus an optional headless fallback for autonomous evaluation and screenshot capture.
* **Version 2 (v2):** Extends the same bridge protocol with an optional browser extension adapter capable of connecting to active `desmos.com` tabs.
* **Future:** Extends support to Desmos 3D and Geometry calculators.

### 1.3 Definitions, Acronyms, and Abbreviations
| Term | Definition |
| :--- | :--- |
| **MCP** | Model Context Protocol—open standard for connecting AI clients to external tools, resources, and prompts. |
| **Adapter** | A runtime client (Local Web App, Headless Runner, or Browser Extension) that executes protocol commands against a Desmos calculator instance. |
| **Control Plane** | The local MCP server responsible for tool routing, session management, state snapshots, and concurrency control. |
| **GraphState** | The canonical JSON object returned by `calculator.getState()` representing all expressions, viewport settings, and ticker configurations. |
| **Ticker** | Desmos's built-in periodic execution loop used to drive time-stepped mathematical and physics simulations via Desmos Actions. |
| **Expression Analysis** | Real-time evaluation and error metadata emitted by Desmos (`calculator.expressionAnalysis`) for each expression ID. |

---

## 2. Overall Description

### 2.1 Product Perspective
Desmos MCP is a standalone, local-first developer and educational tool distributed as a single package (e.g., via `npx`). It does not include an LLM or chat interface; instead, it plugs into existing MCP clients over standard `stdio` (and optionally Streamable HTTP) transports.

```text
[MCP Client / AI Agent]
        │  MCP (stdio / HTTP)
        ▼
[Desmos MCP Server (Control Plane)]
  ├── Session & State Manager (Local JSON Persistence + Undo Stack)
  ├── Concurrency & Batch Transaction Queue
  └── Local HTTP + WebSocket Hub (127.0.0.1)
        │
        ├──► [v1] Local Web Application (Embedded Official Desmos API)
        ├──► [v1] Headless Runner (Fallback for autonomous eval/screenshots)
        └──► [v2] Browser Extension Adapter (Active desmos.com tabs)
```

### 2.2 User Classes
1. **AI Agent Users (Students, Educators, Researchers, Developers):** Prompt an MCP-connected AI assistant to generate graphs, explore calculus/physics simulations, and verify calculations interactively.
2. **Autonomous Agent Workflows:** Headless or CLI-based agents that evaluate expressions, validate LaTeX, and capture rendered graph images without requiring a human to open a browser.
3. **Open-Source Contributors:** Developers extending the server with new calculator backends, MCP prompts, or client adapters.

### 2.3 Explicitly Excluded from Version 1
To keep Version 1 focused, maintainable, and reliable, the following capabilities are **strictly out of scope**:
* No built-in LLM or AI chatbot UI.
* No multi-agent orchestration framework.
* No public cloud service or hosted backend.
* No user account or authentication system.
* No vector database or RAG pipeline.
* No browser extension (deferred to Version 2).
* No independent or custom graph-rendering engine.
* No requirement to reproduce the proprietary `desmos.com` website interface; Version 1 uses the authorized embedded Desmos calculator inside an original application layout.

---

## 3. Functional Requirements

### 3.1 Requirements Summary Matrix

| ID | Requirement | Priority | Target Release |
| :--- | :--- | :--- | :--- |
| **FR-01** | Create mathematical graphs | Essential | Version 1 |
| **FR-02** | Add, update and remove expressions | Essential | Version 1 |
| **FR-03** | Read existing expressions and graph settings | Essential | Version 1 |
| **FR-04** | Support simultaneous user and agent interaction | Essential | Version 1 |
| **FR-05** | Create adjustable sliders | Essential | Version 1 |
| **FR-06** | Create interactive mathematical simulations | Essential | Version 1 |
| **FR-07** | Retrieve mathematical evaluation results | Essential | Version 1 |
| **FR-08** | Detect expression errors | Essential | Version 1 |
| **FR-09** | Save and restore graphs locally | Essential | Version 1 |
| **FR-10** | Support multiple graph sessions | Essential | Version 1 |
| **FR-11** | Capture graph screenshots | High | Version 1 |
| **FR-12** | Support atomic-style batch operations and rollback | High | Version 1 |
| **FR-13** | Provide undo and revision history | High | Version 1 |
| **FR-14** | Support tables, parametric curves and actions | High | Version 1 |
| **FR-15** | Import and export graph specifications | High | Version 1 |
| **FR-16** | Integrate with different MCP clients | High | Version 1 |
| **FR-17** | Connect to existing Desmos website tabs | Version 2 | Version 2 |
| **FR-18** | Support 3D and geometry calculators | Future | Future |

---

### 3.2 Detailed Functional Specifications

#### FR-01: Create Mathematical Graphs *(Essential)*
* The system shall allow AI agents to initialize a new blank or pre-configured 2D mathematical graph workspace and return its local interactive URL.
* Agents shall be able to configure viewport math bounds (`left`, `right`, `top`, `bottom`), axis labels, grid visibility, and angle mode (`radians` or `degrees`).

#### FR-02: Add, Update, and Remove Expressions *(Essential)*
* Agents shall be able to create, update (by expression `id`), and delete expressions using Desmos-compatible LaTeX.
* Supported attributes shall include `id`, `latex`, `color`, `lineStyle`, `lineWidth`, `lineOpacity`, `pointStyle`, `label`, `showLabel`, `hidden`, `dragMode`, and folder grouping.

#### FR-03: Read Existing Expressions and Graph Settings *(Essential)*
* Agents shall be able to query the current list of expressions, folders, viewport settings, ticker configuration, and active errors for any session.
* The server shall expose both a compact, token-efficient summary (via MCP Resource or tool) and the full canonical `GraphState` JSON.

#### FR-04: Support Simultaneous User and Agent Interaction *(Essential)*
* Human users shall be able to pan, zoom, drag movable points, adjust sliders, and edit expressions in the local web app while an AI agent is connected to the same session.
* User-initiated changes shall be debounced and synchronized back to the server's canonical state so subsequent agent reads reflect the live canvas.

#### FR-05: Create Adjustable Sliders *(Essential)*
* Agents shall be able to define scalar parameters with explicit `sliderBounds` (`min`, `max`, `step`), animation playback state (`playing`), `animationMode` (loop, repeat, play-once), and animation speed.

#### FR-06: Create Interactive Mathematical Simulations *(Essential)*
* Agents shall be able to configure Desmos **Actions** (e.g., $t \to t + \Delta t$) and control the **Ticker** (`handlerLatex`, `minStepLatex`, `playing`, `open`) to run real-time physics, differential equation, and dynamic math simulations.
* The server shall enforce a minimum ticker interval floor (e.g., $\ge 16\text{ ms}$) to prevent browser UI lockups.

#### FR-07: Retrieve Mathematical Evaluation Results *(Essential)*
* Agents shall be able to evaluate arbitrary Desmos LaTeX expressions (arithmetic, derivatives, definite integrals, summations, statistics, regressions, and list evaluations) and receive structured numeric (`number`) or list (`number[]`) outputs.
* Transient evaluations shall execute via isolated `HelperExpression` instances so they do not pollute the user's visible expression list.

#### FR-08: Detect Expression Errors *(Essential)*
* After every expression mutation, the system shall capture `expressionAnalysis` from Desmos and return any syntax, undefined-variable, or domain errors mapped to their expression IDs.
* Tool responses shall clearly distinguish valid expressions from errored expressions so agents can self-correct.

#### FR-09: Save and Restore Graphs Locally *(Essential)*
* Users and agents shall be able to persist named graph states to the local filesystem (e.g., `~/.desmos-mcp/graphs/` or a user-specified workspace directory) as human-readable JSON files.
* Saved graphs shall be restorable into any active session without external cloud dependencies.

#### FR-10: Support Multiple Graph Sessions *(Essential)*
* The server shall support multiple concurrent, isolated graph sessions identified by unique `sessionId` values.
* Each session shall maintain its own canonical state, undo history, and connected browser tab(s) (e.g., `http://127.0.0.1:<port>/session/<sessionId>`).

#### FR-11: Capture Graph Screenshots *(High)*
* Agents shall be able to request a rendered PNG screenshot of the current graph with configurable `width`, `height`, `targetPixelRatio`, and optional custom `mathBounds`.
* Screenshots shall be returned as standard MCP `image` content blocks (`image/png`, base64-encoded) for visual inspection by multimodal models.

#### FR-12: Support Atomic-Style Batch Operations and Rollback *(High)*
* Agents shall be able to submit a batch of expression mutations (adds, updates, deletes, viewport changes) in a single tool call.
* Before applying a batch, the server shall snapshot the current `GraphState`. If the batch fails validation or produces critical expression errors (when strict mode is enabled), the server shall automatically roll back to the pre-batch snapshot and report the failure details.

#### FR-13: Provide Undo and Revision History *(High)*
* Each session shall maintain a bounded in-memory (and optionally persisted) revision stack of `GraphState` snapshots with timestamps and action summaries.
* Both the AI agent (via MCP tool) and the human user (via web UI button) shall be able to undo/redo or restore a specific revision.

#### FR-14: Support Tables, Parametric Curves, and Actions *(High)*
* Expression schemas and adapters shall support:
  * **Tables:** Column headers, cell values, point styling, and regression bindings.
  * **Parametric Curves & Polar Equations:** Domain bounds (`parametricDomain`, `polarDomain`).
  * **Actions & Clickable Objects:** `clickableInfo` bindings that trigger Desmos Actions on click.

#### FR-15: Import and Export Graph Specifications *(High)*
* Users and agents shall be able to import and export portable `.desmos.json` specification files containing `GraphState` plus metadata (title, description, creation timestamp, schema version).
* The local web UI shall provide one-click Export JSON and Export PNG/SVG controls.

#### FR-16: Integrate with Different MCP Clients *(High)*
* The server shall strictly conform to the Model Context Protocol specification over `stdio` transport (with `stdout` reserved exclusively for JSON-RPC frames and all diagnostics routed to `stderr`).
* The server shall provide ready-to-use configuration snippets for major MCP clients (Claude Desktop, Cursor, Windsurf, CLI agents).

#### FR-17: Connect to Existing Desmos Website Tabs *(Version 2)*
* In Version 2, an optional Manifest V3 browser extension shall implement the exact same WebSocket adapter protocol used by the Version 1 local web app.
* When a user explicitly attaches an open `desmos.com` tab via the extension popup, the server shall route session commands to that tab, enabling native `desmos.com` cloud saves and shareable URLs without modifying MCP tool definitions.

#### FR-18: Support 3D and Geometry Calculators *(Future)*
* The adapter protocol and session metadata shall include a `calculatorType` field (`"2d" | "3d" | "geometry"`) and capability negotiation flags from Version 1 so 3D and Geometry calculators can be enabled in future releases without breaking protocol compatibility.

---

## 4. Non-Functional Requirements

| Category | Requirement | Verification / Acceptance Criteria |
| :--- | :--- | :--- |
| **Model Independence** | Compatible with any AI agent or model provider. | Uses standard MCP JSON-RPC tools, resources, and prompts with no provider-specific extensions or hardcoded LLM APIs. |
| **Local-First** | No mandatory cloud backend or external database. | Runs entirely on `127.0.0.1` with local filesystem JSON storage; only network call is loading the authorized Desmos API script. |
| **Privacy** | Graphs and project history are stored locally by default. | Zero telemetry, analytics, or external state uploads. All saved graphs and revision logs remain on the user's machine. |
| **Extensibility** | New calculator backends can be introduced independently. | Server communicates exclusively through a typed, versioned `@desmos-mcp/protocol` adapter interface with runtime capability negotiation. |
| **Reliability** | Tool results must distinguish successful execution from an attempted operation. | Every mutating tool returns explicit execution status (`applied`, `rolled_back`, `error`), target adapter ID, and post-execution `expressionAnalysis`. |
| **Portability** | Windows, Linux, and macOS support. | Implemented in cross-platform TypeScript/Node.js (LTS); uses OS-agnostic path handling (`node:path`, `node:os`) and avoids shell-specific commands. |
| **Performance** | Avoid unnecessary model round trips and graph-state transfers. | Supports batched expression mutations (FR-12), delta/summary reads (FR-03), and debounced UI state syncs (e.g., $300\text{ ms}$) to minimize token and bandwidth overhead. |
| **Concurrency** | Prevent conflicting user and AI modifications. | Server serializes agent mutations per session via a FIFO command queue, tracks monotonic `stateVersion` counters, and reconciles human edits before applying new agent batches. |
| **Security** | Restrict AI agents to approved mathematical operations. | Loopback-only binding (`127.0.0.1`), per-session WebSocket pairing token, strict `Origin` header validation, Zod input schema validation, and zero arbitrary JavaScript `eval` endpoints exposed to agents. |
| **Testability** | Core graph management must be testable without loading Desmos. | Session state machine, batch rollback, undo stack, concurrency queue, and MCP tool handlers accept a mock `DesmosAdapter` so unit/integration tests run purely in Node.js without a browser. |

---

## 5. External Interface Requirements

### 5.1 MCP Interface (Agent-Facing)
* **Transport:** `stdio` (default); optional Streamable HTTP (`--http`).
* **Core Tools:** `create_session`, `upsert_expressions`, `delete_expressions`, `batch_mutate`, `configure_ticker`, `evaluate_math`, `set_viewport`, `get_graph_summary`, `get_graph_state`, `capture_screenshot`, `undo_graph`, `save_graph`, `load_graph`.
* **Resources:** `desmos://sessions`, `desmos://session/{id}/summary`, `desmos://session/{id}/state`.
* **Prompts:** `desmos_latex_guide`, `desmos_simulation_pattern`.

### 5.2 Bridge Protocol Interface (Server ↔ Adapter)
* **Transport:** Local WebSocket (`ws://127.0.0.1:<port>/ws?session=<id>&token=<token>`).
* **Handshake:** Adapter sends `adapter.hello` declaring `kind` (`web-app` | `headless` | `extension`), `calculatorType`, and `capabilities`.
* **RPC Framing:** Correlated `request` / `response` envelopes with per-command timeouts, plus unsolicited `event.stateChanged` and `event.heartbeat` messages.

### 5.3 User Interface (Version 1 Local Web App)
* Original, minimal application layout:
  * **Top Bar (~40px):** Session selector, connection status badge, Play/Pause ticker toggle, Undo/Redo buttons, Save/Load JSON, Export PNG, and a collapsible Agent Activity log.
  * **Main Viewport:** Full-bleed container hosting the authorized embedded Desmos Graphing Calculator.

### 5.4 Desmos API Licensing & Configuration
* The Desmos API key shall be injected at runtime from `process.env.DESMOS_API_KEY`, falling back to Desmos's documented development/demo key for local, non-commercial personal use with a clear startup notice.

---

## 6. Verification & Testing Strategy

1. **Unit Tests (No Browser Required):** Validate Zod schemas, session state machine transitions, batch rollback logic, revision history ring buffer, and concurrency queue ordering using an in-memory mock adapter.
2. **Protocol & Integration Tests:** Spin up the local HTTP/WS hub with a simulated adapter to verify token auth, `Origin` checks, timeout handling, and headless-to-live state hydration.
3. **End-to-End Tests (Headless Chromium):** Execute real Desmos API calls (`setExpressions`, `HelperExpression`, `expressionAnalysis`, `asyncScreenshot`, ticker updates) against the bundled `web-client` to verify mathematical accuracy and error detection.