import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import {
  VersionMismatchError,
  WorkspaceBusyError,
  connect,
  daemon,
  discover,
  ensureDaemon,
  ensureWorkspaceDirectory,
  inspectDescriptor,
  isConnectionRefused,
  launch,
  loadConfig,
  packageVersion,
  probeWorkspace,
  validateNodeVersion,
} from '../src/workspace.js';

const CLI_PATH = resolve('src/index.ts');
const TSX_PREFLIGHT = fileURLToPath(new URL('../node_modules/tsx/dist/preflight.cjs', import.meta.url));
const TSX_LOADER = new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url).href;
const TSX_NODE_ARGS = ['--require', TSX_PREFLIGHT, '--import', TSX_LOADER];
const EXPECTED_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  .version as string;

function makeTempDir(prefix = 'desmos-ws-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeEnv(dir: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {
    ...getDefaultEnvironment(),
    DESMOS_WORKSPACE: dir,
    DESMOS_PORT: '0',
    ...extra,
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete base[key];
  }
  return base;
}

function randomToken(): string {
  return randomBytes(32).toString('hex');
}

function trySymlink(target: string, path: string, type: 'file' | 'dir' | 'junction'): boolean {
  try {
    symlinkSync(target, path, type);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES') return false;
    throw err;
  }
}

function tryDirLink(target: string, path: string): boolean {
  return (
    trySymlink(target, path, 'dir') ||
    (process.platform === 'win32' && trySymlink(target, path, 'junction'))
  );
}

function writeDescriptor(dir: string, value: unknown): string {
  const path = join(dir, 'daemon.json');
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
  return path;
}

async function runCli(
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 15000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, [...TSX_NODE_ARGS, CLI_PATH, ...args], {
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timed out for args: ${args.join(' ')}\nstderr: ${stderr}`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      done({ code, signal, stdout, stderr });
    });
  });
}

async function listenServer(server: Server): Promise<string> {
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  const addr = server.address();
  assert(addr && typeof addr !== 'string');
  return `http://127.0.0.1:${addr.port}`;
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
}

async function unusedPort(): Promise<number> {
  const server = createServer();
  const origin = await listenServer(server);
  const port = Number(new URL(origin).port);
  await closeServer(server);
  return port;
}

describe('CLI flags and validation', () => {
  it('reads version from package.json via import.meta.url', () => {
    assert.equal(packageVersion(), EXPECTED_VERSION);
  });

  it('--version, -v, --help, -h, and command --help are side-effect-free', async (t) => {
    const parent = makeTempDir();
    t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 5 }));
    const missingWorkspace = join(parent, 'should-not-exist');
    const env = makeEnv(missingWorkspace, {
      DESMOS_PORT: 'not-a-port',
      DESMOS_HEADLESS: 'maybe',
    });

    for (const flag of ['--version', '-v']) {
      const res = await runCli([flag], env);
      assert.equal(res.code, 0);
      assert.equal(res.stdout.trim(), EXPECTED_VERSION);
      assert.equal(res.stderr, '');
      assert.equal(existsSync(missingWorkspace), false);
    }

    for (const args of [['--help'], ['-h'], ['start', '--help'], ['mcp', '-h']]) {
      const res = await runCli(args, env);
      assert.equal(res.code, 0);
      assert.match(res.stdout, new RegExp(`desmos-mcp v${EXPECTED_VERSION.replaceAll('.', '\\.')}`));
      assert.match(res.stdout, /Requires Node\.js >=24\.0\.0/);
      assert.match(res.stdout, /DESMOS_WORKSPACE/);
      assert.equal(res.stderr, '');
      assert.equal(existsSync(missingWorkspace), false);
    }
  });

  it('rejects unknown commands and unexpected extra arguments cleanly', async (t) => {
    const dir = makeTempDir();
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
    const env = makeEnv(dir);

    for (const args of [['bogus'], ['--unknown'], ['status', 'extra'], ['mcp', '--bogus']]) {
      const res = await runCli(args, env);
      assert.equal(res.code, 1);
      assert.equal(res.stdout, '');
      assert.match(res.stderr, /Usage: desmos-mcp/);
    }
  });

  it('validates Node.js >=24.0.0', () => {
    assert.doesNotThrow(() => validateNodeVersion('24.0.0'));
    assert.doesNotThrow(() => validateNodeVersion('24.18.0'));
    assert.doesNotThrow(() => validateNodeVersion('26.1.0'));
    assert.doesNotThrow(() => validateNodeVersion('24.0.0-nightly.1'));

    for (const bad of ['22.14.0', '20.0.0', '18.20.0', 'invalid', '']) {
      assert.throws(() => validateNodeVersion(bad), /Node\.js >=24\.0\.0/);
    }
  });

  it('validates DESMOS_* environment variables without leaking secrets', () => {
    const dir = makeTempDir();
    try {
      const def = loadConfig({ DESMOS_WORKSPACE: dir });
      assert.equal(def.directory, resolve(dir));
      assert.equal(def.port, 4317);
      assert.equal(def.explicitPort, false);
      assert.equal(def.headless, false);

      const zero = loadConfig({ DESMOS_WORKSPACE: dir, DESMOS_PORT: '0', DESMOS_HEADLESS: '1' });
      assert.equal(zero.port, 0);
      assert.equal(zero.explicitPort, true);
      assert.equal(zero.headless, true);

      const max = loadConfig({ DESMOS_WORKSPACE: dir, DESMOS_PORT: '65535', DESMOS_HEADLESS: '0' });
      assert.equal(max.port, 65535);
      assert.equal(max.headless, false);

      assert.throws(() => loadConfig({ DESMOS_WORKSPACE: '   ' }), /DESMOS_WORKSPACE/);
      assert.throws(() => loadConfig({ DESMOS_WORKSPACE: 'bad\0path' }), /null bytes/);

      for (const badPort of ['abc', '-1', '65536', '4317.5', ' 4317', '04317', '0x10']) {
        assert.throws(() => loadConfig({ DESMOS_WORKSPACE: dir, DESMOS_PORT: badPort }), /DESMOS_PORT/);
      }

      for (const badHeadless of ['true', 'yes', '2', ' 1']) {
        assert.throws(
          () => loadConfig({ DESMOS_WORKSPACE: dir, DESMOS_HEADLESS: badHeadless }),
          /DESMOS_HEADLESS/,
        );
      }

      const secret = 'super-secret-value\nline2';
      assert.throws(
        () => loadConfig({ DESMOS_WORKSPACE: dir, DESMOS_API_KEY: secret }),
        (err: unknown) => {
          assert(err instanceof Error);
          assert.match(err.message, /DESMOS_API_KEY/);
          assert.equal(err.message.includes('super-secret-value'), false);
          return true;
        },
      );
      assert.throws(
        () => loadConfig({ DESMOS_WORKSPACE: dir, DESMOS_API_KEY: '   ' }),
        /DESMOS_API_KEY/,
      );
      assert.throws(
        () => loadConfig({ DESMOS_WORKSPACE: dir, DESMOS_BROWSER: 'chrome\0' }),
        /DESMOS_BROWSER/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('exits fast with clear error on invalid config via CLI', async (t) => {
    const dir = makeTempDir();
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

    const badPort = await runCli(['start'], makeEnv(dir, { DESMOS_PORT: '99999' }));
    assert.equal(badPort.code, 1);
    assert.match(badPort.stderr, /DESMOS_PORT/);

    const badHeadless = await runCli(['start'], makeEnv(dir, { DESMOS_HEADLESS: 'true' }));
    assert.equal(badHeadless.code, 1);
    assert.match(badHeadless.stderr, /DESMOS_HEADLESS/);
  });

  it('creates workspace directory securely and rejects non-directory paths', (t) => {
    const parent = makeTempDir();
    t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 5 }));

    const created = join(parent, 'nested-workspace');
    ensureWorkspaceDirectory(created);
    assert.equal(statSync(created).isDirectory(), true);
    if (process.platform !== 'win32') {
      assert.equal(statSync(created).mode & 0o077, 0);
    }

    const filePath = join(parent, 'not-a-dir');
    writeFileSync(filePath, 'hello', 'utf8');
    assert.throws(() => ensureWorkspaceDirectory(filePath), /not a directory/);

    const dangling = join(parent, 'dangling-link');
    const missingTarget = join(parent, 'missing-target');
    if (tryDirLink(missingTarget, dangling)) {
      assert.throws(() => ensureWorkspaceDirectory(dangling), /not a directory/);
      assert.equal(existsSync(missingTarget), false);
    }
  });

  it('rejects non-regular and symlinked owner lock paths without creating link targets', async (t) => {
    const outsideDir = makeTempDir();
    const lockAsDir = makeTempDir();
    const lockAsDirLink = makeTempDir();
    const lockAsDanglingDirLink = makeTempDir();
    const lockAsLink = makeTempDir();
    const lockAsDangling = makeTempDir();
    t.after(() => {
      for (const dir of [
        outsideDir,
        lockAsDir,
        lockAsDirLink,
        lockAsDanglingDirLink,
        lockAsLink,
        lockAsDangling,
      ]) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
      }
    });

    mkdirSync(join(lockAsDir, 'owner.sqlite'));
    await assert.rejects(() => daemon(makeEnv(lockAsDir)), /non-regular file/);
    assert.equal(existsSync(join(lockAsDir, 'daemon.json')), false);

    const targetDir = join(outsideDir, 'lock-dir');
    mkdirSync(targetDir);
    if (tryDirLink(targetDir, join(lockAsDirLink, 'owner.sqlite'))) {
      await assert.rejects(() => daemon(makeEnv(lockAsDirLink)), /symbolic link/);
      assert.deepEqual(readdirSync(targetDir), []);
      assert.equal(existsSync(join(lockAsDirLink, 'daemon.json')), false);
    } else {
      t.diagnostic('Directory symlink/junction creation not permitted in this environment');
    }

    const missingLockDir = join(outsideDir, 'missing-lock-dir');
    if (tryDirLink(missingLockDir, join(lockAsDanglingDirLink, 'owner.sqlite'))) {
      await assert.rejects(() => daemon(makeEnv(lockAsDanglingDirLink)), /symbolic link/);
      assert.equal(existsSync(missingLockDir), false);
      assert.equal(existsSync(join(lockAsDanglingDirLink, 'daemon.json')), false);
    }

    const realLockPath = join(outsideDir, 'real-owner.sqlite');
    const realLockDb = new DatabaseSync(realLockPath);
    realLockDb.close();
    if (trySymlink(realLockPath, join(lockAsLink, 'owner.sqlite'), 'file')) {
      await assert.rejects(() => daemon(makeEnv(lockAsLink)), /symbolic link/);
      assert.equal(existsSync(join(lockAsLink, 'daemon.json')), false);
    } else {
      t.diagnostic('File symlink creation not permitted in this environment');
    }

    const missingLockPath = join(outsideDir, 'missing-owner.sqlite');
    const danglingLockPath = join(lockAsDangling, 'owner.sqlite');
    if (trySymlink(missingLockPath, danglingLockPath, 'file')) {
      await assert.rejects(() => daemon(makeEnv(lockAsDangling)), /symbolic link/);
      assert.equal(existsSync(missingLockPath), false);
      assert.equal(lstatSync(danglingLockPath).isSymbolicLink(), true);
      assert.equal(existsSync(join(lockAsDangling, 'daemon.json')), false);
    }
  });
});

describe('Descriptor validation and stale/skew probing', () => {
  it('classifies missing, damaged, legacy, and versioned descriptors safely', (t) => {
    const dir = makeTempDir();
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
    const descriptorPath = join(dir, 'daemon.json');

    assert.deepEqual(inspectDescriptor(descriptorPath), { state: 'missing' });
    assert.equal(discover(dir), undefined);

    const token = randomToken();
    const damagedCases: unknown[] = [
      '{not-json',
      '[]',
      'null',
      '42',
      { origin: 'http://127.0.0.1:0', token },
      { origin: 'http://127.0.0.1:99999', token },
      { origin: 'http://127.0.0.1:04317', token },
      { origin: 'http://localhost:4317', token },
      { origin: 'https://127.0.0.1:4317', token },
      { origin: 'http://127.0.0.1:4317/extra', token },
      { origin: 'http://127.0.0.1:4317', token: 'short' },
      { origin: 'http://127.0.0.1:4317', token: token.toUpperCase() },
      { origin: 'http://127.0.0.1:4317', token, pid: 0 },
      { origin: 'http://127.0.0.1:4317', token, pid: -5 },
      { origin: 'http://127.0.0.1:4317', token, pid: 1.5 },
      { origin: 'http://127.0.0.1:4317', token, version: 'bad version!' },
      'x'.repeat(5000),
    ];

    for (const bad of damagedCases) {
      writeDescriptor(dir, bad);
      assert.equal(inspectDescriptor(descriptorPath).state, 'damaged');
      assert.equal(discover(dir), undefined);
    }

    rmSync(descriptorPath, { force: true });
    mkdirSync(descriptorPath);
    assert.equal(inspectDescriptor(descriptorPath).state, 'damaged');
    rmSync(descriptorPath, { recursive: true, force: true });

    const realFile = join(dir, 'real.json');
    writeFileSync(realFile, JSON.stringify({ origin: 'http://127.0.0.1:4317', token }), 'utf8');
    let linked = false;
    try {
      symlinkSync(realFile, descriptorPath);
      linked = true;
    } catch {
      /* Symlink creation may require privileges on Windows. */
    }
    if (linked) {
      assert.equal(inspectDescriptor(descriptorPath).state, 'damaged');
      assert.equal(discover(dir), undefined);
      rmSync(descriptorPath, { force: true });
    }

    // Legacy v0.1.0 descriptor without pid or version remains parseable for skew detection.
    writeDescriptor(dir, { origin: 'http://127.0.0.1:4317', token });
    assert.deepEqual(inspectDescriptor(descriptorPath), {
      state: 'valid',
      endpoint: { origin: 'http://127.0.0.1:4317', token },
    });

    // Current descriptor with pid and version.
    writeDescriptor(dir, {
      origin: 'http://127.0.0.1:4317',
      token,
      pid: 1234,
      version: EXPECTED_VERSION,
    });
    assert.deepEqual(discover(dir), {
      origin: 'http://127.0.0.1:4317',
      token,
      pid: 1234,
      version: EXPECTED_VERSION,
    });
  });

  it('distinguishes compatible, skewed, unauthorized, unreachable, and busy daemons', async (t) => {
    const dir = makeTempDir();
    const config = loadConfig({ DESMOS_WORKSPACE: dir });
    const token = randomToken();
    const servers: Server[] = [];
    t.after(async () => {
      await Promise.all(servers.map((s) => closeServer(s)));
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });

    // Closed port -> unreachable immediately.
    const deadPort = await unusedPort();
    writeDescriptor(dir, {
      origin: `http://127.0.0.1:${deadPort}`,
      token,
      version: EXPECTED_VERSION,
    });
    const deadProbe = await probeWorkspace(config, EXPECTED_VERSION);
    assert.equal(deadProbe.state, 'unreachable');

    // Mock server supporting auth, version override, impostor origin, and stop.
    let mode: 'ok' | 'impostor' | '403' | 'hang' = 'ok';
    let replyVersion: string | undefined = EXPECTED_VERSION;
    let stopCalls = 0;
    let origin = '';
    const mockServer = createServer((req, res) => {
      if (mode === 'hang') return;
      if (mode === '403' || req.headers.authorization !== 'Bearer ' + token) {
        res.writeHead(403, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body) as { name: string };
        if (parsed.name === 'stop') {
          stopCalls++;
          res
            .writeHead(200, { 'content-type': 'application/json' })
            .end(JSON.stringify({ status: 'ok' }));
          return;
        }
        const payload: Record<string, unknown> = {
          status: 'ok',
          origin: mode === 'impostor' ? 'http://127.0.0.1:1' : origin,
          pid: process.pid,
          headless: false,
          demo: false,
        };
        if (replyVersion !== undefined) payload.version = replyVersion;
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
      });
    });
    servers.push(mockServer);
    origin = await listenServer(mockServer);

    // Compatible daemon.
    writeDescriptor(dir, { origin, token, pid: process.pid, version: EXPECTED_VERSION });
    const okProbe = await probeWorkspace(config, EXPECTED_VERSION);
    assert.equal(okProbe.state, 'ok');
    assert.equal(okProbe.compatible, true);
    assert.equal(okProbe.daemonVersion, EXPECTED_VERSION);

    // Missing version (older daemon) -> incompatible.
    replyVersion = undefined;
    writeDescriptor(dir, { origin, token });
    const legacyProbe = await probeWorkspace(config, EXPECTED_VERSION);
    assert.equal(legacyProbe.state, 'ok');
    assert.equal(legacyProbe.compatible, false);
    assert.equal(legacyProbe.daemonVersion, undefined);

    // Status version overrides descriptor version.
    replyVersion = '0.0.1';
    writeDescriptor(dir, { origin, token, version: EXPECTED_VERSION });
    const skewProbe = await probeWorkspace(config, EXPECTED_VERSION);
    assert.equal(skewProbe.state, 'ok');
    assert.equal(skewProbe.compatible, false);
    assert.equal(skewProbe.daemonVersion, '0.0.1');

    // CLI status warns on skew; start and ensureDaemon reject without killing; stop still works!
    const env = makeEnv(dir);
    const statusRes = await runCli(['status'], env);
    assert.equal(statusRes.code, 0);
    assert.match(statusRes.stderr, /incompatible/i);
    const statusJson = JSON.parse(statusRes.stdout) as Record<string, unknown>;
    assert.equal(statusJson.compatible, false);
    assert.equal(statusJson.version, '0.0.1');

    await assert.rejects(() => ensureDaemon({ env }), VersionMismatchError);
    const startRes = await runCli(['start'], env);
    assert.equal(startRes.code, 1);
    assert.match(startRes.stderr, /desmos-mcp stop/);
    assert.equal(stopCalls, 0);

    const stopRes = await runCli(['stop'], env);
    assert.equal(stopRes.code, 0);
    assert.equal(stopCalls, 1);

    // 403 and impostor responses -> unauthorized.
    mode = '403';
    assert.equal((await probeWorkspace(config, EXPECTED_VERSION)).state, 'unauthorized');
    mode = 'impostor';
    assert.equal((await probeWorkspace(config, EXPECTED_VERSION)).state, 'unauthorized');

    // Hanging server without lock -> unreachable (stale, does NOT hang for 55s).
    mode = 'hang';
    const startedAt = Date.now();
    const staleHang = await probeWorkspace(config, EXPECTED_VERSION);
    assert.equal(staleHang.state, 'unreachable');
    assert(Date.now() - startedAt < 5000, 'hanging stale descriptor probe took too long');

    // Hanging server WITH owner.sqlite locked -> busy.
    const lockDb = new DatabaseSync(config.lockFile);
    try {
      lockDb.exec('BEGIN EXCLUSIVE');
      const busyProbe = await probeWorkspace(config, EXPECTED_VERSION);
      assert.equal(busyProbe.state, 'busy');
      await assert.rejects(() => ensureDaemon({ env }), WorkspaceBusyError);
    } finally {
      lockDb.exec('ROLLBACK');
      lockDb.close();
    }
  });

  it('detects nested ECONNREFUSED errors inside fetch causes', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    assert.equal(isConnectionRefused(new TypeError('fetch failed', { cause: refused })), true);
    assert.equal(
      isConnectionRefused(new TypeError('fetch failed', { cause: new AggregateError([refused]) })),
      true,
    );
    assert.equal(isConnectionRefused(new Error('socket reset')), false);
  });
});

describe('Daemon lifecycle, races, and stdio recovery', () => {
  it('handles concurrent launches with a single daemon owner and clean shutdown', async (t) => {
    const dir = makeTempDir();
    const env = makeEnv(dir);
    t.after(async () => {
      await runCli(['stop'], env).catch(() => undefined);
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });

    const emptyStatus = await runCli(['status'], env);
    assert.equal(emptyStatus.code, 0);
    assert.equal(emptyStatus.stdout.trim(), 'Workspace stopped');

    const emptyStop = await runCli(['stop'], env);
    assert.equal(emptyStop.code, 0);
    assert.equal(emptyStop.stdout.trim(), 'Workspace stopped');

    // Launch two clients simultaneously on a cold workspace.
    const [first, second] = await Promise.all([launch({ env }), launch({ env })]);
    assert.equal(first.origin, second.origin);
    assert.equal(first.token, second.token);
    assert.equal(first.version, EXPECTED_VERSION);

    const files = readdirSync(dir);
    assert.equal(
      files.some((f) => f.endsWith('.tmp')),
      false,
    );
    if (process.platform !== 'win32') {
      assert.equal(statSync(join(dir, 'daemon.json')).mode & 0o077, 0);
      assert.equal(statSync(join(dir, 'owner.sqlite')).mode & 0o077, 0);
    }

    // Second in-process daemon in the same workspace is rejected.
    await assert.rejects(() => daemon(env), /already has an owner/);

    const statusRes = await runCli(['status'], env);
    assert.equal(statusRes.code, 0);
    const statusJson = JSON.parse(statusRes.stdout) as Record<string, unknown>;
    assert.equal(statusJson.status, 'ok');
    assert.equal(statusJson.origin, first.origin);

    const stopRes = await runCli(['stop'], env);
    assert.equal(stopRes.code, 0);
    const deadline = Date.now() + 5000;
    while (existsSync(join(dir, 'daemon.json')) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(existsSync(join(dir, 'daemon.json')), false);
  });

  it('recovers from damaged and stale descriptors including over MCP stdio', async (t) => {
    const dir = makeTempDir();
    const env = makeEnv(dir);
    let client: Client | undefined;
    t.after(async () => {
      await client?.close().catch(() => undefined);
      await runCli(['stop'], env).catch(() => undefined);
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });

    // Damaged descriptor recovers on start.
    writeDescriptor(dir, '{corrupted json');
    const started = await runCli(['start'], env);
    assert.equal(started.code, 0, started.stderr);
    const firstOrigin = started.stdout.trim();
    assert.match(firstOrigin, /^http:\/\/127\.0\.0\.1:\d+$/);

    // Stop cleanly, then plant a stale descriptor pointing to a closed port.
    await runCli(['stop'], env);
    const deadPort = await unusedPort();
    writeDescriptor(dir, {
      origin: `http://127.0.0.1:${deadPort}`,
      token: randomToken(),
      version: EXPECTED_VERSION,
    });
    const staleStatus = await runCli(['status'], env);
    assert.equal(staleStatus.code, 0);
    assert.equal(staleStatus.stdout.trim(), 'Workspace stopped');

    // Connect MCP client over stdio; it starts cleanly despite the stale descriptor.
    client = new Client(
      { name: 'workspace-test', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [...TSX_NODE_ARGS, CLI_PATH, 'mcp'],
        env: env as Record<string, string>,
      }),
    );

    // First tool call succeeds.
    const list1 = await client.callTool({ name: 'list_graphs', arguments: {} });
    assert.equal(Boolean(list1.isError), false);
    assert.equal((list1.structuredContent as Record<string, unknown>).status, 'ok');

    // Stop the daemon behind the live stdio client and plant another stale descriptor.
    await runCli(['stop'], env);
    const deadPort2 = await unusedPort();
    writeDescriptor(dir, {
      origin: `http://127.0.0.1:${deadPort2}`,
      token: randomToken(),
      version: EXPECTED_VERSION,
    });

    // Subsequent stdio tool call MUST recover and relaunch instead of hanging or failing forever!
    const list2 = await client.callTool({ name: 'list_graphs', arguments: {} });
    assert.equal(Boolean(list2.isError), false);
    assert.equal((list2.structuredContent as Record<string, unknown>).status, 'ok');

    // Version skew during live stdio session returns VERSION_MISMATCH without killing or hanging.
    const mockOriginServer = createServer((req, res) => {
      if (req.url === '/rpc') {
        const bodyChunks: Buffer[] = [];
        req.on('data', (c: Buffer) => bodyChunks.push(c));
        req.on('end', () => {
          res
            .writeHead(200, { 'content-type': 'application/json' })
            .end(
              JSON.stringify({ status: 'ok', origin: skewOrigin, pid: process.pid, version: '0.0.1' }),
            );
        });
        return;
      }
      res.writeHead(404).end();
    });
    const skewOrigin = await listenServer(mockOriginServer);
    try {
      await runCli(['stop'], env);
      writeDescriptor(dir, { origin: skewOrigin, token: randomToken(), version: '0.0.1' });
      const skewCall = await client.callTool({ name: 'list_graphs', arguments: {} });
      assert.equal(Boolean(skewCall.isError), true);
      const skewContent = skewCall.structuredContent as Record<string, unknown>;
      assert.equal(skewContent.code, 'VERSION_MISMATCH');
      assert.match(String(skewContent.message), /desmos-mcp stop/);
    } finally {
      await closeServer(mockOriginServer);
    }
  });

  it('fails fast when explicit DESMOS_PORT is already occupied', async (t) => {
    const dir = makeTempDir();
    const blocker = createServer();
    const origin = await listenServer(blocker);
    const port = new URL(origin).port;
    t.after(async () => {
      await closeServer(blocker);
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });

    const startTime = Date.now();
    await assert.rejects(
      () => launch({ env: makeEnv(dir, { DESMOS_PORT: port }), timeoutMs: 8000 }),
      /DESMOS_PORT/,
    );
    assert(Date.now() - startTime < 5000, 'launch should fail fast on occupied explicit port');
  });

  it('preserves a replaced descriptor token during daemon shutdown', async (t) => {
    const dir = makeTempDir();
    const env = makeEnv(dir);
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

    const handle = await daemon(env);
    const replacement = {
      origin: 'http://127.0.0.1:4399',
      token: randomToken(),
      version: EXPECTED_VERSION,
    };
    const descriptorPath = join(dir, 'daemon.json');
    chmodSync(descriptorPath, 0o600);
    writeDescriptor(dir, replacement);

    await handle.stop();
    assert.deepEqual(discover(dir), replacement);
    // Double stop is idempotent.
    await handle.stop();
    // Smoke check connect error handling on closed handle.
    await assert.rejects(() => connect({ origin: handle.origin, token: randomToken() })('status', {}));
  });
});
