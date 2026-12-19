# Working on Desmos MCP

Read [the status log](docs/STATUS.md), [SRS](docs/software_requirements_specification_srs.md) and [architecture](docs/Architecture.md) first. Treat required v1 behavior and the official public Desmos API as the boundaries. Keep existing work intact. Coordinate changes to shared contracts with the maintainer. Update docs/STATUS.md after each milestone with verified behavior, remaining issues and reproducible checks.

- One persistent loopback daemon per workspace owns graph revisions, the SQLite database, JSON saves, and the WebSocket bridge. The stateless MCP gateway forwards validated actions. Use the same domain schemas for tools, application service and browser.
- Keep GraphSpec semantic and native state opaque. Only the calculator adapter may call Desmos. Never invent undocumented API methods, edit private state, fake a live evaluation, or add arbitrary JS execution. No website control, extension, cloud backend or embedded LLM in v1.
- Protect user edits. Serialize writes per graph, enforce expectedRevision and idempotency, and report ambiguous execution explicitly. Keep pairing material and local data out of logs and Git. Reserve stdout for MCP frames.
- Use strict TypeScript, ESM .js specifiers in server code, Zod v4 and the installed official MCP v2 SDK. Keep changes scoped. Run type checks, tests and the relevant browser or protocol checks. Distinguish mock from live results.
- Development is coordinated by the lead agent. For delegated work use Antigravity Gemini Helium XHigh with explicit file ownership, including a dedicated tools agent. Review and test all returned work. No agent runtime ships in the product. Never push, publish, change global settings or expose keys as part of delegated tasks.
