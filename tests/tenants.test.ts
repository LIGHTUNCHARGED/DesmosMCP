import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { Principal } from '../src/oauth.js';
import { remoteConfig, type RemoteConfig } from '../src/remote-config.js';
import { GraphService } from '../src/service.js';
import { Store } from '../src/store.js';
import { Tenants, scopes } from '../src/tenants.js';

function makeConfig(overrides: Partial<RemoteConfig> = {}): RemoteConfig {
  return {
    ...remoteConfig({}, ['--port', '0']),
    prewarm: false,
    idleMs: 1000,
    deadline: 500,
    ...overrides,
  };
}

function user(subject: string): Principal {
  return { issuer: 'https://issuer.example.test', subject, scopes: [...scopes] };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function call(
  tenants: Tenants,
  principal: Principal,
  name = 'list_graphs',
  args: Record<string, unknown> = {},
  signal = new AbortController().signal,
) {
  return tenants.dispatch(principal, 'mcp', signal)(name, args);
}

test('per-owner fairness reserves room for a second tenant while allowing concurrency 1', async (t) => {
  const cases = [
    { concurrency: 1, perOwner: 1 },
    { concurrency: 2, perOwner: 1 },
    { concurrency: 3, perOwner: 1 },
    { concurrency: 4, perOwner: 2 },
    { concurrency: 5, perOwner: 2 },
    { concurrency: 6, perOwner: 3 },
    { concurrency: 7, perOwner: 3 },
    { concurrency: 8, perOwner: 4 },
  ];
  for (const { concurrency, perOwner } of cases) {
    const gate = deferred();
    const entered: string[] = [];
    const tenants = new Tenants(
      makeConfig({ concurrency, maxWorkspaces: 4 }),
      tmpdir(),
      'https://app.example.test',
      async (principal) => ({
        service: {
          run: async () => {
            entered.push(principal.subject);
            await gate.promise;
            return { status: 'ok', graphs: [] };
          },
        },
        close: async () => {},
      }),
    );
    t.after(() => tenants.close());

    const aCalls = Array.from({ length: perOwner }, () => call(tenants, user('a')));
    await nextTurn();
    assert.equal(entered.length, perOwner, `concurrency=${concurrency}`);

    const overflow = await call(tenants, user('a'));
    assert.equal(overflow.code, 'GRAPH_BUSY', `concurrency=${concurrency}`);

    const remaining = concurrency - perOwner;
    const bCount = Math.min(perOwner, remaining);
    const cCount = remaining - bCount;
    const inflight = [...aCalls];
    if (bCount === 0) {
      assert.equal((await call(tenants, user('b'))).code, 'GRAPH_BUSY');
    } else {
      const bCalls = Array.from({ length: bCount }, () => call(tenants, user('b')));
      await nextTurn();
      assert.equal(entered.filter((s) => s === 'b').length, bCount, `concurrency=${concurrency}`);
      assert.equal((await call(tenants, user('b'))).code, 'GRAPH_BUSY');
      inflight.push(...bCalls);
      if (cCount > 0) {
        const cCalls = Array.from({ length: cCount }, () => call(tenants, user('c')));
        await nextTurn();
        assert.equal(entered.filter((s) => s === 'c').length, cCount, `concurrency=${concurrency}`);
        assert.equal((await call(tenants, user('d'))).code, 'GRAPH_BUSY');
        inflight.push(...cCalls);
      }
    }
    gate.resolve();
    assert.ok((await Promise.all(inflight)).every((r) => r.status === 'ok'));

    assert.equal((await call(tenants, user('a'))).status, 'ok');
    await tenants.close();
  }
});

test('active workers resist eviction while idle workspaces evict LRU and rehydrate from SQLite', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const dir = mkdtempSync(join(tmpdir(), 'desmos-tenants-'));
  const config = makeConfig({ maxWorkspaces: 2, concurrency: 4, idleMs: 1000 });
  const launches: string[] = [];
  const closed: string[] = [];
  const holdA = deferred();
  const holdAEntered = deferred();
  let holdNextA = false;

  const tenants = new Tenants(config, dir, 'https://app.example.test', async (principal) => {
    launches.push(principal.subject);
    const store = new Store(dir, {
      issuer: principal.issuer,
      subject: principal.subject,
      project: config.project,
      maxGraphs: config.storedGraphs,
      maxBytes: config.maxBytes,
    });
    const service = new GraphService(store, 'http://127.0.0.1:0', {
      headlessOnly: true,
      idleMs: config.idleMs,
    });
    return {
      service: {
        run: async (name, args, actor, signal) => {
          if (principal.subject === 'a' && holdNextA) {
            holdNextA = false;
            holdAEntered.resolve();
            await holdA.promise;
          }
          return service.run(name, args, actor, signal);
        },
      },
      close: async () => {
        closed.push(principal.subject);
        service.markStoreClosed();
        store.close();
      },
    };
  });
  t.after(async () => {
    await tenants.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const created = await call(tenants, user('a'), 'create_graph', { title: 'PrivateA' });
  assert.equal(created.status, 'applied');
  const graphId = String(created.graphId);
  assert.equal(created.url, 'https://app.example.test/session/' + graphId);

  t.mock.timers.tick(10);
  assert.equal((await call(tenants, user('b'))).status, 'ok');
  assert.equal(tenants.size, 2);

  // Hold A active (even though A's last idle time was older than B's); C must evict idle B.
  holdNextA = true;
  const activeA = call(tenants, user('a'), 'get_graph', { graphId });
  await holdAEntered.promise;
  assert.equal((await call(tenants, user('c'))).status, 'ok');
  assert.deepEqual(closed, ['b']);
  assert.equal(tenants.size, 2);
  holdA.resolve();
  assert.equal((await activeA).title, 'PrivateA');

  // When both slots are active, a third tenant cannot evict either worker.
  const block = deferred();
  const blockEntered = { a: deferred(), c: deferred() };
  let allowBusyClose = false;
  const busyTenants = new Tenants(
    makeConfig({ maxWorkspaces: 2, concurrency: 4 }),
    dir,
    'https://app.example.test',
    async (principal) => ({
      service: {
        run: async () => {
          if (principal.subject === 'a' || principal.subject === 'c') {
            blockEntered[principal.subject].resolve();
          }
          await block.promise;
          return { status: 'ok', graphs: [] };
        },
      },
      close: async () => {
        if (!allowBusyClose) throw new Error('active slot must not be evicted');
      },
    }),
  );
  t.after(async () => {
    block.resolve();
    allowBusyClose = true;
    await busyTenants.close();
  });
  const runA = call(busyTenants, user('a'));
  const runC = call(busyTenants, user('c'));
  await Promise.all([blockEntered.a.promise, blockEntered.c.promise]);
  assert.equal((await call(busyTenants, user('d'))).code, 'GRAPH_BUSY');
  block.resolve();
  assert.deepEqual(
    (await Promise.all([runA, runC])).map((r) => r.status),
    ['ok', 'ok'],
  );
  allowBusyClose = true;
  await busyTenants.close();

  // Advance idle clock past idleMs: both A and C reap, then A rehydrates from SQLite.
  t.mock.timers.tick(config.idleMs);
  await nextTurn();
  assert.equal(tenants.size, 0);
  assert.deepEqual(closed.sort(), ['a', 'b', 'c']);
  const rehydrated = await call(tenants, user('a'), 'get_graph', { graphId });
  assert.equal(rehydrated.status, 'ok');
  assert.equal(rehydrated.title, 'PrivateA');
  assert.equal(launches.filter((s) => s === 'a').length, 2);
});

test('contention while retiring avoids duplicate launches, extra evictions and leaks', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const closeGate = deferred();
  const closeStarted = deferred();
  const launches: string[] = [];
  const closes: string[] = [];
  let failNextClose = false;

  const tenants = new Tenants(
    makeConfig({ maxWorkspaces: 2, concurrency: 4, idleMs: 1000 }),
    tmpdir(),
    'https://app.example.test',
    async (principal) => {
      launches.push(principal.subject);
      return {
        service: { run: async () => ({ status: 'ok', graphs: [] }) },
        close: async () => {
          closes.push(principal.subject);
          if (principal.subject === 'a' && closes.length === 1) {
            closeStarted.resolve();
            await closeGate.promise;
          }
          if (failNextClose) {
            failNextClose = false;
            throw new Error('close boom');
          }
        },
      };
    },
  );
  t.after(async () => {
    closeGate.resolve();
    await tenants.close();
  });

  assert.equal((await call(tenants, user('a'))).status, 'ok');
  t.mock.timers.tick(500);
  assert.equal((await call(tenants, user('b'))).status, 'ok');
  // Reap only A (B is still 500ms away from idle).
  t.mock.timers.tick(500);
  await closeStarted.promise;

  // Two concurrent requests for A wait on A's retirement and launch A once.
  const r1 = call(tenants, user('a'));
  const r2 = call(tenants, user('a'));
  await nextTurn();
  assert.equal(launches.filter((s) => s === 'a').length, 1);
  closeGate.resolve();
  assert.deepEqual(
    (await Promise.all([r1, r2])).map((r) => r.status),
    ['ok', 'ok'],
  );
  assert.equal(launches.filter((s) => s === 'a').length, 2);
  assert.equal(closes.includes('b'), false);

  // Aborting a waiter during retirement releases its reservation cleanly.
  const abortGate = deferred();
  const abortCloseStarted = deferred();
  const abortTenants = new Tenants(
    makeConfig({ maxWorkspaces: 1, concurrency: 2, idleMs: 1000 }),
    tmpdir(),
    'https://app.example.test',
    async (principal) => ({
      service: { run: async () => ({ status: 'ok', graphs: [] }) },
      close: async () => {
        if (principal.subject === 'x') {
          abortCloseStarted.resolve();
          await abortGate.promise;
          if (failNextClose) {
            failNextClose = false;
            throw new Error('close failed');
          }
        }
      },
    }),
  );
  t.after(async () => {
    abortGate.resolve();
    await abortTenants.close();
  });

  assert.equal((await call(abortTenants, user('x'))).status, 'ok');
  const ac = new AbortController();
  const cancelledWait = call(abortTenants, user('y'), 'list_graphs', {}, ac.signal);
  await abortCloseStarted.promise;
  ac.abort();
  assert.equal((await cancelledWait).status, 'error');
  failNextClose = true;
  const failEvict = call(abortTenants, user('z'));
  await nextTurn();
  abortGate.resolve();
  assert.equal((await failEvict).code, 'GRAPH_BUSY');
  assert.equal(abortTenants.size, 0);
  assert.equal((await call(abortTenants, user('z'))).status, 'ok');
});

test('failed startup leaves no dead slot and draining blocks new work', async (t) => {
  let attempts = 0;
  const slowStart = deferred<{
    service: { run: () => Promise<{ status: 'ok'; graphs: [] }> };
    close: () => Promise<void>;
  }>();
  let slowClosed = 0;
  const tenants = new Tenants(
    makeConfig({ maxWorkspaces: 2, concurrency: 4, deadline: 500 }),
    tmpdir(),
    'https://app.example.test',
    async (principal) => {
      if (principal.subject === 'flaky' && attempts++ === 0) throw new Error('boom');
      if (principal.subject === 'slow') return slowStart.promise;
      return {
        service: { run: async () => ({ status: 'ok', graphs: [] }) },
        close: async () => {},
      };
    },
  );
  t.after(async () => {
    slowStart.resolve({
      service: { run: async () => ({ status: 'ok', graphs: [] }) },
      close: async () => {
        slowClosed++;
      },
    });
    await tenants.close();
  });

  // Two concurrent callers share the failed startup, clear the slot, and allow retry.
  const [f1, f2] = await Promise.all([call(tenants, user('flaky')), call(tenants, user('flaky'))]);
  assert.equal(f1.status, 'error');
  assert.equal(f2.status, 'error');
  assert.equal(tenants.size, 0);
  assert.equal((await call(tenants, user('flaky'))).status, 'ok');
  assert.equal(attempts, 2);

  // Aborting during startup releases reservation, and close() still closes the late runtime.
  const ac = new AbortController();
  const pendingSlow = call(tenants, user('slow'), 'list_graphs', {}, ac.signal);
  await nextTurn();
  ac.abort();
  assert.equal((await pendingSlow).code, 'REQUEST_CANCELLED');
  assert.equal(tenants.size, 2);

  const closing = Promise.all([tenants.close(), tenants.close()]);
  assert.equal((await call(tenants, user('other'))).code, 'GRAPH_BUSY');
  slowStart.resolve({
    service: { run: async () => ({ status: 'ok', graphs: [] }) },
    close: async () => {
      slowClosed++;
    },
  });
  await closing;
  assert.equal(slowClosed, 1);
  assert.equal(tenants.size, 0);
});

test('draining waits for in-flight dispatch and skips prewarm validate', async (t) => {
  const runGate = deferred();
  const runEntered = deferred();
  const calls: string[] = [];
  let closedCount = 0;
  const tenants = new Tenants(
    makeConfig({ prewarm: true, deadline: 1000 }),
    tmpdir(),
    'https://app.example.test',
    async () => ({
      service: {
        run: async (name) => {
          calls.push(name);
          runEntered.resolve();
          await runGate.promise;
          return {
            status: 'applied',
            graphId: '11111111-1111-4111-8111-111111111111',
            revision: 0,
          };
        },
      },
      close: async () => {
        closedCount++;
      },
    }),
  );
  t.after(async () => {
    runGate.resolve();
    await tenants.close();
  });

  const inFlight = call(tenants, user('a'), 'create_graph', { title: 'Drain me' });
  await runEntered.promise;
  const closing = Promise.all([tenants.close(), tenants.close()]);
  assert.equal((await call(tenants, user('b'))).code, 'GRAPH_BUSY');
  assert.equal(closedCount, 0);
  runGate.resolve();
  assert.equal((await inFlight).status, 'applied');
  await closing;
  assert.deepEqual(calls, ['create_graph']);
  assert.equal(closedCount, 1);
});
