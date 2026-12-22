import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { EventEmitter } from 'node:events';
import type { Browser, BrowserContext, Page, Route, WebSocketRoute } from 'playwright-core';
import { startDaemon } from '../src/daemon.js';
import { Headless, isAllowedRequestUrl, isAllowedWsUrl, WORKER_COOKIE_NAME } from '../src/headless.js';
import {
  capabilities,
  Fault,
  type Adapter,
  type Command,
  type Frame,
  type Hello,
  type Notice,
  type Reply,
} from '../src/protocol.js';
import { GraphService } from '../src/service.js';
import { Store } from '../src/store.js';

const DEMO_KEY = 'dcb31709b452b1cf9dc26972add0fda6';

function tempDir(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix));
}

class MockAdapter implements Adapter {
  hello: Hello;
  seq = 0;
  ack = 0;
  frame!: Frame;
  disconnected?: string;
  onRead?: () => Promise<Reply>;
  onApply?: (cmd: Extract<Command, { method: 'apply' }>) => Promise<Reply>;
  constructor(id: string, kind: Hello['kind'] = 'headless') {
    this.hello = {
      protocolVersion: 1,
      type: 'adapter.hello',
      sessionId: id,
      epoch: randomUUID(),
      calculatorId: randomUUID(),
      kind,
      calculatorType: '2d',
      capabilities: [...capabilities],
    };
  }
  notify(n: Notice) {
    this.ack = n.eventSequence;
  }
  disconnect(reason: string) {
    this.disconnected = reason;
  }
  async request(cmd: Command): Promise<Reply> {
    if (cmd.method === 'read') {
      if (this.onRead) return this.onRead();
      if (this.ack === this.seq) return { kind: 'unchanged', eventSequence: this.seq };
      return { kind: 'state', frame: this.frame, eventSequence: this.seq };
    }
    if (cmd.method === 'apply' && this.onApply) return this.onApply(cmd);
    if ('spec' in cmd) this.frame = { spec: cmd.spec, nativeState: { ok: true }, analysis: {} };
    if (cmd.method === 'evaluate') return { kind: 'evaluation', value: 42 };
    return { kind: 'state', frame: this.frame, eventSequence: this.seq };
  }
}

function rawHttp(
  origin: string,
  opts: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  },
) {
  const url = new URL(origin);
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        method: opts.method ?? 'GET',
        path: opts.path,
        headers: opts.headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }),
        );
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

function rawUpgrade(origin: string, path: string, headers: string[]) {
  const url = new URL(origin);
  return new Promise<string>((resolve, reject) => {
    const sock = netConnect({ host: url.hostname, port: Number(url.port) });
    let data = '';
    sock.setTimeout(3000, () => {
      sock.destroy();
      reject(new Error('Upgrade probe timed out'));
    });
    sock.on('error', (err) => {
      if (data) resolve(data);
      else reject(err);
    });
    sock.on('data', (chunk) => {
      data += chunk.toString('utf8');
      if (data.includes('\r\n\r\n')) {
        sock.destroy();
        resolve(data);
      }
    });
    sock.on('connect', () => {
      sock.write(
        [
          `GET ${path} HTTP/1.1`,
          ...headers,
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Version: 13',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          '',
          '',
        ].join('\r\n'),
      );
    });
  });
}

interface FakePageState {
  page: Page;
  emitter: EventEmitter;
  closed: boolean;
  gotoUrls: string[];
  emitWs: (url: string) => EventEmitter;
}

interface FakeContextState {
  context: BrowserContext;
  emitter: EventEmitter;
  options: Record<string, unknown>;
  cookies: unknown[];
  httpHandler?: (route: Route) => unknown;
  wsPredicate?: (url: URL) => boolean;
  wsHandler?: (ws: WebSocketRoute) => unknown;
  pages: FakePageState[];
  closed: boolean;
  closeCalls: number;
}

interface FakeBrowserState {
  browser: Browser;
  emitter: EventEmitter;
  connected: boolean;
  contexts: FakeContextState[];
  closed: boolean;
  closeCalls: number;
  hangNewContext?: boolean;
  hangContextClose?: boolean;
  hangBrowserClose?: boolean;
}

function makeFakeBrowser(): FakeBrowserState {
  const browserEmitter = new EventEmitter();
  const state: FakeBrowserState = {
    browser: undefined as unknown as Browser,
    emitter: browserEmitter,
    connected: true,
    contexts: [],
    closed: false,
    closeCalls: 0,
  };
  const makePage = (ctx: FakeContextState): FakePageState => {
    const emitter = new EventEmitter();
    const pageState: FakePageState = {
      page: undefined as unknown as Page,
      emitter,
      closed: false,
      gotoUrls: [],
      emitWs(url: string) {
        const wsEmitter = new EventEmitter();
        Object.assign(wsEmitter, { url: () => url });
        emitter.emit('websocket', wsEmitter);
        return wsEmitter;
      },
    };
    const page = {
      once: (ev: string, fn: (...args: unknown[]) => void) => emitter.once(ev, fn),
      on: (ev: string, fn: (...args: unknown[]) => void) => emitter.on(ev, fn),
      goto: async (url: string) => {
        pageState.gotoUrls.push(url);
      },
      locator: () => ({ waitFor: async () => {} }),
      close: async () => {
        if (pageState.closed) return;
        pageState.closed = true;
        emitter.emit('close');
      },
    };
    pageState.page = page as unknown as Page;
    ctx.pages.push(pageState);
    return pageState;
  };
  const browser = {
    on: (ev: string, fn: (...args: unknown[]) => void) => browserEmitter.on(ev, fn),
    isConnected: () => state.connected,
    newContext: async (options: Record<string, unknown>) => {
      if (state.hangNewContext) return new Promise<BrowserContext>(() => {});
      const ctxEmitter = new EventEmitter();
      const ctxState: FakeContextState = {
        context: undefined as unknown as BrowserContext,
        emitter: ctxEmitter,
        options,
        cookies: [],
        pages: [],
        closed: false,
        closeCalls: 0,
      };
      const context = {
        setDefaultTimeout: () => {},
        setDefaultNavigationTimeout: () => {},
        on: (ev: string, fn: (...args: unknown[]) => void) => ctxEmitter.on(ev, fn),
        once: (ev: string, fn: (...args: unknown[]) => void) => ctxEmitter.once(ev, fn),
        addCookies: async (cookies: unknown[]) => {
          ctxState.cookies.push(...cookies);
        },
        route: async (_pattern: string, handler: (route: Route) => unknown) => {
          ctxState.httpHandler = handler;
        },
        routeWebSocket: async (
          predicate: (url: URL) => boolean,
          handler: (ws: WebSocketRoute) => unknown,
        ) => {
          ctxState.wsPredicate = predicate;
          ctxState.wsHandler = handler;
        },
        newPage: async () => {
          const p = makePage(ctxState);
          ctxEmitter.emit('page', p.page);
          return p.page;
        },
        close: async () => {
          ctxState.closeCalls++;
          if (state.hangContextClose) return new Promise<void>(() => {});
          if (ctxState.closed) return;
          ctxState.closed = true;
          ctxEmitter.emit('close');
        },
      };
      ctxState.context = context as unknown as BrowserContext;
      state.contexts.push(ctxState);
      return ctxState.context;
    },
    close: async () => {
      state.closeCalls++;
      if (state.hangBrowserClose) return new Promise<void>(() => {});
      if (state.closed) return;
      state.closed = true;
      state.connected = false;
      browserEmitter.emit('disconnected');
    },
  };
  state.browser = browser as unknown as Browser;
  return state;
}

test('remote startDaemon validates options, enforces secret cookie and disables interactive writers', async (t) => {
  const dir = tempDir('desmos-worker-');
  const unusedDir = join(dir, 'must-not-exist');
  const store = new Store(dir);
  t.after(() => {
    try {
      store.close();
    } catch {
      /* Already closed by daemon.close(). */
    }
    rmSync(dir, { recursive: true, force: true });
  });

  await assert.rejects(
    startDaemon({
      directory: unusedDir,
      token: randomUUID(),
      port: 0,
      remote: { store, maxGraphs: 2, idleMs: 1000, development: false, apiKey: '' },
    }),
    /API key/i,
  );
  await assert.rejects(
    startDaemon({
      directory: unusedDir,
      token: randomUUID(),
      port: 0,
      remote: { store, maxGraphs: 2, idleMs: 1000, development: false, apiKey: DEMO_KEY },
    }),
    /demo/i,
  );
  await assert.rejects(
    startDaemon({
      directory: unusedDir,
      token: randomUUID(),
      port: 0,
      remote: { store, maxGraphs: 0, idleMs: 1000, development: true, apiKey: DEMO_KEY },
    }),
    /maxGraphs/,
  );
  await assert.rejects(
    startDaemon({
      directory: unusedDir,
      token: randomUUID(),
      port: 0,
      remote: { store, maxGraphs: 2, idleMs: 0, development: true, apiKey: DEMO_KEY },
    }),
    /idleMs/,
  );

  const rpcToken = randomUUID();
  const daemon = await startDaemon({
    directory: unusedDir,
    token: rpcToken,
    port: 0,
    timeout: 200,
    remote: { store, maxGraphs: 2, idleMs: 5000, development: false, apiKey: 'authorized-test-key' },
  });
  assert.equal(existsSync(unusedDir), false);

  const host = new URL(daemon.origin).host;
  const created = await daemon.service.run('create_graph', { title: 'Remote test' });
  const graphId = String(created.graphId);

  const statusRes = await rawHttp(daemon.origin, {
    method: 'POST',
    path: '/rpc',
    headers: {
      Host: host,
      Authorization: 'Bearer ' + rpcToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ name: 'status', args: {} }),
  });
  assert.equal(statusRes.status, 200);
  const status = JSON.parse(statusRes.text) as Record<string, unknown>;
  assert.equal(status.headless, true);
  assert.equal(status.demo, false);

  const browserHeaders = {
    Host: host,
    Origin: daemon.origin,
    'Content-Type': 'application/json',
    'X-Desmos-Workspace': '1',
  };
  assert.equal((await rawHttp(daemon.origin, { path: '/', headers: { Host: host } })).status, 403);
  assert.equal(
    (await rawHttp(daemon.origin, { path: '/session/' + graphId, headers: { Host: host } })).status,
    403,
  );
  assert.equal(
    (await rawHttp(daemon.origin, { path: '/assets/app.js', headers: { Host: host } })).status,
    403,
  );
  assert.equal(
    (
      await rawHttp(daemon.origin, {
        method: 'POST',
        path: '/pair',
        headers: browserHeaders,
        body: JSON.stringify({ graphId, headless: true }),
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await rawHttp(daemon.origin, {
        method: 'POST',
        path: '/api',
        headers: browserHeaders,
        body: JSON.stringify({ name: 'list_graphs', args: {} }),
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await rawHttp(daemon.origin, {
        method: 'POST',
        path: '/rpc',
        headers: { Host: host, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'status', args: {} }),
      })
    ).status,
    403,
  );
  const wsRes = await rawUpgrade(daemon.origin, `/ws?session=${graphId}&token=${'A'.repeat(43)}`, [
    `Host: ${host}`,
    `Origin: ${daemon.origin}`,
  ]);
  assert.match(wsRes, /^HTTP\/1\.1 403 /);

  // Interactive web-app adapter cannot attach; headless can; user pause via service still works.
  await assert.rejects(daemon.service.attach(new MockAdapter(graphId, 'web-app')), {
    code: 'UNSUPPORTED_CAPABILITY',
  });
  const headless = new MockAdapter(graphId, 'headless');
  await daemon.service.attach(headless);
  await assert.rejects(daemon.service.attach(new MockAdapter(graphId, 'headless')), {
    code: 'GRAPH_BUSY',
  });
  const paused = await daemon.service.run('pause_access', { graphId, paused: true }, 'user');
  assert.equal(paused.paused, true);

  // Close is bounded even with a hung adapter, idempotent, and closes the supplied Store.
  headless.onRead = () => new Promise<Reply>(() => {});
  const start = Date.now();
  await Promise.all([daemon.close(), daemon.close()]);
  assert.ok(Date.now() - start < 2500, 'Expected bounded close');
  assert.throws(() => store.list());

  // Development mode permits demo key when apiKey is empty and reports demo: true.
  const devDir = tempDir('desmos-worker-dev-');
  const devStore = new Store(devDir);
  t.after(() => {
    try {
      devStore.close();
    } catch {
      /* Closed by devDaemon.close(). */
    }
    rmSync(devDir, { recursive: true, force: true });
  });
  const devToken = randomUUID();
  const devDaemon = await startDaemon({
    directory: unusedDir,
    token: devToken,
    port: 0,
    remote: { store: devStore, maxGraphs: 1, idleMs: 5000, development: true, apiKey: '' },
  });
  const devStatusRes = await rawHttp(devDaemon.origin, {
    method: 'POST',
    path: '/rpc',
    headers: {
      Host: new URL(devDaemon.origin).host,
      Authorization: 'Bearer ' + devToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ name: 'status', args: {} }),
  });
  assert.equal((JSON.parse(devStatusRes.text) as Record<string, unknown>).demo, true);
  assert.equal(existsSync(unusedDir), false);
  await devDaemon.close();
});

test('idle eviction checkpoints under queue, ignores animations, protects in-flight work and restores on demand', async (t) => {
  // Move the idle clock explicitly. Disk I/O and CI scheduling must not consume
  // any part of the simulated interval between animation frames.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const idleMs = 60_000;
  const dir = tempDir('desmos-idle-');
  const store = new Store(dir);
  const service = new GraphService(store, 'http://127.0.0.1:4317', {
    headlessOnly: true,
    idleMs,
  });
  t.after(() => {
    service.stopIdle();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const graphId = String((await service.run('create_graph', { title: 'Idle graph' })).graphId);
  const events: string[] = [];
  let active = new MockAdapter(graphId, 'headless');
  let releaseDone: (() => void) | undefined;

  service.startHeadless = async (id) => {
    events.push('open');
    active = new MockAdapter(id, 'headless');
    await service.attach(active);
  };
  service.releaseGraph = async () => {
    events.push('release:start');
    if (releaseDone) {
      await new Promise<void>((resolve) => {
        releaseDone = resolve;
      });
    }
    events.push('release:end');
  };

  await service.attach(active);
  // Push animation frame updates before idle deadline; timer must NOT reset.
  active.frame.spec.expressions.push({ id: 't', type: 'expression', latex: 't=1' });
  active.seq = 1;
  await service.changed(active, 1);
  for (let i = 2; i <= 4; i++) {
    t.mock.timers.tick(10_000);
    active.frame.spec.expressions[0] = { id: 't', type: 'expression', latex: `t=${i}` };
    active.seq = i;
    await service.changed(active, i);
  }
  assert.equal(await service.evictIfIdle(graphId), false);
  t.mock.timers.tick(30_000);
  assert.equal(
    await service.evictIfIdle(graphId),
    true,
    'animation should not extend the idle deadline',
  );
  assert.equal(active.disconnected, 'Idle evicted');
  assert.equal((await service.run('get_graph', { graphId })).live, false);
  // Final animation update was checkpointed before closing.
  const saved = store.get(graphId);
  assert.equal(saved.spec.expressions[0]?.type, 'expression');
  assert.equal(saved.spec.expressions[0]?.latex, 't=4');

  // Restore on demand hydrates the checkpointed state cleanly.
  const evalRes = await service.run('evaluate_math', { graphId, latex: '1+1' });
  assert.equal(evalRes.value, 42);
  assert.equal(active.frame.spec.expressions[0]?.type, 'expression');
  assert.equal(active.frame.spec.expressions[0]?.latex, 't=4');

  // In-flight command prevents eviction even if elapsed exceeds idleMs.
  let finishApply!: () => void;
  active.onApply = async (cmd) => {
    await new Promise<void>((resolve) => {
      finishApply = resolve;
    });
    active.frame = { spec: cmd.spec, nativeState: { ok: true }, analysis: {} };
    return { kind: 'state', frame: active.frame, eventSequence: active.seq };
  };
  const inFlight = service.run('batch_mutate', {
    graphId,
    expectedRevision: saved.revision,
    operations: [{ op: 'set_expression', id: 'k', latex: 'k=7' }],
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(idleMs);
  assert.equal(await service.evictIfIdle(graphId), false);
  assert.equal(active.disconnected, undefined);
  finishApply();
  const applied = await inFlight;
  assert.equal(applied.status, 'applied');

  // Concurrent command arriving during flush() aborts eviction cleanly.
  let finishFlushRead!: () => void;
  let flushReadStarted!: () => void;
  const flushStarted = new Promise<void>((resolve) => {
    flushReadStarted = resolve;
  });
  active.onRead = async () => {
    flushReadStarted();
    await new Promise<void>((resolve) => {
      finishFlushRead = resolve;
    });
    return { kind: 'unchanged', eventSequence: active.seq };
  };
  t.mock.timers.tick(idleMs);
  const eviction = service.evictIfIdle(graphId);
  await flushStarted;
  const readDuringFlush = service.run('evaluate_math', { graphId, latex: '3+3' });
  finishFlushRead();
  active.onRead = undefined;
  assert.equal(await eviction, false);
  assert.equal((await readDuringFlush).value, 42);
  assert.equal(active.disconnected, undefined);

  // Concurrent command arriving during releaseGraph waits for release to finish before relaunch.
  releaseDone = () => {};
  t.mock.timers.tick(idleMs);
  const releasing = service.evictIfIdle(graphId);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const relaunchOrder = events.slice();
  events.length = 0;
  assert.ok(relaunchOrder.includes('release:start'));
  const pendingRead = service.run('evaluate_math', { graphId, latex: '2+2' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(events, []);
  releaseDone();
  releaseDone = undefined;
  assert.equal(await releasing, true);
  assert.equal((await pendingRead).value, 42);
  assert.deepEqual(events, ['release:end', 'open']);

  // Uncertain execution in headlessOnly mode detaches and releases the slot.
  events.length = 0;
  active.onApply = async () => {
    throw new Fault('BRIDGE_TIMEOUT', 'apply hung');
  };
  const uncertainRes = await service.run('batch_mutate', {
    graphId,
    expectedRevision: store.get(graphId).revision,
    operations: [{ op: 'set_expression', id: 'u', latex: 'u=1' }],
  });
  assert.equal(uncertainRes.code, 'EXECUTION_UNCERTAIN');
  assert.deepEqual(events, ['release:start', 'release:end']);

  // Hung read during idle eviction detaches and releases without corrupting SQLite.
  const revBeforeHang = store.get(graphId).revision;
  await service.run('evaluate_math', { graphId, latex: '1' });
  events.length = 0;
  active.onRead = async () => {
    throw new Fault('BRIDGE_TIMEOUT', 'hung');
  };
  t.mock.timers.tick(idleMs);
  assert.equal(await service.evictIfIdle(graphId), true);
  assert.equal(active.disconnected, 'Idle evicted');
  assert.equal(store.get(graphId).revision, revBeforeHang);
  assert.deepEqual(events, ['release:start', 'release:end']);
});

test('request and websocket allowlists restrict remote egress to official script/fonts and own loopback', () => {
  const origin = 'http://127.0.0.1:4317';
  const id = '11111111-1111-4111-8111-111111111111';
  const other = '22222222-2222-4222-8222-222222222222';

  assert.equal(isAllowedRequestUrl(`${origin}/session/${id}`, origin, 'document', id), true);
  assert.equal(isAllowedRequestUrl(`${origin}/assets/index-abc.js`, origin, 'script', id), true);
  assert.equal(isAllowedRequestUrl(`${origin}/assets/index-abc.css`, origin, 'stylesheet', id), true);
  assert.equal(isAllowedRequestUrl(`${origin}/pair`, origin, 'fetch', id), true);
  assert.equal(
    isAllowedRequestUrl(
      'https://www.desmos.com/api/v1.12/calculator.js?apiKey=abc',
      origin,
      'script',
      id,
    ),
    true,
  );
  assert.equal(
    isAllowedRequestUrl('https://www.desmos.com/assets/build/fonts/Symbola.woff2', origin, 'font', id),
    true,
  );
  assert.equal(isAllowedRequestUrl('data:image/svg+xml,<svg/>', origin, 'image', id), true);
  assert.equal(isAllowedRequestUrl(`blob:${origin}/worker-1`, origin, 'script', id), true);

  assert.equal(isAllowedRequestUrl(`${origin}/`, origin, 'document', id), false);
  assert.equal(isAllowedRequestUrl(`${origin}/api`, origin, 'fetch', id), false);
  assert.equal(isAllowedRequestUrl(`${origin}/rpc`, origin, 'fetch', id), false);
  assert.equal(isAllowedRequestUrl(`${origin}/session/${other}`, origin, 'document', id), false);
  assert.equal(isAllowedRequestUrl('http://127.0.0.1:9999/secret', origin, 'fetch', id), false);
  assert.equal(
    isAllowedRequestUrl('http://169.254.169.254/latest/meta-data/', origin, 'fetch', id),
    false,
  );
  assert.equal(
    isAllowedRequestUrl('https://evil.example/api/v1.12/calculator.js', origin, 'script', id),
    false,
  );
  assert.equal(
    isAllowedRequestUrl('https://www.desmos.com/api/v1.11/calculator.js', origin, 'script', id),
    false,
  );
  assert.equal(
    isAllowedRequestUrl('https://www.desmos.com/api/v1.12/calculator.js', origin, 'fetch', id),
    false,
  );
  assert.equal(
    isAllowedRequestUrl('https://www.desmos.com/api/v1.12/%2e%2e/x.js', origin, 'script', id),
    false,
  );
  assert.equal(
    isAllowedRequestUrl(
      'https://user:pass@www.desmos.com/api/v1.12/calculator.js',
      origin,
      'script',
      id,
    ),
    false,
  );
  assert.equal(isAllowedRequestUrl('blob:https://evil.example/worker-1', origin, 'script', id), false);

  const tok = 'A'.repeat(43);
  assert.equal(isAllowedWsUrl(`ws://127.0.0.1:4317/ws?session=${id}&token=${tok}`, origin, id), true);
  assert.equal(
    isAllowedWsUrl(`ws://127.0.0.1:4317/ws?session=${other}&token=${tok}`, origin, id),
    false,
  );
  assert.equal(isAllowedWsUrl(`ws://127.0.0.1:9999/ws?session=${id}&token=${tok}`, origin, id), false);
  assert.equal(isAllowedWsUrl(`wss://evil.example/ws?session=${id}&token=${tok}`, origin, id), false);
  assert.equal(
    isAllowedWsUrl(`ws://127.0.0.1:4317/ws?session=${id}&token=${tok}&extra=1`, origin, id),
    false,
  );
});

test('Headless enforces sandboxing, per-graph context isolation, cookies, crash recovery and bounded close', async () => {
  const origin = 'http://127.0.0.1:4317';
  const g1 = '11111111-1111-4111-8111-111111111111';
  const g2 = '22222222-2222-4222-8222-222222222222';
  const g3 = '33333333-3333-4333-8333-333333333333';
  const browsers: FakeBrowserState[] = [];
  const launchCalls: Record<string, unknown>[] = [];

  const runner = new Headless(origin, {
    maxGraphs: 2,
    sandbox: true,
    workerSecret: 'secret-token',
    blockExternal: true,
    openTimeoutMs: 120,
    closeTimeoutMs: 100,
    launcher: async (opts) => {
      launchCalls.push({ ...opts });
      const b = makeFakeBrowser();
      browsers.push(b);
      return b.browser;
    },
  });

  await runner.open(g1);
  await runner.open(g2);
  assert.equal(browsers.length, 1);
  assert.equal(browsers[0].contexts.length, 2);
  assert.equal(launchCalls[0].chromiumSandbox, true);
  assert.equal(launchCalls[0].headless, true);
  assert.equal('args' in launchCalls[0], false);

  // Per-graph context isolation, cookie scope, egress guards and popup blocking.
  const ctx1 = browsers[0].contexts[0];
  assert.equal(ctx1.options.serviceWorkers, 'block');
  assert.equal(ctx1.options.acceptDownloads, false);
  assert.equal(ctx1.options.bypassCSP, false);
  assert.deepEqual(ctx1.options.permissions, []);
  assert.deepEqual(ctx1.cookies, [
    {
      name: WORKER_COOKIE_NAME,
      value: 'secret-token',
      url: origin,
      httpOnly: true,
      sameSite: 'Strict',
    },
  ]);

  let aborted = 0;
  let continued = 0;
  await ctx1.httpHandler?.({
    request: () => ({ url: () => 'https://evil.example/x', resourceType: () => 'fetch' }),
    abort: async () => {
      aborted++;
    },
    continue: async () => {
      continued++;
    },
  } as unknown as Route);
  await ctx1.httpHandler?.({
    request: () => ({
      url: () => 'https://www.desmos.com/api/v1.12/calculator.js',
      resourceType: () => 'script',
    }),
    abort: async () => {
      aborted++;
    },
    continue: async () => {
      continued++;
    },
  } as unknown as Route);
  assert.equal(aborted, 1);
  assert.equal(continued, 1);
  assert.equal(
    ctx1.wsPredicate?.(new URL(`ws://127.0.0.1:4317/ws?session=${g1}&token=${'A'.repeat(43)}`)),
    false,
  );
  assert.equal(ctx1.wsPredicate?.(new URL('wss://evil.example/ws')), true);

  // Blocked unrelated WebSocket close does NOT tear down the healthy graph context.
  const blockedWs = ctx1.pages[0].emitWs('wss://evil.example/ws');
  blockedWs.emit('close');
  await sleep(10);
  assert.equal(ctx1.closed, false);

  // Popup pages are closed automatically.
  let popupClosed = false;
  ctx1.emitter.emit('page', {
    close: async () => {
      popupClosed = true;
    },
  });
  await sleep(10);
  assert.equal(popupClosed, true);

  // Per-runtime maxGraphs limit enforced.
  await assert.rejects(runner.open(g3), { code: 'GRAPH_BUSY' });

  // Simulated browser crash clears slots and relaunches a fresh browser on demand.
  browsers[0].connected = false;
  browsers[0].emitter.emit('disconnected');
  await runner.open(g1);
  assert.equal(browsers.length, 2);

  // Hung context.close resets browser within bound, and hung browser.close never stalls close().
  browsers[1].hangContextClose = true;
  browsers[1].hangBrowserClose = true;
  await runner.open(g2);
  const startRelease = Date.now();
  await runner.release(g1);
  assert.ok(Date.now() - startRelease < 1000);
  const startClose = Date.now();
  await runner.close();
  assert.ok(Date.now() - startClose < 1000);

  // Hung browser.newContext times out and resets the browser for the next graph.
  await runner.open(g1);
  browsers[2].hangNewContext = true;
  await assert.rejects(runner.open(g2), { code: 'SESSION_NOT_READY' });
  await runner.open(g2);
  assert.equal(browsers.length, 4);
  await runner.close();

  // Hung launch fails closed without disabling sandbox.
  const sandboxChecks: unknown[] = [];
  const failing = new Headless(origin, {
    sandbox: true,
    launcher: async (opts) => {
      sandboxChecks.push(opts.chromiumSandbox);
      throw new Error('sandbox unavailable');
    },
  });
  await assert.rejects(failing.open(g1), { code: 'SESSION_NOT_READY' });
  assert.ok(sandboxChecks.length >= 1);
  assert.ok(sandboxChecks.every((v) => v === true));
});
