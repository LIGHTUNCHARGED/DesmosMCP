# Desmos MCP handoff

Read [AGENTS.md](AGENTS.md) for contributor instructions and [docs/STATUS.md](docs/STATUS.md) for the latest verified scope. The product is a local TypeScript bridge between any MCP client and an embedded 2D Desmos calculator. The external coding team is separate from the product. There is no LLM inside the server.

## Trace an edit

1. `src/index.ts` and `src/workspace.ts` locate the daemon for `DESMOS_WORKSPACE`. Only the daemon owns the SQLite writer. A gateway can exit without deleting graphs.
2. `src/server.ts` exposes MCP tools, prompts and resources. `src/tools.ts` describes each tool and normalizes aliases. The daemon parses arguments again at its trust boundary.
3. `src/service.ts` serializes work by graph, checks retries and revisions, flushes human changes, chooses capabilities and commits results. `src/domain.ts` defines GraphSpec 1.0 and the pure operation reducer. Keep these free of browser objects.
4. `src/daemon.ts` binds loopback, serves the built web client and protects IPC. `src/bridge.ts` correlates WebSocket messages defined by `src/protocol.ts`. A session ID equals the graph UUID in v1. Each browser connection has its own epoch and calculator ID.
5. `web/client.ts` coordinates hydration, change events, strict rollback and acknowledgement. `web/calculator.ts` and `web/helpers.ts` map public APIs. `web/controls.ts` and `web/playback.ts` implement host behavior. `web/main.tsx` owns the toolbar, presets, session selector and history UI. `src/headless.ts` uses this same client in Chromium.
6. `src/store.ts` keeps the semantic document and unmodified native snapshot together. Store writes use bound parameters. The database schema uses SQLite user_version. Never set an earlier revision number when undoing an edit.

## Working agreements

- Target the [SRS](docs/software_requirements_specification_srs.md) and check the [architecture](docs/Architecture.md) for intent and future work. The verified project status takes precedence over assumptions about what is already implemented.
- Use Node 24+, `npm ci` and `npm run build`. Stop a running development daemon before verifying rebuilt code. For isolated checks set a temporary `DESMOS_WORKSPACE` and `DESMOS_PORT=0`. Never run destructive tests on a person's saved workspace.
- Run `npm run typecheck`, `npm run lint`, `npm test` and `npm run test:e2e`. Only the last needs an actual supported browser and network access. Keep a failing case as a regression test. Update [the reference](docs/tool-reference.md), example resources and status when changing behavior.
- A compatible native snapshot restores visual details. Semantic metadata, custom animation, grouping and point actions require the complete exported document. Never change undocumented fields in a native snapshot. Use the [public API documentation](https://www.desmos.com/api/v1.12/docs/index.html) and report unsupported capabilities.
- For delegated work, specify one owner per file, the interfaces they may use, acceptance tests and explicit exclusions. Assign one agent to the tools and MCP documentation. Recheck examples in a real calculator before claiming they work. Agents must never publish, expose user data or change credentials.
- Keep pairing secrets, daemon descriptors, test captures, personal API keys, build output and local data out of Git. Only the published Desmos development key is allowed in source. Review the repo status before committing.
