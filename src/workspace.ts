import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { Dispatch } from './tools.js';

export const directory = resolve(process.env.DESMOS_WORKSPACE || join(homedir(), '.desmos-mcp'));
const descriptor = join(directory, 'daemon.json');
type Endpoint = { origin: string; token: string };

export function discover(): Endpoint | undefined {
  try {
    const endpoint = JSON.parse(readFileSync(descriptor, 'utf8'));
    if (/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(endpoint.origin) && /^[0-9a-f]{64}$/.test(endpoint.token))
      return endpoint;
  } catch {
    /* No active workspace yet. */
  }
}

export function connect(endpoint: Endpoint): Dispatch {
  return async (name, args) => {
    const response = await fetch(endpoint.origin + '/rpc', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + endpoint.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, args }),
      redirect: 'error',
      signal: AbortSignal.timeout(name === 'status' ? 1200 : 55000),
    });
    if (response.status === 403) throw new Error('Workspace authorization failed');
    return (await response.json()) as Record<string, unknown>;
  };
}
export async function active() {
  const endpoint = discover();
  if (endpoint)
    try {
      if ((await connect(endpoint)('status', {})).status === 'ok') return endpoint;
    } catch {
      /* Stale descriptor. */
    }
}
export async function launch() {
  const running = await active();
  if (running) return running;
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('index.js', import.meta.url)), 'daemon'],
    { windowsHide: true, detached: true, stdio: 'ignore' },
  );
  child.unref();
  for (let i = 0; i < 100; i++) {
    await delay(100);
    const endpoint = await active();
    if (endpoint) return endpoint;
  }
  throw new Error('Could not start the Desmos daemon. Run desmos-mcp daemon for details.');
}
export async function daemon() {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = await import('node:sqlite');
  // OS-backed exclusive lock, automatically released even on an unclean exit.
  const lock = new DatabaseSync(join(directory, 'owner.sqlite'));
  try {
    lock.exec('BEGIN EXCLUSIVE');
  } catch {
    lock.close();
    throw new Error('Workspace already has an owner');
  }
  const { startDaemon } = await import('./daemon.js');
  const port = Number(process.env.DESMOS_PORT ?? 4317);
  const token = randomBytes(32).toString('hex');
  let closing = false;
  async function stop() {
    if (closing) return;
    closing = true;
    rmSync(descriptor, { force: true });
    await instance.close();
    lock.close();
  }
  const options = {
    directory,
    token,
    port,
    headless: process.env.DESMOS_HEADLESS === '1',
    onStop: () => void stop(),
  };
  const instance = await startDaemon(options).catch((err) => {
    if (err.code !== 'EADDRINUSE' || process.env.DESMOS_PORT) throw err;
    return startDaemon({ ...options, port: 0 });
  });
  const pending = descriptor + '.tmp';
  writeFileSync(pending, JSON.stringify({ origin: instance.origin, token }), { mode: 0o600 });
  renameSync(pending, descriptor);
  console.error('Desmos MCP workspace at ' + instance.origin);
  process.once('SIGTERM', () => void stop());
  process.once('SIGINT', () => void stop());
}
