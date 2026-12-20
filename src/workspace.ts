import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { Dispatch } from './tools.js';

export const MIN_NODE_MAJOR = 24;
export const DEFAULT_PORT = 4317;
export const STATUS_TIMEOUT_MS = 1500;
export const RPC_TIMEOUT_MS = 55000;

const MAX_DESCRIPTOR_BYTES = 4096;
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ORIGIN_RE = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/;
const TOKEN_RE = /^[0-9a-f]{64}$/;
const PORT_RE = /^(?:0|[1-9]\d{0,4})$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const DESCRIPTOR_VERSION_RE = /^[0-9A-Za-z.+-]{1,64}$/;
const LOCK_BUSY_TIMEOUT_MS = 500;
const EXIT_GRACE_MS = 300;
const LAUNCH_TIMEOUT_MS = 15000;
const LAUNCH_POLL_MS = 100;

export interface Endpoint {
  origin: string;
  token: string;
  pid?: number;
  version?: string;
}

export interface DaemonStatus {
  status: 'ok';
  origin: string;
  pid?: number;
  headless?: boolean;
  demo?: boolean;
  version?: string;
  [key: string]: unknown;
}

export interface WorkspaceConfig {
  directory: string;
  descriptor: string;
  lockFile: string;
  port: number;
  explicitPort: boolean;
  headless: boolean;
}

export type DescriptorState =
  { state: 'missing' } | { state: 'damaged'; reason: string } | { state: 'valid'; endpoint: Endpoint };

export type ProbeResult =
  | {
      state: 'ok';
      endpoint: Endpoint;
      status: DaemonStatus;
      compatible: boolean;
      daemonVersion?: string;
    }
  | { state: 'missing' }
  | { state: 'damaged'; reason: string }
  | { state: 'unreachable'; endpoint: Endpoint }
  | { state: 'unauthorized'; endpoint: Endpoint }
  | { state: 'busy'; endpoint: Endpoint };

export interface LaunchOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  pollMs?: number;
  checkVersion?: boolean;
  entryArgs?: string[];
}

export interface ActiveDaemon {
  endpoint: Endpoint;
  status: DaemonStatus;
}

export interface DaemonHandle {
  origin: string;
  pid: number;
  version: string;
  stop: () => Promise<void>;
}

export class VersionMismatchError extends Error {
  readonly code = 'VERSION_MISMATCH' as const;
  readonly daemonVersion: string | undefined;
  readonly clientVersion: string;

  constructor(daemonVersion: string | undefined, clientVersion: string) {
    const running = daemonVersion ? `v${daemonVersion}` : 'an unknown (likely older) version';
    super(
      `Running workspace daemon (${running}) is incompatible with client v${clientVersion}. ` +
        'Save or close active edits, run "desmos-mcp stop", then retry.',
    );
    this.name = 'VersionMismatchError';
    this.daemonVersion = daemonVersion;
    this.clientVersion = clientVersion;
  }
}

export class WorkspaceBusyError extends Error {
  readonly code = 'GRAPH_BUSY' as const;

  constructor(origin: string) {
    super(
      `Workspace daemon at ${origin} is busy or not responding. ` +
        'Retry shortly, or run "desmos-mcp stop" and start again if it remains stuck.',
    );
    this.name = 'WorkspaceBusyError';
  }
}

export class WorkspaceAuthError extends Error {
  readonly code = 'UNAUTHORIZED' as const;

  constructor() {
    super('Workspace authorization failed');
    this.name = 'WorkspaceAuthError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return undefined;
}

function sqliteErrCode(err: unknown): number | undefined {
  if (typeof err === 'object' && err !== null && 'errcode' in err && typeof err.errcode === 'number') {
    return err.errcode;
  }
  return undefined;
}

function isTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'TimeoutError' || err.name === 'AbortError' || errorCode(err) === 'ABORT_ERR';
}

export function isConnectionRefused(err: unknown, seen = new Set<unknown>()): boolean {
  if (typeof err !== 'object' || err === null || seen.has(err)) return false;
  seen.add(err);
  if (errorCode(err) === 'ECONNREFUSED') return true;
  if ('cause' in err && isConnectionRefused(err.cause, seen)) return true;
  if ('errors' in err && Array.isArray(err.errors)) {
    return err.errors.some((item) => isConnectionRefused(item, seen));
  }
  return false;
}

function isValidOrigin(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = ORIGIN_RE.exec(value);
  if (!match) return false;
  const port = Number.parseInt(match[1], 10);
  return port >= 1 && port <= 65535;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function packageVersion(): string {
  const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed) || typeof parsed.version !== 'string' || !VERSION_RE.test(parsed.version)) {
    throw new Error('Could not read a valid package version from package.json.');
  }
  return parsed.version;
}

export function validateNodeVersion(version: string = process.versions.node): void {
  const match = /^(\d+)\./.exec(version);
  const major = match ? Number.parseInt(match[1], 10) : Number.NaN;
  if (!Number.isInteger(major) || major < MIN_NODE_MAJOR) {
    throw new Error(
      `Desmos MCP requires Node.js >=${MIN_NODE_MAJOR}.0.0 (detected ${version}). Upgrade Node.js and retry.`,
    );
  }
}

export function resolveWorkspaceDir(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.DESMOS_WORKSPACE;
  if (raw === undefined || raw === '') return resolve(join(homedir(), '.desmos-mcp'));
  if (raw.includes('\0')) {
    throw new Error('Invalid DESMOS_WORKSPACE: path must not contain null bytes.');
  }
  if (raw.trim().length === 0) {
    throw new Error('Invalid DESMOS_WORKSPACE: path must not be whitespace-only.');
  }
  if (raw === '~') return resolve(homedir());
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return resolve(join(homedir(), raw.slice(2)));
  return resolve(raw);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkspaceConfig {
  const dir = resolveWorkspaceDir(env);
  const rawPort = env.DESMOS_PORT;
  let port = DEFAULT_PORT;
  let explicitPort = false;
  if (rawPort !== undefined && rawPort !== '') {
    if (!PORT_RE.test(rawPort)) {
      throw new Error(`Invalid DESMOS_PORT "${rawPort}". Expected an integer between 0 and 65535.`);
    }
    const parsedPort = Number.parseInt(rawPort, 10);
    if (parsedPort < 0 || parsedPort > 65535) {
      throw new Error(`Invalid DESMOS_PORT "${rawPort}". Expected an integer between 0 and 65535.`);
    }
    port = parsedPort;
    explicitPort = true;
  }

  const rawHeadless = env.DESMOS_HEADLESS;
  let headless = false;
  if (rawHeadless === '1') headless = true;
  else if (rawHeadless !== undefined && rawHeadless !== '' && rawHeadless !== '0') {
    throw new Error(
      `Invalid DESMOS_HEADLESS "${rawHeadless}". Expected "1" to enable headless mode, or "0" / unset to disable it.`,
    );
  }

  const rawApiKey = env.DESMOS_API_KEY;
  if (rawApiKey !== undefined && rawApiKey !== '') {
    if (rawApiKey.trim().length === 0 || CONTROL_CHAR_RE.test(rawApiKey)) {
      throw new Error(
        'Invalid DESMOS_API_KEY: value must not be whitespace-only or contain control characters.',
      );
    }
  }

  const rawBrowser = env.DESMOS_BROWSER;
  if (rawBrowser !== undefined && CONTROL_CHAR_RE.test(rawBrowser)) {
    throw new Error('Invalid DESMOS_BROWSER: value must not contain control characters.');
  }

  return {
    directory: dir,
    descriptor: join(dir, 'daemon.json'),
    lockFile: join(dir, 'owner.sqlite'),
    port,
    explicitPort,
    headless,
  };
}

function safeDefaultDirectory(): string {
  try {
    return resolveWorkspaceDir(process.env);
  } catch {
    return '';
  }
}

export const directory = safeDefaultDirectory();

export function ensureWorkspaceDirectory(dir: string): void {
  try {
    const existing = lstatSync(dir);
    if (existing.isSymbolicLink()) {
      let targetIsDir = false;
      try {
        targetIsDir = statSync(dir).isDirectory();
      } catch {
        targetIsDir = false;
      }
      if (!targetIsDir) {
        throw new Error(`Workspace path "${dir}" is not a directory.`);
      }
    } else if (!existing.isDirectory()) {
      throw new Error(`Workspace path "${dir}" is not a directory.`);
    }
  } catch (err) {
    const code = errorCode(err);
    if (code === 'ENOENT') {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } else if (err instanceof Error && err.message.includes('is not a directory')) {
      throw err;
    } else {
      throw new Error(`Could not access workspace directory "${dir}": ${String(err)}`);
    }
  }
  if (!statSync(dir).isDirectory()) {
    throw new Error(`Workspace path "${dir}" is not a directory.`);
  }
  accessSync(dir, constants.R_OK | constants.W_OK);
}

function assertRegularFileStat(
  stat: { isSymbolicLink(): boolean; isFile(): boolean },
  filePath: string,
): void {
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to use symbolic link "${filePath}".`);
  }
  if (!stat.isFile()) {
    throw new Error(`Refusing to use non-regular file "${filePath}".`);
  }
}

function ensureSafeRegularFile(filePath: string, mode: number): void {
  try {
    assertRegularFileStat(lstatSync(filePath), filePath);
    return;
  } catch (err) {
    const code = errorCode(err);
    if (code === 'ELOOP') throw new Error(`Refusing to use symbolic link "${filePath}".`);
    if (code !== 'ENOENT') throw err;
  }

  let fd: number | undefined;
  try {
    fd = openSync(filePath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | O_NOFOLLOW, mode);
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile()) {
      throw new Error(`Refusing to use non-regular file "${filePath}".`);
    }
    const current = lstatSync(filePath, { bigint: true });
    assertRegularFileStat(current, filePath);
    if (
      opened.ino !== 0n &&
      current.ino !== 0n &&
      (current.dev !== opened.dev || current.ino !== opened.ino)
    ) {
      throw new Error(`Refusing to use replaced file "${filePath}".`);
    }
  } catch (err) {
    const code = errorCode(err);
    if (code === 'ELOOP') throw new Error(`Refusing to use symbolic link "${filePath}".`);
    if (code !== 'EEXIST') throw err;
    assertRegularFileStat(lstatSync(filePath), filePath);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function atomicWritePrivateFile(targetPath: string, content: string): Promise<void> {
  try {
    const existing = lstatSync(targetPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`Refusing to overwrite non-regular file "${targetPath}".`);
    }
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') throw err;
  }

  const pending = join(
    dirname(targetPath),
    `.daemon.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
  );
  let fd: number | undefined;
  try {
    fd = openSync(
      pending,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | O_NOFOLLOW,
      0o600,
    );
    writeFileSync(fd, content, 'utf8');
    try {
      fsyncSync(fd);
    } catch (err) {
      const code = errorCode(err);
      if (code !== 'EINVAL' && code !== 'ENOTSUP') throw err;
    }
    closeSync(fd);
    fd = undefined;

    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        renameSync(pending, targetPath);
        return;
      } catch (err) {
        const code = errorCode(err);
        const transient =
          process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY');
        if (!transient || attempt === 4) throw err;
        await delay(25 * (attempt + 1));
      }
    }
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* Already closed. */
      }
    }
    try {
      rmSync(pending, { force: true });
    } catch {
      /* Ignore cleanup failure. */
    }
    throw err;
  }
}

export function inspectDescriptor(descriptorPath: string): DescriptorState {
  let fd: number | undefined;
  try {
    const stat = lstatSync(descriptorPath);
    if (stat.isSymbolicLink()) {
      return { state: 'damaged', reason: 'Descriptor must not be a symbolic link.' };
    }
    if (!stat.isFile()) {
      return { state: 'damaged', reason: 'Descriptor is not a regular file.' };
    }
    if (stat.size > MAX_DESCRIPTOR_BYTES) {
      return { state: 'damaged', reason: 'Descriptor exceeds maximum allowed size.' };
    }
    fd = openSync(descriptorPath, constants.O_RDONLY | O_NOFOLLOW);
    const openStat = fstatSync(fd);
    if (!openStat.isFile() || openStat.size > MAX_DESCRIPTOR_BYTES) {
      return { state: 'damaged', reason: 'Descriptor is invalid or oversized.' };
    }
    const raw = readFileSync(fd, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { state: 'damaged', reason: 'Descriptor contains invalid JSON.' };
    }
    if (!isRecord(parsed)) {
      return { state: 'damaged', reason: 'Descriptor must be a JSON object.' };
    }
    if (!isValidOrigin(parsed.origin)) {
      return { state: 'damaged', reason: 'Descriptor origin must be a valid loopback HTTP URL.' };
    }
    if (typeof parsed.token !== 'string' || !TOKEN_RE.test(parsed.token)) {
      return { state: 'damaged', reason: 'Descriptor token is missing or invalid.' };
    }
    const endpoint: Endpoint = { origin: parsed.origin, token: parsed.token };
    if (parsed.pid !== undefined) {
      if (!isPositiveSafeInt(parsed.pid)) {
        return { state: 'damaged', reason: 'Descriptor pid must be a positive integer.' };
      }
      endpoint.pid = parsed.pid;
    }
    if (parsed.version !== undefined) {
      if (typeof parsed.version !== 'string' || !DESCRIPTOR_VERSION_RE.test(parsed.version)) {
        return { state: 'damaged', reason: 'Descriptor version is invalid.' };
      }
      endpoint.version = parsed.version;
    }
    return { state: 'valid', endpoint };
  } catch (err) {
    const code = errorCode(err);
    if (code === 'ENOENT') return { state: 'missing' };
    if (code === 'ELOOP') return { state: 'damaged', reason: 'Descriptor must not be a symbolic link.' };
    return { state: 'damaged', reason: 'Descriptor could not be read.' };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function discover(workspaceDir?: string): Endpoint | undefined {
  let targetDir = workspaceDir;
  if (targetDir === undefined) {
    try {
      targetDir = loadConfig().directory;
    } catch {
      return undefined;
    }
  }
  const result = inspectDescriptor(join(targetDir, 'daemon.json'));
  return result.state === 'valid' ? result.endpoint : undefined;
}

function removeOwnedDescriptor(descriptorPath: string, token: string): void {
  const current = inspectDescriptor(descriptorPath);
  if (current.state !== 'valid' || current.endpoint.token !== token) return;
  try {
    rmSync(descriptorPath, { force: true });
  } catch {
    /* Ignore already-removed descriptor. */
  }
}

export function connect(endpoint: Endpoint): Dispatch {
  return async (name, args) => {
    const response = await fetch(endpoint.origin + '/rpc', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + endpoint.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, args }),
      redirect: 'error',
      signal: AbortSignal.timeout(name === 'status' ? STATUS_TIMEOUT_MS : RPC_TIMEOUT_MS),
    });
    if (response.status === 403) throw new WorkspaceAuthError();
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`Invalid workspace response (HTTP ${response.status}).`);
    }
    if (!isRecord(parsed)) {
      throw new Error(`Unexpected workspace response shape (HTTP ${response.status}).`);
    }
    return parsed;
  };
}

function isLockBusyError(err: unknown): boolean {
  const errcode = sqliteErrCode(err);
  if (errcode === 5 || errcode === 6) return true;
  return (
    errorCode(err) === 'ERR_SQLITE_ERROR' && err instanceof Error && /locked|busy/i.test(err.message)
  );
}

async function isWorkspaceLocked(lockPath: string): Promise<boolean> {
  if (!existsSync(lockPath)) return false;
  try {
    const stat = lstatSync(lockPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
  } catch {
    return false;
  }
  const { DatabaseSync } = await import('node:sqlite');
  let probeDb: import('node:sqlite').DatabaseSync | undefined;
  try {
    probeDb = new DatabaseSync(lockPath);
    probeDb.exec('BEGIN EXCLUSIVE');
    probeDb.exec('ROLLBACK');
    return false;
  } catch (err) {
    return isLockBusyError(err);
  } finally {
    try {
      probeDb?.close();
    } catch {
      /* Ignore close failure on transient probe. */
    }
  }
}

export async function probeWorkspace(
  config: WorkspaceConfig = loadConfig(),
  clientVersion: string = packageVersion(),
): Promise<ProbeResult> {
  const inspected = inspectDescriptor(config.descriptor);
  if (inspected.state !== 'valid') return inspected;
  const endpoint = inspected.endpoint;
  try {
    const status = await connect(endpoint)('status', {});
    if (status.status !== 'ok' || status.origin !== endpoint.origin) {
      return { state: 'unauthorized', endpoint };
    }
    if (status.pid !== undefined && !isPositiveSafeInt(status.pid)) {
      return { state: 'unauthorized', endpoint };
    }
    if (
      status.version !== undefined &&
      (typeof status.version !== 'string' || !DESCRIPTOR_VERSION_RE.test(status.version))
    ) {
      return { state: 'unauthorized', endpoint };
    }
    const daemonVersion = typeof status.version === 'string' ? status.version : endpoint.version;
    return {
      state: 'ok',
      endpoint,
      status: status as DaemonStatus,
      compatible: daemonVersion === clientVersion,
      daemonVersion,
    };
  } catch (err) {
    if (err instanceof WorkspaceAuthError) return { state: 'unauthorized', endpoint };
    if (isConnectionRefused(err)) return { state: 'unreachable', endpoint };
    if (isTimeoutError(err) || errorCode(err) === 'ECONNRESET') {
      return (await isWorkspaceLocked(config.lockFile))
        ? { state: 'busy', endpoint }
        : { state: 'unreachable', endpoint };
    }
    return { state: 'unreachable', endpoint };
  }
}

export async function active(env?: NodeJS.ProcessEnv): Promise<Endpoint | undefined> {
  const result = await probeWorkspace(loadConfig(env));
  return result.state === 'ok' ? result.endpoint : undefined;
}

function daemonSpawnArgs(entryArgs?: string[]): string[] {
  if (entryArgs) return entryArgs;
  if (!import.meta.url.endsWith('.ts')) {
    return [fileURLToPath(new URL('index.js', import.meta.url)), 'daemon'];
  }
  const loaderArgs: string[] = [];
  for (let i = 0; i < process.execArgv.length; i++) {
    const arg = process.execArgv[i];
    if (arg === '--require' || arg === '--import' || arg === '--loader') {
      const next = process.execArgv[i + 1];
      if (next !== undefined) {
        loaderArgs.push(arg, next);
        i++;
      }
    } else if (
      arg.startsWith('--require=') ||
      arg.startsWith('--import=') ||
      arg.startsWith('--loader=')
    ) {
      loaderArgs.push(arg);
    }
  }
  return [...loaderArgs, fileURLToPath(new URL('index.ts', import.meta.url)), 'daemon'];
}

export async function ensureDaemon(options: LaunchOptions = {}): Promise<ActiveDaemon> {
  validateNodeVersion();
  const config = loadConfig(options.env);
  ensureWorkspaceDirectory(config.directory);
  const clientVersion = packageVersion();
  const checkVersion = options.checkVersion ?? true;
  const timeoutMs = options.timeoutMs ?? LAUNCH_TIMEOUT_MS;
  const pollMs = options.pollMs ?? LAUNCH_POLL_MS;

  const initial = await probeWorkspace(config, clientVersion);
  if (initial.state === 'ok') {
    if (checkVersion && !initial.compatible) {
      throw new VersionMismatchError(initial.daemonVersion, clientVersion);
    }
    return { endpoint: initial.endpoint, status: initial.status };
  }
  if (initial.state === 'busy') {
    throw new WorkspaceBusyError(initial.endpoint.origin);
  }

  let spawnError: Error | undefined;
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null; at: number } | undefined;
  const child = spawn(process.execPath, daemonSpawnArgs(options.entryArgs), {
    ...(options.env ? { env: options.env } : {}),
    windowsHide: true,
    detached: true,
    stdio: 'ignore',
  });
  child.once('error', (err) => {
    spawnError = err;
  });
  child.once('exit', (code, signal) => {
    exitInfo = { code, signal, at: Date.now() };
  });
  child.unref();

  const deadline = Date.now() + timeoutMs;
  let lastProbe: ProbeResult = initial;
  while (Date.now() < deadline) {
    await delay(pollMs);
    lastProbe = await probeWorkspace(config, clientVersion);
    if (lastProbe.state === 'ok') {
      if (checkVersion && !lastProbe.compatible) {
        throw new VersionMismatchError(lastProbe.daemonVersion, clientVersion);
      }
      return { endpoint: lastProbe.endpoint, status: lastProbe.status };
    }
    if (spawnError) {
      throw new Error(`Failed to start the Desmos daemon: ${spawnError.message}`);
    }
    if (exitInfo && Date.now() - exitInfo.at >= EXIT_GRACE_MS) {
      if (!(await isWorkspaceLocked(config.lockFile))) {
        const detail = exitInfo.signal
          ? `signal ${exitInfo.signal}`
          : `exit code ${exitInfo.code ?? 'unknown'}`;
        const hint =
          config.explicitPort && config.port > 0
            ? ` Check whether port ${config.port} (DESMOS_PORT) is available, or run "desmos-mcp daemon" for startup diagnostics.`
            : ' Run "desmos-mcp daemon" for startup diagnostics.';
        throw new Error(`Desmos daemon exited before becoming ready (${detail}).${hint}`);
      }
    }
  }

  if (lastProbe.state === 'busy') throw new WorkspaceBusyError(lastProbe.endpoint.origin);
  throw new Error(
    'Timed out waiting for the Desmos daemon to start. Run "desmos-mcp daemon" for startup diagnostics.',
  );
}

export async function launch(options: LaunchOptions = {}): Promise<Endpoint> {
  return (await ensureDaemon(options)).endpoint;
}

export async function daemon(env: NodeJS.ProcessEnv = process.env): Promise<DaemonHandle> {
  validateNodeVersion();
  const config = loadConfig(env);
  ensureWorkspaceDirectory(config.directory);
  ensureSafeRegularFile(config.lockFile, 0o600);

  const { DatabaseSync } = await import('node:sqlite');
  // OS-backed exclusive lock, automatically released even on an unclean exit.
  const lock = new DatabaseSync(config.lockFile);
  try {
    lock.exec(`PRAGMA busy_timeout = ${LOCK_BUSY_TIMEOUT_MS}`);
    lock.exec('BEGIN EXCLUSIVE');
  } catch (err) {
    try {
      lock.close();
    } catch {
      /* Ignore close failure. */
    }
    if (isLockBusyError(err)) throw new Error('Workspace already has an owner');
    throw err;
  }

  let instance: { origin: string; close: () => Promise<void> } | undefined;
  let closing = false;
  let pendingStop: Promise<void> | undefined;
  const token = randomBytes(32).toString('hex');
  const version = packageVersion();

  const onSignal = () => {
    void stop();
  };

  function stop(): Promise<void> {
    if (pendingStop) return pendingStop;
    closing = true;
    pendingStop = (async () => {
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
      removeOwnedDescriptor(config.descriptor, token);
      try {
        await instance?.close();
      } finally {
        try {
          lock.close();
        } catch {
          /* Already closed. */
        }
      }
    })();
    return pendingStop;
  }

  try {
    const { startDaemon } = await import('./daemon.js');
    const options = {
      directory: config.directory,
      token,
      port: config.port,
      headless: config.headless,
      onStop: () => void stop(),
    };
    instance = await startDaemon(options).catch((err) => {
      if (errorCode(err) !== 'EADDRINUSE' || config.explicitPort) throw err;
      return startDaemon({ ...options, port: 0 });
    });

    if (closing) {
      await stop();
      return { origin: instance.origin, pid: process.pid, version, stop };
    }

    await atomicWritePrivateFile(
      config.descriptor,
      JSON.stringify({ origin: instance.origin, token, pid: process.pid, version }),
    );

    if (closing) {
      await stop();
      return { origin: instance.origin, pid: process.pid, version, stop };
    }

    process.once('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);
    console.error('Desmos MCP workspace at ' + instance.origin);
    return { origin: instance.origin, pid: process.pid, version, stop };
  } catch (err) {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    removeOwnedDescriptor(config.descriptor, token);
    if (instance && !closing) {
      try {
        await instance.close();
      } catch {
        /* Preserve original startup error. */
      }
    }
    try {
      lock.close();
    } catch {
      /* Already closed. */
    }
    throw err;
  }
}
