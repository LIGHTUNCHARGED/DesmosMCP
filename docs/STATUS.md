# Desmos MCP project status

**Updated December 19, 2026 · v0.1.0 · Local development build**

A user can open a local graph, have an MCP client edit it, change a parameter by hand, and continue in another client after a restart. The implementation targets embedded 2D calculators. The [SRS](software_requirements_specification_srs.md) and [architecture](Architecture.md) describe the full target. This page records what has been exercised.

## Verification record

Windows, Node 24.18.0, installed Chrome in headless mode, MCP SDK 2.6.0 and the [Desmos v1.12 API](https://www.desmos.com/api/v1.12/docs/index.html) with the public development key.

| Check | Result | What it establishes |
| --- | --- | --- |
| `npm ci`, `npm run build`, `npm run typecheck`, `npm run lint` | Passed | Dependency installation, strict TS, production browser bundle and formatting |
| `npm test` | 66 passed | Domain rules, calculator mocks, playback, MCP handlers, real HTTP and WebSocket connections, database recovery and revision handling |
| `npm run test:e2e` | 6 passed | Two stdio clients, headless to interactive handoff, manual slider edit, UI undo, native graph restoration, click-to-reset, playback readback, screenshots and five numerical example checks |
| Inspector CLI `tools/list --strict` and `tools/call --tool-name list_graphs` | Passed | 35 discoverable tools including six aliases, successful stdio tool call |
| `npm pack` and a separate local install of the tarball | Passed | The installed `desmos-mcp` command started and stopped a workspace. Its bundled web page returned HTTP 200. |
| Browser preset review | 6 loaded without expression errors | Damped oscillator, projectile motion, Fourier series, normal distribution, polar rose and linear regression. Both preset timers advanced and paused. The normal interval from −1 to 1 evaluated to 0.6826894921. |

Run the commands in [README](../README.md) after pulling changes. The fast test suite uses mock calculators. Only the live suite and browser review above exercised Desmos.

## Requirements and remaining limits

| SRS | Current implementation | Limits and follow-up |
| --- | --- | --- |
| FR-01 to FR-04 | Named graphs, bounds, labels, styles, expression edits, summaries, native state, shared edits and a pause switch. A graph ID is also its session ID. | A second interactive writer is rejected. Live execution requires an attached tab or enabled headless mode. |
| FR-05 to FR-06 | Native slider bounds and playback, custom host playback modes, Desmos action expressions and a host timer driven by helper expressions. | Custom speed requires numeric bounds. The timer handles one scalar assignment at a time, from 16 to 60,000 ms, with a 10,000-step or 10-minute limit. The public API lacks a documented native ticker setter. |
| FR-07 to FR-08 | Isolated number/list evaluation, expression diagnostics, strict rollback and draft edits. | The examples check numeric results. Mathematical correctness still needs independent checks. Long evaluations can time out. |
| FR-09 to FR-10 | SQLite revisions, human-readable named JSON snapshots, one writer per local workspace, multiple independent graphs, optional headless Chromium. | Up to six headless pages and 32 bridge sockets per daemon. Use the session URL to take over a headless graph. |
| FR-11 to FR-13 | MCP PNG images, strict batch rollback, idempotency, FIFO writes, undo, redo, restore and named snapshots. | 100 undo entries per graph. History is bounded and named saves are separate. Unexpected disconnects can yield `EXECUTION_UNCERTAIN`. Check recovered snapshots and live state before retrying. |
| FR-14 | Tables, regression expressions, parametric and polar domains, notes, semantic folders, dependencies and click actions on up to 16 finite 2D points. | Folder titles appear as note headings. Native folder collapse, arbitrary clickable shapes and multi-action click handlers are unsupported. |
| FR-15 to FR-16 | Portable JSON import/export, UI PNG/SVG downloads, MCP images, resources and seven prompts. Standard stdio gateway and client configuration examples. | Optional external Streamable HTTP transport is deferred. The HTTP daemon endpoint is private IPC. Desktop client GUIs and macOS/Linux still need separate runs. |
| FR-17 to FR-18 | Versioned adapter handshake with calculator type and capabilities. | Existing website tabs, account saves, cloud sharing, 3D and Geometry are future work. |

## Implementation decisions

- The repository ships one npm package. Internal TypeScript modules implement the seven layers. The daemon owns SQLite through Node's built-in driver. Only named exports use standalone JSON files. The gateway never writes the graph database.
- The React/Vite app uses a loopback WebSocket with a one-use pairing token. Gateway requests require a separate local secret. The workspace directory is private user data. An API key sent to the embedded calculator is visible in that browser.
- The browser uses the public calculator API. The CSP allows dynamic compilation required by that library. No tool accepts executable code, arbitrary file paths or arbitrary fetch URLs.
- Agent edits use explicit revisions. Human changes are coalesced for 300 ms and flushed before commands. Animation frames are sampled when requested and checkpointed periodically. A full export carries the host settings alongside the opaque native state.
- The agent team uses Antigravity's `gemini-helium-xhigh` for scoped development work, including a separate tools owner. No model or agent orchestration ships in the product.

## Next checks

1. Run the install and live suite on Linux and macOS and verify the desktop client configurations.
2. Exercise slow networks, close-during-edit recovery and long animation workloads. Measure latency, coverage and the agent benchmark before claiming the proposed release targets.
3. Confirm production API access and distribution terms before publishing packages. No npm release is represented here.

## Maintenance

Each implementation change should update the affected row, verification date and outstanding limits. If live tests were skipped, keep their previous date and state the reason. Record any incompatible schema or protocol change alongside a migration plan. [Agent guide](../agent.md) maps the code and verification steps.
