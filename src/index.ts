#!/usr/bin/env node
import { spawn } from 'node:child_process';
import {
  MIN_NODE_MAJOR,
  VersionMismatchError,
  WorkspaceAuthError,
  WorkspaceBusyError,
  connect,
  daemon,
  ensureDaemon,
  isConnectionRefused,
  loadConfig,
  packageVersion,
  probeWorkspace,
  validateNodeVersion,
  type Endpoint,
  type WorkspaceConfig,
} from './workspace.js';

const VALID_COMMANDS = new Set(['mcp', 'start', 'open', 'status', 'stop', 'daemon']);
const USAGE =
  'Usage: desmos-mcp [mcp | start | open | status | stop | daemon | serve [--port PORT] | remote-copy SOURCE DESTINATION | remote-account DIRECTORY OWNER_ID [--confirm PLAN]] [--version | --help]';

function formatHelp(version: string): string {
  return [
    `desmos-mcp v${version}`,
    'MCP gateway and interactive graph workspace for the Desmos Graphing Calculator.',
    `Requires Node.js >=${MIN_NODE_MAJOR}.0.0.`,
    '',
    'Usage:',
    '  desmos-mcp [command]',
    '  desmos-mcp --help | -h',
    '  desmos-mcp --version | -v',
    '',
    'Commands:',
    '  mcp      Serve an MCP client over stdio (default)',
    '  start    Start or reuse the local workspace daemon and print its URL',
    '  open     Start or reuse the daemon and open it in a browser',
    '  status   Show workspace status (URL, PID, headless mode)',
    '  stop     Stop the workspace daemon (saved graphs stay on disk)',
    '  daemon   Run the workspace daemon in the foreground with logs on stderr',
    '  serve [--port 3000]  Streamable HTTP gateway (temporary loopback unless configured for hosting)',
    '  remote-copy SOURCE DESTINATION  Offline backup or restore into a new directory',
    '  remote-account DIRECTORY OWNER_ID  Preview removal of one offline remote account',
    '    --confirm PLAN  Permanently remove only the reviewed account and all its projects',
    '',
    'Environment:',
    '  DESMOS_WORKSPACE  Workspace directory (default: ~/.desmos-mcp)',
    '  DESMOS_PORT       Loopback port 0-65535 (default: 4317, auto-fallback if unset)',
    '  DESMOS_HEADLESS   Set to 1 to enable headless calculators (default: 0)',
    '  DESMOS_BROWSER    Optional Playwright channel (e.g. chrome, msedge)',
    '  DESMOS_API_KEY    Desmos API key for embedded calculators',
  ].join('\n');
}

function errorResult(code: string, message: string): Record<string, unknown> {
  return { status: 'error', code, message };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function resolveReadyEndpoint(
  config: WorkspaceConfig,
  clientVersion: string,
): Promise<{ endpoint: Endpoint } | { error: Record<string, unknown> }> {
  const probe = await probeWorkspace(config, clientVersion);
  if (probe.state === 'ok') {
    if (!probe.compatible) {
      return {
        error: errorResult(
          'VERSION_MISMATCH',
          new VersionMismatchError(probe.daemonVersion, clientVersion).message,
        ),
      };
    }
    return { endpoint: probe.endpoint };
  }
  if (probe.state === 'busy') {
    return { error: errorResult('GRAPH_BUSY', new WorkspaceBusyError(probe.endpoint.origin).message) };
  }
  try {
    return { endpoint: (await ensureDaemon()).endpoint };
  } catch (err) {
    if (err instanceof VersionMismatchError) return { error: errorResult(err.code, err.message) };
    if (err instanceof WorkspaceBusyError) return { error: errorResult(err.code, err.message) };
    return { error: errorResult('SESSION_NOT_READY', errorMessage(err)) };
  }
}

async function dispatchOverDaemon(
  config: WorkspaceConfig,
  clientVersion: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const ready = await resolveReadyEndpoint(config, clientVersion);
  if ('error' in ready) return ready.error;
  try {
    return await connect(ready.endpoint)(name, args);
  } catch (err) {
    if (err instanceof WorkspaceAuthError || isConnectionRefused(err)) {
      let restarted: Endpoint;
      try {
        restarted = (await ensureDaemon()).endpoint;
      } catch (startErr) {
        if (startErr instanceof VersionMismatchError)
          return errorResult(startErr.code, startErr.message);
        if (startErr instanceof WorkspaceBusyError) return errorResult(startErr.code, startErr.message);
        return errorResult('SESSION_NOT_READY', errorMessage(startErr));
      }
      try {
        return await connect(restarted)(name, args);
      } catch (retryErr) {
        if (retryErr instanceof WorkspaceAuthError) {
          return errorResult(retryErr.code, 'Workspace authorization failed. Restart and retry.');
        }
        return errorResult(
          'EXECUTION_UNCERTAIN',
          'Lost contact with the workspace. Read the graph before retrying.',
        );
      }
    }
    return errorResult(
      'EXECUTION_UNCERTAIN',
      'Lost contact with the workspace. Read the graph before retrying.',
    );
  }
}

function openBrowser(origin: string): void {
  const [exe, ...args] =
    process.platform === 'win32'
      ? ['rundll32.exe', 'url.dll,FileProtocolHandler']
      : process.platform === 'darwin'
        ? ['open']
        : ['xdg-open'];
  const browser = spawn(exe, [...args, origin], {
    stdio: 'ignore',
    detached: true,
    windowsHide: true,
  });
  browser.once('error', (err) => {
    console.error(`Could not open browser automatically (${err.message}). Open ${origin} manually.`);
  });
  browser.unref();
}

async function main(argv: string[]) {
  if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v')) {
    console.log(packageVersion());
    return;
  }
  if (
    (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) ||
    (argv.length === 2 &&
      (VALID_COMMANDS.has(argv[0]) || ['serve', 'remote-copy', 'remote-account'].includes(argv[0])) &&
      (argv[1] === '--help' || argv[1] === '-h'))
  ) {
    console.log(formatHelp(packageVersion()));
    return;
  }

  const command = argv[0] ?? 'mcp';
  if (
    command === 'remote-account' &&
    (argv.length === 3 || (argv.length === 5 && argv[3] === '--confirm' && argv[4]))
  ) {
    validateNodeVersion();
    const { remoteAccount } = await import('./remote-account.js');
    const outcome = remoteAccount(argv[1], argv[2], argv[4]);
    console.log(JSON.stringify(outcome));
    if (outcome.status === 'partial') process.exitCode = 2;
    return;
  }
  if (command === 'remote-copy' && argv.length === 3) {
    validateNodeVersion();
    const { copyRemoteData } = await import('./remote-backup.js');
    await copyRemoteData(argv[1], argv[2]);
    console.log('Verified remote data copy completed.');
    return;
  }
  if (command === 'serve') {
    validateNodeVersion();
    const { serve } = await import('./remote.js');
    await serve(argv.slice(1));
    return;
  }
  if (argv.length > 1 || !VALID_COMMANDS.has(command)) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  validateNodeVersion();
  const config = loadConfig();
  const clientVersion = packageVersion();

  if (command === 'daemon') {
    await daemon();
    return;
  }

  if (command === 'stop' || command === 'status') {
    const probe = await probeWorkspace(config, clientVersion);
    if (probe.state === 'busy') {
      console.error(new WorkspaceBusyError(probe.endpoint.origin).message);
      process.exitCode = 1;
      return;
    }
    if (probe.state !== 'ok') {
      console.log('Workspace stopped');
      return;
    }
    if (command === 'status') {
      if (!probe.compatible) {
        console.error(new VersionMismatchError(probe.daemonVersion, clientVersion).message);
        console.log(
          JSON.stringify({
            ...probe.status,
            version: probe.daemonVersion ?? null,
            clientVersion,
            compatible: false,
          }),
        );
        return;
      }
      console.log(JSON.stringify(probe.status));
      return;
    }
    console.log(JSON.stringify(await connect(probe.endpoint)('stop', {})));
    return;
  }

  const { endpoint, status } = await ensureDaemon();
  if (status.demo) {
    console.error(
      'Desmos MCP is using the development key for personal testing. Configure DESMOS_API_KEY before starting the daemon for other use.',
    );
  }
  if (command === 'mcp') {
    const { serveStdio } = await import('@modelcontextprotocol/server/stdio');
    const { createMCPServer } = await import('./server.js');
    await serveStdio(() =>
      createMCPServer((name, args) => dispatchOverDaemon(config, clientVersion, name, args)),
    );
    return;
  }
  console.log(endpoint.origin);
  if (command === 'open') openBrowser(endpoint.origin);
}

main(process.argv.slice(2)).catch((err) => {
  console.error(errorMessage(err));
  process.exitCode = 1;
});
