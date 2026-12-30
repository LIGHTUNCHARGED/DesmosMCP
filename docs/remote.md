# Remote Desmos MCP

**Predeployment branch** · Streamable HTTP · Node.js 24+ · one persistent server instance

The server runs the calculator. A user on a phone or computer opens an authenticated URL in a browser. Only the server operator needs Node and Chromium. The released local npx tag remains the stdio edition. No hosted URL or embedded MCP App is published by this branch.

## Run a private development check

Use a clean checkout of this branch. Install Chrome, Edge or Playwright Chromium on the machine running the gateway. For a Playwright-managed browser use `npx playwright install chromium` after `npm ci`.

```sh
git clone --branch remote-mcp https://github.com/LIGHTUNCHARGED/DesmosMCP.git
cd DesmosMCP
npm ci
npm run build
node dist/index.js serve --port 3000
```

`npm run serve:remote -- --port 3000` starts the same compiled server. If installed from a build of this branch, the binary accepts `desmos-mcp serve --port 3000`. The port flag takes precedence over the environment. Port 0 selects an available development port.

Connect [MCP Inspector](https://github.com/modelcontextprotocol/inspector) to `http://127.0.0.1:3000/mcp` using Streamable HTTP. In another terminal try the following.

```sh
npx --yes @modelcontextprotocol/inspector --cli http://127.0.0.1:3000/mcp --transport http --method tools/list --strict
npx --yes @modelcontextprotocol/inspector --cli http://127.0.0.1:3000/mcp --transport http --method tools/call --tool-name create_graph --tool-arg "title=My first graph"
```

Copy the returned graph ID into the following command. The expected value is 5. Open the returned graph URL in the browser and try **Save changes** and **Refresh**.

```sh
npx --yes @modelcontextprotocol/inspector --cli http://127.0.0.1:3000/mcp --transport http --method tools/call --tool-name evaluate_math --tool-arg "graphId=REPLACE_WITH_ID" --tool-arg "latex=2+3"
```

Development mode uses one test identity, loopback-only HTTP and a disposable temporary directory. It has no login. Do not tunnel it or point a proxy at it. Use Ctrl+C for graceful shutdown. It never opens the local stdio database. A forced stop can leave temporary files behind.

## How requests reach the calculator

1. The stdio gateway and HTTP handler share `createMCPServer(dispatch)`, the v2 SDK, the [same 36 tools](tool-reference.md), resources, prompts and graph domain. Each HTTP request is independently authorized. A protocol session ID grants no access.
2. The verified issuer and subject select a user. The server selects the project from configuration. The shared SQLite database stores users, projects and graphs with mandatory owner and project foreign keys. Per-project keys protect revisions, snapshots, retry results and cleanup. A foreign ID returns the same not-found response as a missing ID.
3. A bounded pool leases a separate GraphService, private loopback bridge and Chromium process per active user/project. Each graph gets an isolated browser context. The backend calculator is the only writer. Hosted creation and import persist first, then attempt to warm the calculator. A returned `live: false` and `calculatorError` mean the graph exists but the calculator did not start. Reopen the same ID. Development starts calculators lazily.
4. The hosted viewer edits a local draft. **Save changes** sends a semantic batch with the expected revision. Preview playback stays local. A stale save preserves the draft for review. A refresh that would discard edits asks first. The viewer never attaches to the private writer WebSocket.
5. Idle calculators checkpoint and close. A later live command restores the committed frame. An idle workspace can be retired to admit another user. On `GRAPH_BUSY`, back off. On `EXECUTION_UNCERTAIN`, timeout or disconnect, inspect the graph and history before any retry. Never retry permanent deletion automatically.

## Configure hosted identity

Use a maintained OAuth authorization server and OIDC provider with the same stable issuer and subject for the AI client and browser app. Verify subject matching if your provider uses pairwise identifiers. Restrict sign-in to your intended beta users at that provider.

- The protected resource is the exact URL `https://mcp.example.com/mcp`. The gateway advertises [MCP OAuth discovery](https://modelcontextprotocol.io/specification/latest/basic/authorization) through a Bearer challenge and `/.well-known/oauth-protected-resource/mcp`. The root metadata route also works.
- Configure the provider's authorization server metadata, authorization code flow and S256 PKCE. Choose the client registration mechanism supported by each host. Register the exact callback URLs supplied by the host. The provider handles login, consent, grant revocation and token refresh.
- Issue RS256 access tokens marked `at+jwt` or `application/at+jwt` with a matching issuer, resource audience, expiry and stable subject. A supplied `nbf` must be valid. Scopes use `scope` or `scp`. ID tokens are not accepted as MCP bearer credentials.
- Grant `graphs:read` for basic access. Add `graphs:write` for edits, creation, imports and snapshots. Grant `graphs:delete` separately for deletion. The delete tool still requires confirmation and a current revision. Missing or invalid credentials return 401. Insufficient scopes return 403 with a scope challenge.
- Register a confidential browser client with redirect URI `https://mcp.example.com/auth/callback`, OIDC discovery, RS256 ID tokens and `client_secret_basic`. Browser login requests `openid graphs:read graphs:write graphs:delete` with state, nonce and S256 PKCE. Sessions use host-only Secure, HttpOnly cookies. Writes require the exact browser origin and a CSRF token. The viewer signs out with POST `/logout`.
- Login state expires within five minutes. Browser sessions live in memory for at most one hour, shortened by token expiry. Restarting clears them. Logout removes that browser session. Revoke agent grants at the provider.

### Revocation and provider outages

For revocation checks, configure [OAuth token introspection](https://datatracker.ietf.org/doc/html/rfc7662) at the same trusted issuer. The gateway then checks both MCP bearer tokens and the browser's access token before serving protected requests. The browser access token stays in server memory. Concurrent requests from a single session share one pending check. The provider must identify the browser subject with `sub`. Browser `client_id` and `aud`, if returned, must match the configured viewer client ID. MCP access tokens must be audience-bound to the canonical MCP URL. Returned scopes can narrow the original grant and cannot expand it.

An inactive grant invalidates the corresponding session. When the provider cannot verify an existing browser session, the gateway returns HTTP 503 with a retry delay and denies access. The session can recover once verification succeeds. Local sign-out still requires CSRF protection and remains available during an outage. Without introspection, use short-lived tokens and expect browser access to persist until session expiry, sign-out or restart.

## Operator configuration

Start from [the environment template](../deploy/remote.env.example). Keep real credentials outside Git and limit file permissions. Set the following on the server, never in the AI prompt.

| Setting | Meaning |
| --- | --- |
| `DESMOS_REMOTE_MODE` | Set `hosted` explicitly. Production refuses unauthenticated mode. |
| `DESMOS_REMOTE_HOST`, `DESMOS_REMOTE_PORT` | Loopback and 3000 by default. The container binds internally to 0.0.0.0. Compose publishes only to host loopback. |
| `DESMOS_PUBLIC_ORIGIN` | Canonical HTTPS origin, no path or trailing slash. All graph links derive from this value. |
| `DESMOS_OAUTH_ISSUER`, `DESMOS_OAUTH_JWKS_URI`, `DESMOS_OAUTH_AUDIENCE` | Trusted HTTPS issuer, key set and exact public MCP URL. |
| `DESMOS_OAUTH_CLIENT_ID`, `DESMOS_OAUTH_CLIENT_SECRET` | Confidential web client credentials. |
| `DESMOS_OAUTH_INTROSPECTION_URI` | Optional HTTPS endpoint for both browser and MCP access-token checks. |
| `DESMOS_API_KEY`, `DESMOS_HOSTING_APPROVED` | Issued browser-visible key and explicit `yes` only after obtaining hosted integration permission. The demo key is rejected. |
| `DESMOS_REMOTE_DATA_DIR`, `DESMOS_REMOTE_PROJECT` | Dedicated absolute data directory and server-selected project name. The project defaults to `default`. Do not point this at a local workspace. |
| `DESMOS_ALLOWED_ORIGINS` | Optional comma-separated exact HTTPS origins for MCP requests. No wildcard or forwarded-header trust. |

Default admission limits are 4 active workspaces, 2 active calculators per workspace, 100 stored graphs and a 128 MiB logical budget per project. The Compose template starts with 2 workspaces. Idle timeout is 600 seconds, with 120 requests per minute per identity, 16 concurrent requests globally and a 60-second request deadline. Monitor actual free disk space independently of logical quotas. Configure an additional per-client rate limit at the trusted proxy.

The workspace dispatch limit is half the global concurrency setting, rounded down and clamped to 1–8. For example, at a concurrency of 4 each owner may occupy 2 slots. Waiting for a worker to start or retire consumes a slot. The service only retires workers without active leases. When the pool is busy, use backoff and check the latest revision before submitting an edit.

## Container and hosting plan

```sh
docker build -t desmos-remote .
docker compose config --no-env-resolution --quiet
```

For later private staging, copy the template to `.env.remote` and set actual values. Compose uses a non-root browser user, memory and CPU limits, a read-only root filesystem, temporary space and a persistent volume at `/data`. Check host kernel support for the [Chromium sandbox](https://playwright.dev/docs/docker) and enforce a restricted egress policy. Do not add privileged access or disable sandboxing to make a smoke check pass. Allow required identity-provider endpoints and the authorized Desmos API and font assets. The application also filters browser requests. Independent OS-level isolation and redirect-aware egress controls require validation on the target host.

Terminate HTTPS at a trusted proxy, using [the route allowlist](../deploy/Caddyfile.example) as a starting point. Replace the example host consistently. Never expose the private worker, `/rpc`, `/pair`, `/ws`, database files or the Docker socket. The HTTP listener relies on this proxy for transport encryption. Restrict the internal network accordingly. Probe `/health/live` and `/health/ready` with the configured Host. Readiness checks storage access and admission capacity. It does not probe external services.

Hosted request logs contain a request ID, HTTP status, elapsed milliseconds, active requests and workspace count. When available, logs also include a process-local workspace pseudonym, allowlisted method and tool names, outcome and revision. The pseudonym rotates on restart. Treat these records as private operational data. Reject or redact query strings, credentials, request bodies and graph contents at the proxy too. An unknown method or tool does not become a log label.

For a free trial, start with an [Oracle Cloud Always Free A1 instance](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) if regional capacity permits. Its published allowance is equivalent to 2 OCPUs and 12 GB RAM with persistent block storage. Validate the ARM64 image, browser sandbox, latency and memory on that machine. Idle VMs may be reclaimed. [Render Free](https://render.com/docs/free) has ephemeral storage, which is unsuitable for this single-instance SQLite design.

## Backup, restore and account removal

Keep a single writer on a local persistent disk. Remote schema v1 stores ownership and committed graph frames in `remote.sqlite` with WAL, snapshots in `remote-graphs/<workspace UUID>/` and the exclusive writer lock in `remote-owner.sqlite`. Local stdio schema v2 is separate. To move a local graph, explicitly export and import its portable document. This assigns a new ID.

Stop admission and shut down the gateway before making a consistent copy. Use separate protected directories. Run as the owner of the data. Work from a writable staging copy of any read-only backup because the tool acquires the source lock.

```sh
node dist/index.js remote-copy /data/desmos /backups/desmos-001
node dist/index.js remote-copy /backups/desmos-001 /restore/desmos-001
```

The command uses SQLite backup, checks integrity, ownership and revision links, and verifies managed snapshots. A backup carries a checksum manifest. Restore checks it before copying into a new or empty directory. Keep backup storage encrypted and authenticated separately. Test retrieval as two users in isolation before switching the data path. For rollback, stop the new server and return to the previous image and verified data copy. Do not downgrade a live schema.

History retains up to 100 undo entries. Named snapshots and keyed retry records count toward storage. Confirmed graph deletion removes its history, receipts and workspace snapshots. Pending file cleanup retries on workspace startup. Existing downloads and independent backups survive. Set and communicate backup retention and deletion lag before external use.

### Remove a remote account offline

Only the operator can run this command. It has no HTTP route or MCP tool. It covers **all projects for one owner** in the selected remote database. For a single graph use the normal viewer confirmation instead.

1. Verify the requester's identity and offer an export. Match the verified issuer and subject to the internal UUID in the remote database's `users.id`. Never use an email, graph ID or project ID as the account identifier.
2. Revoke access at the provider, prevent new grants and shut down the gateway. This also clears in-memory browser sessions. Keep the gateway stopped throughout the procedure.
3. Preview the deletion with `node dist/index.js remote-account /data/desmos OWNER_UUID`. Use the actual data directory. Check the counts and confirm the scope with the user. The preview returns a confirmation string tied to the account and its current data.
4. **Only after confirmation**, run `node dist/index.js remote-account /data/desmos OWNER_UUID --confirm PLAN` with that exact string. A changed plan must be reviewed again. This permanently removes the owner's graphs, revisions, retry records and managed snapshots, then the projects and local identity mapping. It does not delete an external identity-provider account.
5. Check the outcome. A `partial` result exits with code 2. Resolve file access problems before requesting a new preview. Review any untracked files separately. Do not delete a shared directory to resolve a partial result. Verify other accounts before reopening admission. Keep access revoked to prevent creation of a new workspace. Address prior backups under the approved retention policy, including reapplying confirmed removals after recovery.

## Verification and release boundary

- `npm run test:remote` exercises the real token verifier and browser session flow with a simulated identity provider, stateless transport, denial cases, shared storage, project boundaries, quotas, worker recovery, draft handling, account removal and backup/restore.
- `npm test` adds the original offline suite. `npm run test:package` verifies the local distribution path in isolation.
- `npm run test:e2e` needs network access to Desmos. It runs local and remote browser tests sequentially, including a mobile-sized preview, revision-checked slider save, preservation of an overlapping draft, calculator eviction and restoration, projectile range and two intersecting curves. A generated wave fixture checks that playback advances for 30 seconds without posting graph changes. Its diagnostic output reports cold creation time and p95 latency for 20 warm reads and 20 slider edits on loopback. Repeat these measurements on the target server before selecting production limits.
- Docker CI builds the container and launches the hosted entrypoint with synthetic settings and networking disabled. It checks health, OAuth discovery, missing credentials, and blocked private routes. A successful control-plane check does not prove browser sandbox compatibility on a VPS.

No domain, live authorization provider, public endpoint or external client account is configured here. Obtain authorization for hosted Desmos use, review privacy and recovery policy, and verify the real authorization flow and calculator sandbox before allowing external access. The next stage can connect compatible hosts to the canonical HTTPS URL. In-chat MCP Apps are a later phase.
