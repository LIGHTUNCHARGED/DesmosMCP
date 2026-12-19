# Desmos MCP

Build and edit interactive 2D graphs from an MCP client. A persistent local workspace hosts the official Desmos calculator. Open the returned URL to adjust sliders, change equations, and see what an agent changed. A second client can continue working on the same graph.

[Project status](docs/STATUS.md) · [Tool reference](docs/tool-reference.md) · [Architecture](docs/Architecture.md) · [Requirements](docs/software_requirements_specification_srs.md) · [Agent guide](agent.md)

## Run locally

Use Node.js 24 LTS or later and npm. The browser needs access to the [Desmos v1.12 API](https://www.desmos.com/api/v1.12/docs/index.html). For local personal prototyping, the daemon announces when it uses the [public development key](https://github.com/desmosinc/desmos-sample-cms). Set `DESMOS_API_KEY` before starting the daemon to use an issued key. The browser must be able to see that key. Check [Desmos API access](https://www.desmos.com/my-api) before production use.

```sh
git clone https://github.com/LIGHTUNCHARGED/DesmosMCP.git
cd DesmosMCP
npm ci
npm run build
node dist/index.js open
```

Pick a preset or create a blank graph. The toolbar shows connection status and the committed revision. **Pause agent** prevents agent edits. **History** holds snapshots and earlier revisions. **Export** downloads a portable JSON document or a rendered image.

| Command | Effect |
| --- | --- |
| `node dist/index.js mcp` | Start a stdio gateway and find or launch the workspace daemon. This is also the default command. |
| `node dist/index.js start` | Print the local URL and leave the daemon running. |
| `node dist/index.js open` | Open the workspace in your default browser. |
| `node dist/index.js status` | Show the active URL, PID and mode. |
| `node dist/index.js stop` | Stop the daemon and its headless pages. Saved graphs stay on disk. |
| `node dist/index.js daemon` | Run in the foreground to see startup diagnostics. |

## Connect an MCP client

Use the absolute path to the compiled entry point. Merge the entry below into the client's MCP server configuration. The same stdio definition works in an `mcpServers` block for [Claude Desktop](https://modelcontextprotocol.io/docs/develop/connect-local-servers), [Cursor](https://cursor.com/guides/coding-agent-mcp) and Windsurf. In clients with a server editor, choose stdio and use the same command and arguments.

```json
{
  "mcpServers": {
    "desmos": {
      "command": "node",
      "args": ["C:/Learning/DESMOS/dist/index.js", "mcp"],
      "env": { "DESMOS_HEADLESS": "1" }
    }
  }
}
```

For [Claude Code](https://code.claude.com/docs/en/mcp) from the checkout on macOS or Linux, use `claude mcp add --transport stdio desmos -- node "$PWD/dist/index.js" mcp`. Other CLI agents can launch `node /absolute/path/to/dist/index.js mcp`. Keep stdout reserved for protocol messages.

The first gateway determines daemon settings. Stop the existing daemon before changing them. Set the same `DESMOS_WORKSPACE` in every client sharing a workspace.

| Environment variable | Default and behavior |
| --- | --- |
| `DESMOS_WORKSPACE` | `~/.desmos-mcp` holds SQLite revisions, the local connection descriptor and `graphs/*.desmos.json` snapshots. Keep this directory private. |
| `DESMOS_PORT` | Loopback port 4317 with automatic fallback when busy. Set to 0 for an OS-assigned port. |
| `DESMOS_HEADLESS` | Off by default. Set to 1 to launch a hidden calculator on demand. Opening the graph URL transfers it to the interactive tab. |
| `DESMOS_BROWSER` | Optional Playwright channel such as `chrome` or `msedge`. Automatic discovery tries Playwright Chromium, Chrome and Edge. Run `npx playwright install chromium` if needed. |

## First graph

Ask the agent to call `create_graph` with a title. Follow its `url` and wait for **Live** unless headless mode is enabled. Send `batch_mutate` with the returned graph ID and revision. Either camelCase or the following top-level aliases work.

```json
{
  "graph_id": "<returned graphId>",
  "expected_revision": 0,
  "idempotencyKey": "quadratic-1",
  "operations": [
    { "op": "set_expression", "id": "a", "latex": "a=1", "sliderBounds": { "min": "-5", "max": "5", "step": "0.1" } },
    { "op": "set_expression", "id": "b", "latex": "b=2" },
    { "op": "set_expression", "id": "curve", "latex": "y=ax^2+b", "dependencies": ["a", "b"] },
    { "op": "set_viewport", "bounds": { "left": -5, "right": 5, "bottom": -2, "top": 20 } }
  ]
}
```

Evaluate `a+b` with `evaluate_math`, then change the slider by hand and call `get_graph`. Read the current revision before the next edit. On a conflict, reconcile the changes first. Reuse an idempotency key only with the same request. Strict mode rolls back new expression errors. Draft mode keeps them for repair.

The resource `desmos://examples/simulations` contains five runnable graph payloads and numerical checks. For example, ask an agent to open the gradient descent example, set the learning rate to 0.15, start its timer and verify convergence. The host timer supports one scalar update at a time. See [current limits](docs/STATUS.md) before requesting native ticker or website features.

## Development

```sh
npm run typecheck
npm run lint
npm test
npm run test:integration
npm run test:e2e
npm run inspect
```

The first four commands run without loading Desmos. The live suite builds the app, launches two real stdio clients, and uses a temporary workspace and headless Chromium. It requires network access to the calculator. Inspector is interactive. Rebuild and restart running daemons after code changes.
