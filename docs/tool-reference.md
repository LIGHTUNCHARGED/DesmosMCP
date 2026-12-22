# Desmos MCP Tool Reference

Desmos MCP v0.2.1 provides 36 tool names, including six aliases. Use the [npx quick start](https://github.com/LIGHTUNCHARGED/DesmosMCP#run-with-npx) to connect over stdio. For a worked example, start with the [agent guide](agent-guide.md).

## Conventions

Both transports use the same names and argument shapes. For the [remote gateway](https://github.com/LIGHTUNCHARGED/DesmosMCP/blob/remote-mcp/docs/remote.md), the authorization server supplies identity and permissions. Every MCP request requires `graphs:read`. Edits, creation, import, history changes and named saves also require `graphs:write`. Permanent deletion requires `graphs:delete` and explicit confirmation. Treat HTTP 401 as a sign-in or refresh request, 403 as insufficient authorization, and 429 as a request to back off. Do not substitute session IDs for credentials.

- **Tool names:** stable `snake_case`. Compatibility aliases are registered alongside canonical names so clients using session- or operation-oriented naming work identically. Dispatch always receives the **original tool name** and **validated canonical `camelCase` arguments**.
- **Optimistic concurrency:** each edit to an existing graph requires `graphId` and `expectedRevision` (non-negative integer). Graph-editing tools also accept `idempotencyKey` to make retries safe and `validationMode` (`"strict"` or `"draft"`) to control rollback on newly introduced expression errors. `delete_graph` is strict and accepts only `{ graphId, expectedRevision, confirm: true }` (no `idempotencyKey` or `validationMode`).
- **Error signaling:** dispatch returns `{ status: "applied" | "ok" | "rolled_back" | "error", code?, message?, graphId?, revision?, ... }`. The MCP server sets `isError: true` whenever `status` is `"error"` or `"rolled_back"`, or when input validation / dispatch throws.
- **Top-level aliases accepted:**
  - `graph_id`, `sessionId`, `session_id` -> `graphId` (including `delete_graph`)
  - `expected_revision` -> `expectedRevision` (including `delete_graph`)
  - `idempotency_key` -> `idempotencyKey` (not accepted on `delete_graph`)
  - `validation_mode` -> `validationMode` (not accepted on `delete_graph`)
  - `expression_id`, `id` -> `expressionId` (on `update_expression`, `remove_expression`, `set_slider`, `set_color`)
  - `expression_ids`, `ids` -> `expressionIds` (on `delete_expressions`)
  - `snapshot_id` -> `snapshotId` (on `load_graph`, `restore_snapshot`)
  - `math_bounds`, `bounds` -> `mathBounds` (on `get_screenshot`, `capture_screenshot`)
  - `target_pixel_ratio` -> `targetPixelRatio` (on `get_screenshot`, `capture_screenshot`)
  - `viewport`, `mathBounds`, `math_bounds` -> `bounds` (on `set_viewport`)
  - `graph_spec`, `initial_spec`, `initialSpec` -> `spec` (on `create_graph`, `create_session`)
  - `bounds`, `mathBounds`, `math_bounds` -> `viewport` (on `create_graph`, `create_session`)
  - Inside `import_graph.document`: `schema_version`, `native_state`, `created_at`, `api_version`
  - On `configure_ticker`: flat `handlerLatex`/`handler_latex`, `minStepLatex`/`min_step_latex`, `playing`, `open` are grouped into `ticker` (cannot be mixed with a `ticker` object).
  - Conflicting duplicate aliases (e.g. `{ graphId: "a", graph_id: "b" }`) are rejected with `INVALID_INPUT`.
- **Resource limits (from `src/domain.ts`, `src/protocol.ts`, `src/service.ts`, and `web/helpers.ts`):**
  - Up to `200` operations per `batch_mutate` / `apply_operations`
  - Up to `500` expressions per graph
  - GraphSpec up to 2 MiB, operations up to 4 MiB per batch and opaque native state up to 4 MiB. Request and bridge message limits also apply.
  - Up to 32 queued requests per graph. Prefer a single batch over many concurrent edits.
  - Up to 32 bridge clients and six on-demand headless calculators per daemon. A graph supports one writable calculator at a time.
  - Named snapshot files up to 16 MiB. Store graph IDs and snapshot IDs separately.
  - Up to `10,000` characters per expression LaTeX
  - `evaluate_expression`: 16,384 characters
  - Host-side ticker: **single scalar assignment only** (e.g. `t_{0}\to t_{0}+0.1`), handler max `256` chars, `minStepLatex` floor `16 ms` (smaller non-negative numeric literals clamp to `16` in `applyOperations`), browser max `60,000 ms`; stops after `10,000` steps or `10` minutes
  - Screenshot dimensions: `1-4096` px (defaults `1000 x 800`), `targetPixelRatio` `0.25-4` (default `1`), and `16` megapixel cap (`width * height * targetPixelRatio^2 <= 16,000,000`) in `src/service.ts`

## Browser Adapter Subset & Limitations (Desmos API v1.12)

`GraphSpec` is semantic and preserves schema fields for compatibility, and `GraphSpec.metadata` (`{ tags?, simulationType? }`) is semantic-only (never sent to Desmos). When running against the documented Desmos API v1.12 adapter (`web/calculator.ts` and `web/helpers.ts`):

The local host implements additional controls with documented calculator methods. Export the entire document to preserve them.

- A folder is a visible note heading. GraphSpec preserves membership through folderId. Native collapsing and hiding of folders are unsupported.
- Up to 16 explicit finite points can have clickableInfo. Set enabled to true and latex to one scalar assignment such as a → 0. The host checks clicks within 12 CSS pixels of the plotted point. Use dragMode NONE.
- The host runs custom animationMode and animationSpeed on sliders with numeric bounds. One traversal takes four seconds at speed 1. The supported modes are LOOP_FORWARD_REVERSE, LOOP_FORWARD, PLAY_ONCE and PLAY_INDEFINITELY. Without either field, playing uses native playback.
- Table column IDs, dependencies and metadata stay in the semantic spec. The host rejects readonly, settings.squareAxes, and text or table level hidden flags. Use hidden on individual table columns.
- **Partially documented enums:**
  - `labelOrientation`: documented values are `DEFAULT`, `ABOVE`, `BELOW`, `LEFT`, `RIGHT` (other schema enum values may warn).
  - `pointStyle: "OPEN" | "CROSS"`: warns when `dragMode` is not `NONE` or `AUTO`.
- **Host-side ticker constraints:**
  - Supports **one scalar assignment only** (one arrow: `\to`, `\rightarrow`, `→`, or `->`), with no top-level `,` or `;`, no named action references, and no top-level `=` / `:=` on the RHS.
  - Target must be a unique existing scalar expression excluding bare `x`, `y`, `e`, `\pi`, and `\tau` (subscripted names like `t_{0}` or `x_{0}` are supported).
  - RHS must evaluate via `HelperExpression` to a finite scalar number.

---

## Lifecycle & Read Tools

| Tool | Alias | Canonical Arguments | Purpose |
| :--- | :--- | :--- | :--- |
| `create_graph` | `create_session` | `{ title?, description?, spec?, expressions?, viewport?, settings?, ticker? }` | Create a persisted 2D graph workspace and return `{ graphId, url, revision }`. |
| `list_graphs` | — | `{}` | List all graphs (`{ graphs: [{ graphId, sessionId, title, revision, updatedAt, live }] }`). |
| `get_graph` | — | `{ graphId }` | Return current `GraphSpec`, revision, live/cached flag, and diagnostics. |
| `open_graph` | — | `{ graphId }` | Return local viewer URL (`/session/<graphId>`) and attachment status (headless auto-launch may satisfy live calls when enabled). |
| `get_graph_state` | — | `{ graphId }` | Return graph metadata and opaque `nativeState` (use `get_graph` for `GraphSpec`). |
| `get_graph_summary` | — | `{ graphId }` | Return compact metadata, expression previews (`id`, `type`, `latex` truncated to 160 chars), `settings`, `viewport`, `ticker`, and `diagnostics` (without full `expressionAnalysis`). |
| `validate_graph` | — | `{ graphId }` | Return `expressionAnalysis` diagnostics mapped to expression IDs. |
| `list_revisions` | — | `{ graphId }` | Return committed revision history (`{ revisions: [{ revision, at, action, actor }] }`). |
| `export_graph` | — | `{ graphId }` | Return portable GraphSpec v1.0 document (`{ document }`). |
| `evaluate_expression` | `evaluate_math` | `{ graphId, latex }` | Evaluate via isolated `HelperExpression` (returns number, list, or `null`). |
| `get_screenshot` | `capture_screenshot` | `{ graphId, width?, height?, targetPixelRatio?, mathBounds? }` | Return MCP `image/png` block plus metadata (base64 omitted from text/structured metadata). |
| `save_graph` | `save_snapshot` | `{ graphId, label }` | Save a named local snapshot without altering expressions. |
| `list_snapshots` | — | `{ graphId }` | List saved snapshots (`{ snapshots: [{ snapshotId, label, at, revision }] }`). |
| `import_graph` | — | `{ document: ExportDocument }` | Import a validated `.desmos.json` document as a new graph (opaque `nativeState`). |

---

## Mutating Tools

All graph-editing mutating tools below accept `{ graphId, expectedRevision, idempotencyKey?, validationMode? }` in addition to their listed fields. `delete_graph` is strict and accepts **only** `{ graphId, expectedRevision, confirm: true }` (no `idempotencyKey`, `validationMode`, or extra fields).

| Tool | Alias | Additional Canonical Arguments | Purpose |
| :--- | :--- | :--- | :--- |
| `delete_graph` | — | `{ confirm: true }` (no `idempotencyKey` or `validationMode`) | **Destructive & irreversible.** Permanently delete a graph, its revision history, saved local snapshots, and live sessions. Other graphs and downloaded exports remain untouched. |
| `undo_graph` | — | — | Create a new revision restoring the prior committed state. |
| `redo_graph` | — | — | Create a new revision reapplying an undone change. |
| `restore_revision` | — | `{ revision }` | Create a new revision matching an earlier revision from `list_revisions`. |
| `load_graph` | `restore_snapshot` | `{ snapshotId }` | Create a new revision matching a saved snapshot. |
| `batch_mutate` | `apply_operations` | `{ operations: Operation[] }` (1–200) | Execute an ordered batch of semantic operations with strict-mode rollback. |
| `upsert_expressions` | — | `{ expressions: GraphExpression[] }` (1–500) | Insert or replace expressions, tables, text notes, or folders by `id` (collapsed/hidden folders are unsupported). |
| `delete_expressions` | — | `{ expressionIds: string[] }` (1–500) | Remove one or more expressions by ID. |
| `add_expression` | — | `{ expression: GraphExpression }` | Append a new expression, table, text note, or folder; fails if `id` already exists (collapsed/hidden folders are unsupported). |
| `update_expression` | — | `{ expressionId, patch: ExpressionPatch }` (non-empty) | Merge partial fields into an existing expression by ID. |
| `remove_expression` | — | `{ expressionId }` | Remove a single expression, table, or text note. |
| `set_slider` | — | `{ expressionId, value: number }` | Update a recognized scalar slider assignment while preserving bounds/style. |
| `set_color` | — | `{ expressionId, color: string }` | Change the CSS color of an existing math expression. |
| `set_viewport` | — | `{ bounds: Bounds }` | Set viewport `{ left, right, bottom, top }` (`left < right`, `bottom < top`). |
| `configure_ticker` | — | `{ ticker: { handlerLatex, minStepLatex, playing, open } }` | Configure host-side single-scalar-assignment ticker for simulations (`16-60000 ms`). |
| `update_settings` | — | `{ settings: Settings }` | Merge calculator settings (`angleMode`, `showGrid`, axis labels/steps, etc.). |

### Permanent Graph Deletion (`delete_graph`)

- **Strict input:** `{ graphId, expectedRevision, confirm: true }` (`expectedRevision` integer `>= 0`; literal boolean `true` required for `confirm`; no other fields allowed). Accepts `graph_id`/`sessionId`/`session_id` -> `graphId` and `expected_revision` -> `expectedRevision`. Rejects missing/false/non-`true` `confirm`, `idempotencyKey`, `validationMode`, and unknown keys with `INVALID_INPUT`.
- **Annotations:** `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false`, `openWorldHint: false`.
- **User intent & irreversible impact:** only call after explicit user confirmation. Permanently deletes the graph along with its revision history, saved local snapshots, and active live sessions. Other graphs and already-downloaded exports remain untouched.
- A repeat call returns `GRAPH_NOT_FOUND`. After a conflict, show the latest revision and obtain fresh confirmation. Never automatically retry a deletion.
- A successful result includes `{ status: "applied", graphId, deleted: true, revision, cleanupPending: boolean }`. If `cleanupPending` is true, the graph is gone and the daemon will retry snapshot file cleanup at the next startup.
- **Expected errors:** `GRAPH_NOT_FOUND` (missing or already deleted), `REVISION_CONFLICT` (stale `expectedRevision`), `UNAUTHORIZED` (agent access paused), or `INVALID_INPUT` (bad schema or unconfirmed deletion).

### Supported `Operation` Variants (inside `batch_mutate` / `apply_operations`)

- `{ op: "upsert_expression", expression }`
- `{ op: "set_expression", id, latex, ...optionalMathFields }`
- `{ op: "add_expression", expression }`
- `{ op: "update_expression", expressionId, patch }`
- `{ op: "remove_expression", expressionId }`
- `{ op: "set_slider", expressionId, value }`
- `{ op: "set_color", expressionId, color }`
- `{ op: "set_viewport", bounds }`
- `{ op: "update_settings", settings }`
- `{ op: "configure_ticker", ticker }`

---

## Examples

### Create a graph with sliders

```json
{
  "title": "Interactive Quadratic",
  "expressions": [
    {
      "id": "a",
      "type": "expression",
      "latex": "a=1",
      "sliderBounds": { "min": "-5", "max": "5", "step": "0.1" }
    },
    {
      "id": "curve",
      "type": "expression",
      "latex": "y=ax^{2}",
      "color": "#2563eb"
    }
  ],
  "viewport": { "left": -10, "right": 10, "bottom": -10, "top": 10 },
  "settings": { "angleMode": "radians", "showGrid": true }
}
```

### Batch mutation with rollback protection

```json
{
  "graphId": "<id>",
  "expectedRevision": 0,
  "idempotencyKey": "batch-1",
  "validationMode": "strict",
  "operations": [
    { "op": "set_slider", "expressionId": "a", "value": 2 },
    { "op": "set_color", "expressionId": "curve", "color": "#c74440" },
    { "op": "set_viewport", "bounds": { "left": -6, "right": 6, "bottom": -4, "top": 12 } }
  ]
}
```

### Configure a simulation ticker

First define a scalar such as `t_{0}=0` in the target graph. Use the actual revision returned by that edit.

```json
{
  "graphId": "<id>",
  "expectedRevision": 1,
  "ticker": {
    "handlerLatex": "t_{0} \\to t_{0} + 0.05",
    "minStepLatex": "50",
    "playing": false,
    "open": true
  }
}
```

### Delete a graph permanently (after explicit user confirmation)

```json
{
  "graphId": "<id>",
  "expectedRevision": 4,
  "confirm": true
}
```

### Screenshot request & MCP response shape

Request:

```json
{
  "graphId": "<id>",
  "width": 800,
  "height": 600,
  "targetPixelRatio": 2
}
```

Response:
- `content[0]`: `{ "type": "image", "mimeType": "image/png", "data": "<raw base64>" }`
- `content[1]`: `{ "type": "text", "text": "{\"status\":\"ok\",\"graphId\":\"<id>\",\"revision\":2,\"mimeType\":\"image/png\",\"byteLength\":...}" }`
- `structuredContent`: same compact metadata object without duplicating raw base64 `data`.

---

## Resources

| URI / Template | MIME Type | Description |
| :--- | :--- | :--- |
| `desmos://graphs` | `application/json` | Live list of workspace graphs (`list_graphs`). |
| `desmos://sessions` | `application/json` | Alias of `desmos://graphs`. |
| `desmos://session/{id}/summary` | `application/json` | Compact session read. |
| `desmos://session/{id}/state` | `application/json` | Native session state. |
| `desmos://documentation/agent-guide` | `text/markdown` | Practical workflows, verified examples, repair and deletion safeguards. |
| `desmos://documentation/tool-reference` | `text/markdown` | This reference. |
| `desmos://documentation/syntax` | `text/markdown` | GraphSpec v1.0, Desmos LaTeX patterns, enums, and pitfalls. |
| `desmos://documentation/tools` | `text/markdown` | Tool lifecycle, optimistic concurrency, aliases, and error codes. |
| `desmos://examples/simulations` | `application/json` | Valid `create_graph` blueprints using the v1.12 subset (quadratic, projectile, gradient descent, normal, Fourier). |
| `desmos://graphs/{graphId}` | `application/json` | Full graph view (`get_graph`). Enumerated by `resources/list` with `graphId` completion. |
| `desmos://graphs/{graphId}/expressions` | `application/json` | Expressions array plus `graphId`, `revision`, and `live` flag. |
| `desmos://graphs/{graphId}/summary` | `application/json` | Compact summary (`get_graph_summary`). |
| `desmos://graphs/{graphId}/state` | `application/json` | Full canonical state (`get_graph_state`). |
| `desmos://graphs/{graphId}/revisions` | `application/json` | Revision history (`list_revisions`). |
| `desmos://graphs/{graphId}/snapshots` | `application/json` | Named snapshots (`list_snapshots`). |

## Prompts

| Prompt | Arguments | Purpose |
| :--- | :--- | :--- |
| `create_graph_workflow` | `topic`, `goal?`, `angleMode?`, `includeSliders?` | End-to-end creation, validation, and screenshot check workflow. |
| `create_mathematical_simulation` | `phenomenon`, `graphId?`, `timeStepMs?`, `parameters?` | Single-assignment host ticker (`16-60000 ms`), sliders, and reset note workflow. |
| `repair_graph` | `graphId`, `symptom?` | Minimal targeted repair loop preserving unrelated user edits. |
| `explain_graph` | `graphId`, `audience?` | Inspect math, parameters, actions, diagnostics, and explain clearly. |
| `explore_math` | `question`, `graphId?`, `visualize?` | Numeric/list verification via `evaluate_expression` with optional plot. |
| `desmos_latex_guide` | `topic?` | Focused Desmos API v1.12 LaTeX guide (`parametric`, `polar`, `tables`, `regressions`, `actions`, `sliders`, `styling`). |
| `desmos_simulation_pattern` | `pattern?` | Classic simulation blueprint (`projectile`, `gradient_descent`, `harmonic_oscillator`, `fourier`, `normal_distribution`, `riemann_sum`). |

---

## Error Codes

`INVALID_INPUT`, `UNAUTHORIZED`, `GRAPH_NOT_FOUND`, `SESSION_NOT_READY`, `GRAPH_BUSY`, `REVISION_CONFLICT`, `IDEMPOTENCY_CONFLICT`, `UNSUPPORTED_CAPABILITY`, `EXPRESSION_ERROR`, `EVALUATION_TIMEOUT`, `BRIDGE_TIMEOUT`, `EXECUTION_UNCERTAIN`, `PERSISTENCE_ERROR`.

Never blindly retry `EXECUTION_UNCERTAIN`: call `get_graph` to inspect actual state first. For `REVISION_CONFLICT`, re-read `get_graph` and reconcile before retrying.

On `VERSION_MISMATCH`, save active work and restart the workspace using the same release for all clients. On `GRAPH_BUSY`, wait for queued work or close an extra writable tab before requesting more work. Avoid retry loops.

The human interface provides `pause_access` and `export_image` (SVG/PNG downloads). Agents cannot use MCP to unpause their own access.
