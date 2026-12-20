import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';

const run = promisify(execFile);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_KEY = 'dcb31709b452b1cf9dc26972add0fda6';
const ORIGIN_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}$/;
const SECRET_ENV_RE = /(?:^|_)(?:TOKEN|PAT|API_KEY|AUTH_TOKEN|SECRET)$/i;
const PAT = 'gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|npm_[A-Za-z0-9]{20,}';
const LEAK_RE = new RegExp(
  `${DEMO_KEY}|\\b(?:${PAT}|[0-9a-f]{64})\\b|authorization\\s*:\\s*bearer\\s+\\S+`,
  'i',
);
const LEAK_G = new RegExp(LEAK_RE.source, 'gi');
const KEYS =
  'name version private description type main bin files engines dependencies repository license';
const MANIFEST_KEYS = new Set(KEYS.split(' '));
const TOOLS = [
  'create_graph',
  'list_graphs',
  'get_graph',
  'delete_graph',
  'batch_mutate',
  'evaluate_expression',
  'get_screenshot',
  'save_graph',
  'export_graph',
];
const DOCS = [
  ['desmos://documentation/agent-guide', ['batch_mutate', 'delete_graph']],
  ['desmos://documentation/tool-reference', ['delete_graph', 'expectedRevision']],
];
const redact = (s, secrets) => {
  for (const v of secrets) s = s.replaceAll(v, '[REDACTED]');
  return s.replace(LEAK_G, '[REDACTED]');
};
const assertClean = (s, label, secrets) => {
  for (const v of secrets) assert(!s.includes(v), `${label} leaked secret`);
  assert(!LEAK_RE.test(s), `${label} leaked key/token`);
};
function recordDaemon(file, secrets) {
  if (!fs.existsSync(file)) return undefined;
  const info = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (typeof info.token === 'string' && info.token) secrets.add(info.token);
  return info;
}
function parseStatus(stdout, secrets, version) {
  const s = JSON.parse(stdout.trim());
  assert(s.status === 'ok' && !('token' in s) && ORIGIN_RE.test(String(s.origin)), 'Bad status');
  assert(Number.isInteger(s.pid) && s.pid > 0 && s.headless === false, 'Bad status fields');
  assertClean(stdout, 'status stdout', secrets);
  assert.equal(s.version, version, 'Status version mismatch');
  return s;
}
function validateStage(rootPkg, stageDir, tarball) {
  assert(fs.statSync(stageDir, { throwIfNoEntry: false })?.isDirectory(), 'Missing stage dir');
  assert(fs.statSync(tarball, { throwIfNoEntry: false })?.isFile(), 'Missing release tarball');
  const pkg = JSON.parse(fs.readFileSync(path.join(stageDir, 'package.json'), 'utf8'));
  assert(
    pkg.name === rootPkg.name && pkg.version === rootPkg.version && pkg.type === 'module',
    'Bad manifest',
  );
  assert.deepEqual(
    Object.keys(pkg).filter((k) => !MANIFEST_KEYS.has(k)),
    [],
    'Unexpected manifest keys',
  );
  const rawBin = pkg.bin?.['desmos-mcp'];
  assert(rawBin && rawBin === rootPkg.bin?.['desmos-mcp'], 'Stage bin mismatch');
  assert(!rawBin.includes('\\') && !rawBin.startsWith('/'), 'Invalid bin path');
  const binRel = rawBin.replace(/^\.\//, '');
  assert(binRel && !binRel.split('/').some((p) => !p || p === '.' || p === '..'), 'Unsafe bin path');
  const binPath = path.join(stageDir, binRel);
  assert(fs.lstatSync(binPath).isFile(), 'Stage bin must be a regular file');
  assert(
    fs.readFileSync(binPath).subarray(0, 20).toString('utf8').startsWith('#!/usr/bin/env node\n'),
    'Bad shebang',
  );
}
async function main() {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  const [name, version] = [String(rootPkg.name), String(rootPkg.version)];
  const tarball = path.join(REPO, 'dist', 'release', `${name}-${version}.tgz`);
  validateStage(rootPkg, path.join(REPO, 'dist', 'release', 'package'), tarball);
  const npmCli = process.env.npm_execpath;
  assert(npmCli && fs.statSync(npmCli).isFile(), 'Run via npm run test:package');

  const tmp = fs.mkdtempSync(path.join(tmpdir(), 'desmos-pkg-test-'));
  const rel = path.relative(REPO, tmp);
  assert(rel.startsWith('..') || path.isAbsolute(rel), 'Temp dir must be outside repo');
  const [ws, cwd, cache, npmrc] = ['workspace', 'cwd', 'npm-cache', 'empty.npmrc'].map((d) =>
    path.join(tmp, d),
  );
  const descriptor = path.join(ws, 'daemon.json');
  for (const dir of [ws, cwd, cache]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(npmrc, '', { mode: 0o600 });

  const env = { ...getDefaultEnvironment(), DESMOS_WORKSPACE: ws, DESMOS_PORT: '0', NO_COLOR: '1' };
  Object.assign(env, { npm_config_cache: cache, npm_config_userconfig: npmrc, npm_config_yes: 'true' });
  Object.assign(env, {
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_loglevel: 'error',
  });
  Object.assign(env, { npm_config_update_notifier: 'false', npm_config_progress: 'false' });
  assert(!Object.keys(env).some((k) => SECRET_ENV_RE.test(k)), 'Sensitive env var leaked');
  const secrets = new Set();
  const base = [npmCli, 'exec', '--yes', '--ignore-scripts', '--package', tarball, '--', 'desmos-mcp'];
  const cli = async (args, timeout = 120_000) => {
    const o = { cwd, env, shell: false, windowsHide: true, timeout, maxBuffer: 2e6, encoding: 'utf8' };
    try {
      const r = await run(process.execPath, [...base, ...args], o);
      assertClean(r.stdout, `${args.join(' ')} stdout`, secrets);
      assertClean(r.stderr, `${args.join(' ')} stderr`, secrets);
      return r;
    } catch (e) {
      throw new Error(
        `CLI (${args.join(' ')}): ${redact(`${e.message}\n${String(e.stderr ?? '').slice(-400)}`, secrets)}`,
      );
    }
  };
  const open = [];
  const connect = async () => {
    const args = [...base, 'mcp'];
    const t = new StdioClientTransport({ command: process.execPath, args, cwd, env, stderr: 'pipe' });
    const [chunks, errors] = [[], []];
    t.stderr?.on('data', (c) => chunks.push(Buffer.from(c)));
    t.onerror = (e) => errors.push(e);
    const client = new Client({ name: 'desmos-pkg', version }, { versionNegotiation: { mode: 'auto' } });
    try {
      await client.connect(t, { timeout: 120_000 });
    } catch (e) {
      await t.close().catch(() => {});
      throw e;
    }
    const gw = { client, errors, stderr: () => Buffer.concat(chunks).toString('utf8') };
    open.push(gw);
    return gw;
  };
  const close = async (gw, label) => {
    open.splice(open.indexOf(gw), 1);
    await gw.client.close();
    assert(gw.errors.length === 0, `${label} transport error`);
    assertClean(gw.stderr(), `${label} stderr`, secrets);
  };
  const rpc = { timeout: 30_000 };
  const call = (gw, tool, args) => gw.client.callTool({ name: tool, arguments: args }, rpc);

  let started = false;
  let primaryError;
  try {
    const help = (await cli(['--help'])).stdout;
    assert(help.includes('desmos-mcp') && help.includes('Usage:'), 'Bad --help');
    assert.equal((await cli(['--version'])).stdout.trim(), version, 'Bad --version');
    assert.equal((await cli(['status'])).stdout.trim(), 'Workspace stopped');

    started = true;
    const gw1 = await connect();
    assert.equal(gw1.client.getServerVersion()?.version, version, 'Server version mismatch');
    const tools = new Map((await gw1.client.listTools(undefined, rpc)).tools.map((t) => [t.name, t]));
    for (const t of TOOLS) assert(tools.has(t), `Missing tool: ${t}`);
    assert.equal(tools.get('delete_graph').annotations?.destructiveHint, true, 'Not destructive');
    const uris = new Set((await gw1.client.listResources(undefined, rpc)).resources.map((r) => r.uri));
    for (const [uri, marks] of DOCS) {
      assert(uris.has(uri), `Missing doc: ${uri}`);
      const b = (await gw1.client.readResource({ uri }, rpc)).contents[0];
      assert(b && 'text' in b && b.text && marks.every((m) => b.text.includes(m)), `Bad doc: ${uri}`);
    }

    const info = recordDaemon(descriptor, secrets);
    assert(info && ORIGIN_RE.test(String(info.origin)), 'Expected valid daemon.json');
    const web = await fetch(info.origin + '/', {
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    assert(web.status === 200 && /text\/html/i.test(web.headers.get('content-type') ?? ''), 'Bad index');
    const html = await web.text();
    assert(html.includes('id="root"'), 'Web index missing root');
    assertClean(html, 'web index', secrets);

    const expr = [{ id: 'f', type: 'expression', latex: 'y=x^{2}' }];
    const created = await call(gw1, 'create_graph', { title: 'Package smoke test', expressions: expr });
    const c = created.structuredContent;
    assert(!created.isError && c?.status === 'applied' && c.revision === 0 && !c.live, 'create failed');
    const graphId = String(c.graphId);
    assert.match(graphId, /^[0-9a-f-]{36}$/);
    await close(gw1, 'first gateway');
    const mid = parseStatus((await cli(['status'])).stdout, secrets, version);
    assert.equal(mid.origin, info.origin, 'Daemon origin mismatch');

    const gw2 = await connect();
    const listed = await call(gw2, 'list_graphs', {});
    assert(!listed.isError && listed.structuredContent?.graphs?.some((g) => g.graphId === graphId));
    const got = await call(gw2, 'get_graph', { graphId });
    const g = got.structuredContent;
    assert(!got.isError && g?.revision === 0 && g.live === false, 'get_graph failed');
    assert(g.spec?.title === 'Package smoke test' && g.spec?.expressions?.[0]?.latex === 'y=x^{2}');
    assert.equal(
      parseStatus((await cli(['status'])).stdout, secrets, version).pid,
      mid.pid,
      'PID changed',
    );
    const del = await call(gw2, 'delete_graph', { graphId, expectedRevision: 0, confirm: true });
    const d = del.structuredContent;
    assert(!del.isError && d?.status === 'applied' && d.deleted === true, 'delete failed');
    const after = await call(gw2, 'list_graphs', {});
    assert(!after.isError && !after.structuredContent?.graphs?.some((x) => x.graphId === graphId));
    await close(gw2, 'second gateway');
    console.log(`PASS: ${name}@${version} (${tools.size} tools, docs, HTTP 200, cached CRUD)`);
  } catch (err) {
    primaryError = err;
  } finally {
    const errs = [];
    for (const gw of open.splice(0)) await gw.client.close().catch((e) => errs.push(e));
    if (started || fs.existsSync(descriptor)) {
      try {
        recordDaemon(descriptor, secrets);
        await cli(['stop'], 30_000);
        let stopped = false;
        for (const end = Date.now() + 10_000; Date.now() < end && !stopped;) {
          stopped =
            !fs.existsSync(descriptor) &&
            (await cli(['status'], 10_000)).stdout.trim() === 'Workspace stopped';
          if (!stopped) await delay(150);
        }
        assert(stopped, 'Daemon did not stop cleanly');
      } catch (e) {
        errs.push(e);
      }
    }
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
    } catch (e) {
      errs.push(e);
    }
    if (primaryError) throw primaryError;
    if (errs.length) throw errs[0];
  }
}

await main();
