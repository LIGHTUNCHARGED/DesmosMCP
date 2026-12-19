# Desmos MCP

Give an AI agent a live 2D graph you can edit together. Desmos MCP connects a local MCP client to the official Desmos Graphing Calculator. Open a graph in your browser, drag a point or change a slider, and the agent can read the result before its next edit.

[Set up with an agent](#set-up-with-an-agent) · [Manual setup](#manual-setup) · [Agent guide](docs/agent-guide.md) · [Tool reference](docs/tool-reference.md)

> **Try it**
>
> Create a projectile simulation with sliders for gravity, launch angle and speed. Show the trajectory and a moving ball. Verify the range for 20 m/s at 45° with gravity 9.81 m/s², then give me the interactive graph URL.

## Set up with an agent

Copy the entire prompt below into a coding agent that has access to your computer and MCP client settings. It covers installation, configuration and a test in a separate workspace.

```text
Install Desmos MCP from https://github.com/LIGHTUNCHARGED/DesmosMCP.git
and connect it to the MCP client I am using. Work through the steps and
verify the result. Keep my other MCP servers, settings and graphs intact.

1. Identify the target client and OS. If several clients are plausible,
   ask which one to configure. Check for Git, Node.js 24 or newer and npm.
   Find the absolute Node executable path with node -p "process.execPath".
   Use an existing suitable Node installation when possible.

2. Reuse an existing checkout if its origin matches the repository above.
   Otherwise clone it into a stable user-owned directory. Never overwrite
   another project or discard local edits. Work from the repository root.
   Read README.md and docs/agent-guide.md.

3. Run npm ci, npm run build, npm run typecheck and npm test. Verify
   dist/index.js and dist/web/index.html exist. Resolve the absolute entry
   path with node -p "require('node:path').resolve('dist/index.js')".
   Fix environment or dependency issues before continuing.

4. Enable headless use unless I requested browser-only mode. Look for
   Playwright Chromium, Chrome or Edge. If none is available, run
   npx playwright install chromium. With browser and network access,
   run npm run test:e2e. It uses temporary workspaces and tests real
   calculator interactions, including deletion of disposable graphs.
   If the live check cannot run, report the reason and which tests passed.

5. Configure the client's local stdio server named desmos. Use the client's
   supported configuration editor, CLI or file format. Back up a file before
   editing it. Merge this entry without replacing unrelated settings.
   Use the actual paths from steps 1 and 3, with no placeholders left.
     command = absolute Node executable
     args = [absolute path to dist/index.js, "mcp"]
     env = { "DESMOS_HEADLESS": "1" }
   For browser-only use, omit DESMOS_HEADLESS. Preserve a configured
   DESMOS_WORKSPACE and any existing API key. Never print a key or put it
   in source control. Use the same workspace and mode for every launch.
   Run Node directly. Keep stdout available for MCP JSON-RPC.

6. With those same environment settings, run node dist/index.js status.
   If stopped, run node dist/index.js start and check status again. Reuse a
   compatible daemon. If an older daemon needs restarting, protect active
   edits first and use the project's stop and start commands. Do not kill
   unrelated processes. Report the actual local URL, which may vary.

7. Reload the client's MCP connection when supported. Verify that the client
   discovers create_graph, get_graph, batch_mutate and evaluate_math. Call
   list_graphs without printing private graph data and read the resource
   desmos://documentation/agent-guide if resources are supported. Never
   delete or modify an existing graph to verify setup. If the host requires
   a manual reload, explain that single remaining step and distinguish
   local test results from verified client connectivity.

8. Return the install path, client configuration location, workspace URL,
   headless status, tests run and any remaining issue. Give me a short
   first graph prompt. Do not publish packages or change remote repositories.
```

## Manual setup

Use **Node.js 24+** and npm. The calculator loads the [Desmos JavaScript API](https://www.desmos.com/api/v1.12/docs/index.html) over the network. Graphs, revisions and snapshots stay on your machine.

```sh
git clone https://github.com/LIGHTUNCHARGED/DesmosMCP.git
cd DesmosMCP
npm ci
npm run build
```

For browser-only use, run `node dist/index.js open` and pick a preset. For autonomous evaluation and screenshots, set `DESMOS_HEADLESS=1` **before the first launch**. Use `$env:DESMOS_HEADLESS='1'` in PowerShell or `export DESMOS_HEADLESS=1` in a POSIX shell. The runner tries Playwright Chromium, Chrome and Edge. If none is installed, run `npx playwright install chromium`.

### Connect your client

For [Claude Desktop](https://modelcontextprotocol.io/docs/develop/connect-local-servers), [Cursor](https://cursor.com/guides/coding-agent-mcp) or Windsurf, merge the following into the client's MCP configuration. Replace the example path with the absolute path to your build. Use the full Node executable path if the desktop client cannot find `node`.

```json
{
  "mcpServers": {
    "desmos": {
      "command": "node",
      "args": ["/absolute/path/to/DesmosMCP/dist/index.js", "mcp"],
      "env": { "DESMOS_HEADLESS": "1" }
    }
  }
}
```

On Windows, forward slashes work in JSON paths such as `C:/projects/DesmosMCP/dist/index.js`. For [Claude Code](https://code.claude.com/docs/en/mcp) on macOS or Linux, run the following from the checkout.

```sh
claude mcp add --transport stdio desmos -- node "$PWD/dist/index.js" mcp
```

Reload the MCP connection. Ask the agent to call `list_graphs` and read `desmos://documentation/agent-guide`. An empty list is valid. The [agent guide](docs/agent-guide.md) walks through a slider, a simulation and a targeted repair. The [tool reference](docs/tool-reference.md) lists exact fields, aliases, resources and errors.

## Manage your workspace

Each MCP client launches a small stdio gateway. Clients using the same workspace share one local daemon. Closing a chat leaves your graphs available.

| Run from the checkout | Result |
| --- | --- |
| `node dist/index.js open` | Open the local workspace in your browser. |
| `node dist/index.js start` | Start or reuse the daemon and print its URL. |
| `node dist/index.js status` | Check the URL, PID and headless mode. |
| `node dist/index.js stop` | Stop the daemon and its headless pages. Saved graphs stay on disk. |
| `node dist/index.js mcp` | Serve an MCP client over stdio. This is the default command. |
| `node dist/index.js daemon` | Run in the foreground with startup diagnostics. |

**Keep a backup.** Use History to save a named snapshot or restore an earlier revision. Use Export to download a portable `.desmos.json` file or an image. Pause agent blocks agent edits, including deletion.

**Delete a graph.** Select the trash icon in Saved graphs or the sessions sidebar. Check the title and short ID before confirming, especially if titles repeat. Deletion closes the connected calculator and permanently removes the graph, its revisions and all workspace snapshots. Downloaded exports and other graphs are unaffected. If the graph changed, review its new revision and confirm again. A locked snapshot file is retried at the next daemon startup.

### Configuration

The first launch determines daemon settings. Restart the daemon after changing them. Use the same workspace path for the CLI and all clients.

| Variable | Behavior |
| --- | --- |
| `DESMOS_WORKSPACE` | Defaults to `~/.desmos-mcp`. Holds SQLite history, a private daemon descriptor and named snapshots under `graphs/`. |
| `DESMOS_PORT` | Defaults to loopback port 4317 with automatic fallback if busy. Use 0 for an OS-assigned port. |
| `DESMOS_HEADLESS` | Set to 1 for on-demand hidden calculators. Opening the graph URL transfers control to the interactive tab. |
| `DESMOS_BROWSER` | Optional Playwright browser channel such as `chrome` or `msedge`. |
| `DESMOS_API_KEY` | An issued key for the embedded calculator. It is visible to the browser. The fallback is the [public development key](https://github.com/desmosinc/desmos-sample-cms) for personal prototyping. Review [Desmos API access](https://www.desmos.com/my-api) before production use. |

## Development

- `npm run typecheck`, `npm run lint` and `npm test` cover strict TypeScript, formatting and offline tests.
- `npm run test:integration` exercises the local HTTP and WebSocket bridge.
- `npm run test:e2e` builds the app and uses temporary workspaces, real stdio clients and a Chromium browser. It requires network access to Desmos.
- `npm run inspect` launches MCP Inspector against the compiled entry point.

This version supports local embedded 2D graphs. Existing desmos.com tabs, account saves, public share links, 3D and Geometry are outside its current scope.
