#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { active, connect, daemon, discover, launch } from './workspace.js';

async function main(command: string) {
  if (command === 'daemon') return daemon();
  if (command === 'stop' || command === 'status') {
    const endpoint = await active();
    if (!endpoint) {
      console.log('Workspace stopped');
      return;
    }
    console.log(JSON.stringify(await connect(endpoint)(command, {})));
    return;
  }
  if (!['mcp', 'open', 'start'].includes(command)) {
    console.error('Usage: desmos-mcp [mcp | start | open | status | stop | daemon]');
    process.exitCode = 1;
    return;
  }
  const endpoint = await launch();
  const rpc = connect(endpoint);
  if ((await rpc('status', {})).demo)
    console.error(
      'Desmos MCP is using the development key for personal testing. Configure DESMOS_API_KEY before starting the daemon for other use.',
    );
  if (command === 'mcp') {
    const { serveStdio } = await import('@modelcontextprotocol/server/stdio');
    const { createServer } = await import('./server.js');
    await serveStdio(() =>
      createServer(async (name, args) => {
        const owner = discover() ?? (await launch());
        try {
          return await connect(owner)(name, args);
        } catch {
          return {
            status: 'error',
            code: 'EXECUTION_UNCERTAIN',
            message: 'Lost contact with the workspace. Read the graph before retrying.',
          };
        }
      }),
    );
  } else {
    console.log(endpoint.origin);
    if (command === 'open') {
      const [exe, ...args] =
        process.platform === 'win32'
          ? ['rundll32.exe', 'url.dll,FileProtocolHandler']
          : process.platform === 'darwin'
            ? ['open']
            : ['xdg-open'];
      spawn(exe, [...args, endpoint.origin], {
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
      }).unref();
    }
  }
}
main(process.argv[2] ?? 'mcp').catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
