# Desmos MCP

Create a 2D graph from an AI client, change a slider in the browser, then ask the agent to inspect the same graph. The MCP gateway and the official Desmos calculator share a persistent local workspace.

[Remote gateway](docs/remote.md) · [Connect a local client](#connect-an-mcp-client) · [Setup prompt](#setup-prompt) · [Agent guide](docs/agent-guide.md) · [Tool reference](docs/tool-reference.md)

## Try Streamable HTTP on this branch

The `remote-mcp` branch adds a separate HTTP gateway with the same 36 tools, resources and prompts. The server owns the calculator and returns a viewer URL. Use **Save changes** to commit a browser draft and **Refresh** to load agent edits. The browser can run on a phone without Node.js once the service is hosted.

```sh
git clone --branch remote-mcp https://github.com/LIGHTUNCHARGED/DesmosMCP.git
cd DesmosMCP
npm ci
npm run build
node dist/index.js serve --port 3000
```

Point MCP Inspector at `http://127.0.0.1:3000/mcp`. Open `http://127.0.0.1:3000/` on the same machine to see the viewer. This development listener has one temporary test identity and deletes its data on graceful shutdown. Never expose it through a tunnel.

See the [remote operator guide](docs/remote.md) for OAuth, tenant isolation, Docker, backup and restore, and the free hosting recommendation. External hosting, domain and TLS setup, client account tests and in-chat MCP Apps are separate follow-up steps. The npx release below remains the local stdio edition.

## Run with npx

```sh
npx --yes --allow-git=root --ignore-scripts "github:LIGHTUNCHARGED/DesmosMCP#npx-v0.2.1" open
```

This opens the workspace in your browser. Pick a preset or start a blank graph. The compiled server, web app and guides come from the **v0.2.1 release**. You can skip cloning, building and global installation.

You need **Node.js 24 or newer**, npm with `npx`, and access to GitHub and the npm registry. Have Git installed for the GitHub package specifier. No GitHub or npm login is required. The first launch downloads the package and its runtime dependencies. The calculator loads the [Desmos API](https://www.desmos.com/api/v1.12/docs/index.html) over the network.

The [npm Git setting](https://docs.npmjs.com/cli/v12/using-npm/config/#allow-git) applies only to this command. The release has no install scripts. The Git URL selects this repository explicitly. This distribution uses a prebuilt GitHub tag. Do not substitute an unverified npm package with a similar name.

To check the installed version without starting a workspace, replace `open` with `--version`. The expected output is `0.2.1`.

## Connect an MCP client

For an AI agent to call the tools, configure a **stdio** server. You can do this directly without running `open` first. The gateway starts the workspace automatically. Merge the `desmos` entry into your client’s existing configuration and reload its MCP connection.

```json
{
  "mcpServers": {
    "desmos": {
      "command": "npx",
      "args": [
        "--yes",
        "--allow-git=root",
        "--ignore-scripts",
        "github:LIGHTUNCHARGED/DesmosMCP#npx-v0.2.1",
        "mcp"
      ],
      "env": { "DESMOS_HEADLESS": "1" }
    }
  }
}
```

This format is suitable for clients with an `mcpServers` block such as [Claude Desktop](https://modelcontextprotocol.io/docs/develop/connect-local-servers) and [Cursor](https://cursor.com/guides/coding-agent-mcp). In a graphical server editor, enter each argument separately. If a Windows client cannot resolve `npx`, use `npx.cmd` where the client supports command shims, or launch `node` with the absolute path to `npm/bin/npx-cli.js` followed by the same arguments.

**Headless mode** lets agents evaluate math and take screenshots before anyone opens a browser. It requires an installed Chrome, Edge or compatible Playwright Chromium. The first launch determines the daemon settings. If you already ran `open` in browser-only mode, save current work and stop that daemon before starting your configured client. For browser-only use, omit the `env` entry and open the graph URL before editing it.

### First check

Ask your agent to call `list_graphs` and read `desmos://documentation/agent-guide`. An empty list is valid. Then try this prompt.

> Create a projectile simulation with sliders for gravity, launch angle and speed. Show the trajectory and a moving ball. Verify the range for 20 m/s at 45° with gravity 9.81 m/s². Give me the interactive URL and leave the simulation paused.

The expected range is about **40.77 m** without air resistance. Change a slider and ask the agent to inspect the new value. The [agent guide](docs/agent-guide.md) includes the exact JSON. The [reference](docs/tool-reference.md) covers 36 tools including aliases, resources and prompts.

## Setup prompt

Copy this into a coding agent that can edit the target client’s settings.

```text
Install Desmos MCP v0.2.1 for the MCP client I am using. Complete and
verify the setup while preserving other servers, settings and saved graphs.

1. Identify the client and operating system. If the target client is unclear,
   ask which one. Check node --version, npm --version, npx --version and
   git --version. Use Node 24 or newer. Locate the executables using the
   client's actual environment.

2. Check that Git can read the release with
   git ls-remote --exit-code https://github.com/LIGHTUNCHARGED/DesmosMCP.git refs/tags/npx-v0.2.1
   This is a public repository. Do not request a token, put credentials
   in a URL, or change global Git or npm security settings.
   If Git access is unavailable, use the local release archive from the
   README if already downloaded. Do not install an unverified namesake.

3. Verify the distribution with
   npx --yes --allow-git=root --ignore-scripts "github:LIGHTUNCHARGED/DesmosMCP#npx-v0.2.1" --version
   Expect 0.2.1. This check should not start a daemon. Keep the flags
   before the package spec. No source checkout or build is needed.

4. Configure one local stdio server named desmos. Use the client's supported
   editor or CLI, or back up its config before merging these settings.
   command = npx
   args = ["--yes", "--allow-git=root", "--ignore-scripts",
           "github:LIGHTUNCHARGED/DesmosMCP#npx-v0.2.1", "mcp"]
   Set DESMOS_HEADLESS=1 if Chrome, Edge or Playwright Chromium is available
   and I want autonomous use. Otherwise use browser-only mode. Preserve
   DESMOS_WORKSPACE and existing API keys. Keep keys out of the transcript.
   Use the local archive variant instead when Git access is unavailable.

5. With the same environment, run the version command from step 3 with
   status in place of --version. Reuse a compatible running daemon. If
   the version or mode needs to change, protect active edits first and
   use stop before reconnecting. Do not terminate unrelated processes.

6. Reload the MCP connection. Confirm that tools/list includes create_graph,
   get_graph, batch_mutate, evaluate_math and capture_screenshot. Call
   list_graphs without displaying private content. Read the MCP resource
   desmos://documentation/agent-guide if supported. Do not alter or delete
   any existing graph for setup. Distinguish verified client access from a
   successful CLI check. If manual reload is required, give the exact step.

7. Report the installed version, client configuration location, local URL,
   browser mode, checks passed and any remaining issue. Do not publish
   anything or change repository visibility.
```

## Manage the workspace

Substitute the desired command for `open` in the first example.

| Command | Behavior |
| --- | --- |
| `--version`, `--help` | Inspect the package without starting a daemon. |
| `open` | Start or reuse the daemon and open its browser workspace. |
| `start` | Print the local URL and leave the daemon running. |
| `mcp` | Serve MCP over stdio. This is the default command. |
| `status` | Report the actual URL, PID, version and running mode, or report a stopped workspace. |
| `stop` | Close the daemon and headless pages. Saved graphs remain on disk. |
| `daemon` | Run in the foreground for diagnostics. |

Use the same `DESMOS_WORKSPACE` for all clients that should share graphs. Each client has its own gateway. Closing a chat leaves the daemon running.

| Environment variable | Behavior |
| --- | --- |
| `DESMOS_WORKSPACE` | Private storage directory, default `~/.desmos-mcp`. |
| `DESMOS_PORT` | Loopback port 4317 by default, with automatic fallback if busy. Use 0 to request an available port. |
| `DESMOS_HEADLESS` | Set to 1 to launch a hidden calculator on demand. Opening a graph URL transfers control to the visible tab. Default 0. |
| `DESMOS_BROWSER` | Optional browser channel such as `chrome` or `msedge`. |
| `DESMOS_API_KEY` | Issued key for the embedded calculator. The browser can see this key. |

**Back up or delete.** History provides named snapshots and revision restore. Export creates independent JSON, PNG or SVG downloads. The trash icon in Saved graphs and the sessions sidebar permanently removes a graph, its history and its workspace snapshots after confirmation. Check the short ID when titles repeat. Downloads remain intact. Locked snapshot files retry on daemon startup.

## Local archive and troubleshooting

If Git is unavailable, download [desmos-mcp-0.2.1.tgz](https://github.com/LIGHTUNCHARGED/DesmosMCP/releases/download/v0.2.1/desmos-mcp-0.2.1.tgz) and [SHA256SUMS](https://github.com/LIGHTUNCHARGED/DesmosMCP/releases/download/v0.2.1/SHA256SUMS) from the [GitHub release](https://github.com/LIGHTUNCHARGED/DesmosMCP/releases/tag/v0.2.1). Compare its SHA-256 digest with the release checksum, then run this from the download directory.

```sh
npx --yes --ignore-scripts ./desmos-mcp-0.2.1.tgz open
```

For MCP, use `"command": "npx"` and `"args": ["--yes", "--ignore-scripts", "/absolute/path/to/desmos-mcp-0.2.1.tgz", "mcp"]`. Keep the archive in a stable location. The first install still needs access to the runtime dependencies.

| Symptom | Next step |
| --- | --- |
| Git reports access denied or repository not found | Check that the client can reach GitHub and has Git on PATH. Try the release archive if necessary. |
| `EALLOWGIT` | Check the position of `--allow-git=root`. If your organization blocks Git packages, use the approved local archive. |
| Client initialization times out on first use | Run the same command with `--version` in a terminal to warm the npm cache. If Git fetches are slow, use the archive. |
| `VERSION_MISMATCH` | Save work, run `stop` on the shared workspace and restart with the same release in every client. |
| `SESSION_NOT_READY` | Open the graph URL and wait for Live, or check the daemon's headless setting and installed browser. |
| `GRAPH_BUSY` | Wait for queued edits to finish or close the duplicate writable tab. Read the current revision before retrying. |

## Security and data

The daemon listens on `127.0.0.1`. It checks browser origins, uses single-use WebSocket pairing tokens and authenticates gateway requests separately. Keep the workspace directory private. It holds a local connection secret, SQLite revisions and named snapshots. Treat local processes with access to this directory as trusted. The browser interface assumes a single trusted computer user.

Pause agent blocks agent edits and deletion. Review destructive requests in your MCP client. Graph text and imported documents are untrusted data. Use the [agent guide](docs/agent-guide.md) for retry and conflict handling.

The browser loads Desmos over HTTPS. Local personal testing uses the [public development key](https://github.com/desmosinc/desmos-sample-cms) when no key is set. Review [Desmos API access](https://www.desmos.com/my-api) before production use. This integration supports embedded 2D graphs. Existing desmos.com tabs, account saves, public share links, 3D and Geometry remain outside its scope.

## Development and verification

```sh
git clone https://github.com/LIGHTUNCHARGED/DesmosMCP.git
cd DesmosMCP
npm ci
npm run typecheck
npm run lint
npm test
npm run test:package
```

- `npm test` includes the domain, persistence, CLI, simulated calculator, MCP and loopback integration tests. `npm run test:integration` runs the bridge tests alone.
- `npm run pack:release` builds the app and stages a script-free package in `dist/release/package/`. It creates `dist/release/desmos-mcp-0.2.1.tgz`.
- `npm run test:package` rebuilds, packs and uses npm exec with the tarball from a temporary directory. It verifies CLI behavior, stdio, bundled guides, HTTP serving and graph persistence. An empty npm cache requires registry access.
- `npm run test:e2e` exercises real Desmos in an isolated workspace. It requires network access and Chrome, Edge or Playwright Chromium. If needed, run `npx playwright install chromium` in the source checkout.
- `npm run build` followed by `node dist/index.js open` runs the local build. `npm run inspect` opens MCP Inspector.

The CI workflow runs the non-browser checks on Linux, Windows and macOS. For a release, keep the source tag `v0.2.1` separate from the prebuilt `npx-v0.2.1` tag. Verify the packaged command and attach the tested archive and checksum to the source release.
