import assert from 'node:assert/strict';
import { test } from 'node:test';
import { request as httpRequest, createServer } from 'node:http';
import { connect as netConnect } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { bridge } from '../src/bridge.js';
import { startDaemon } from '../src/daemon.js';
import { capabilities, MAX_BYTES, Outgoing } from '../src/protocol.js';
import { GraphService } from '../src/service.js';
import { Store } from '../src/store.js';

function rawHttp(
  origin: string,
  opts: {
    method?: string;
    path?: string;
    headers?: Record<string, string | string[]>;
    body?: string | Buffer;
  },
) {
  const url = new URL(origin);
  return new Promise<{ status: number; headers: Record<string, unknown>; text: string }>(
    (resolve, reject) => {
      const req = httpRequest(
        {
          hostname: url.hostname,
          port: url.port,
          method: opts.method ?? 'POST',
          path: opts.path ?? '/api',
          headers: opts.headers,
          agent: false,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers as Record<string, unknown>,
              text: Buffer.concat(chunks).toString('utf8'),
            }),
          );
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      if (opts.body !== undefined) req.write(opts.body);
      req.end();
    },
  );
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

async function setupDaemon(t: { after: (fn: () => Promise<void> | void) => void }, timeout = 400) {
  const directory = mkdtempSync(join(tmpdir(), 'desmos-bridge-'));
  const rpcToken = randomUUID();
  const daemon = await startDaemon({ directory, token: rpcToken, port: 0, timeout });
  t.after(async () => {
    await daemon.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { ...daemon, rpcToken, directory };
}

test(
  'HTTP and WS reject unpaired, cross-origin, malformed and stale commands',
  { timeout: 12000 },
  async (t) => {
    const { origin, service } = await setupDaemon(t);
    const { graphId } = await service.run('create_session', { title: 'Bridge test' });
    const post = (path: string, body: unknown, from = origin) =>
      fetch(origin + path, {
        method: 'POST',
        headers: { origin: from, 'X-Desmos-Workspace': '1', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    assert.equal((await post('/pair', { graphId }, 'http://invalid.local')).status, 403);
    assert.equal((await post('/rpc', { name: 'status', args: {} })).status, 403);
    assert.equal((await post('/api', { name: 'run_script', args: {} })).status, 400);
    assert.equal((await post('/api', { name: 'set_slider', args: { graphId } })).status, 400);
    const pair = async () => String((await (await post('/pair', { graphId })).json()).token);
    const open = (token: string, from = origin) =>
      new WebSocket(origin.replace('http:', 'ws:') + '/ws?session=' + graphId + '&token=' + token, {
        origin: from,
      });
    const token = await pair();
    await assert.rejects(once(open(token, 'http://invalid.local'), 'open'), /403/);
    await assert.rejects(once(open('not-a-token'), 'open'), /403/);
    const bad = open(await pair());
    await once(bad, 'open');
    bad.send('bad json');
    assert.equal((await once(bad, 'close'))[0], 4002);
    const s = open(token);
    await once(s, 'open');
    await assert.rejects(once(open(token), 'open'), /403/);
    const envelope = { protocolVersion: 1, sessionId: graphId, epoch: randomUUID() };
    s.send(
      JSON.stringify({
        ...envelope,
        type: 'adapter.hello',
        calculatorId: randomUUID(),
        kind: 'web-app',
        calculatorType: '2d',
        capabilities,
      }),
    );
    const next = async () => Outgoing.parse(JSON.parse((await once(s, 'message'))[0].toString()));
    const send = (requestId: string, result: unknown) =>
      s.send(JSON.stringify({ ...envelope, type: 'response', requestId, result }));
    const init = await next();
    assert(init.type === 'request' && init.params.method === 'hydrate');
    send(init.requestId, {
      kind: 'state',
      frame: { spec: init.params.spec, nativeState: {}, analysis: {} },
      eventSequence: 0,
    });
    assert.equal((await next()).type, 'graph.committed');
    const pending = service.run('batch_mutate', {
      graphId,
      expectedRevision: 0,
      operations: [{ op: 'set_expression', id: 'x', latex: 'x=1' }],
    });
    const read = await next();
    assert(read.type === 'request' && read.params.method === 'read');
    send(read.requestId, { kind: 'unchanged', eventSequence: 0 });
    const mutation = await next();
    assert(mutation.type === 'request' && mutation.params.method === 'apply');
    // An unrelated correlation ID cannot acknowledge a mutation.
    send(randomUUID(), { kind: 'unchanged', eventSequence: 0 });
    assert.equal((await pending).code, 'EXECUTION_UNCERTAIN');
    assert.equal((await service.run('get_graph', { graphId })).revision, 0);
    const stale = open(await pair());
    await once(stale, 'open');
    stale.send(
      JSON.stringify({
        ...envelope,
        type: 'adapter.hello',
        calculatorId: randomUUID(),
        kind: 'web-app',
        calculatorType: '2d',
        capabilities,
      }),
    );
    await once(stale, 'message');
    stale.send(JSON.stringify({ ...envelope, epoch: randomUUID(), type: 'event.heartbeat' }));
    assert.equal((await once(stale, 'close'))[0], 4002);

    const unusedToken = await pair();
    const deletion = { name: 'delete_graph', args: { graphId, expectedRevision: 0 } };
    assert.equal((await post('/api', deletion)).status, 400);
    const confirmed = { ...deletion, args: { ...deletion.args, confirm: true } };
    assert.equal((await post('/api', confirmed, 'http://invalid.local')).status, 403);
    assert.equal((await (await post('/api', confirmed)).json()).deleted, true);
    await assert.rejects(once(open(unusedToken), 'open'), /403/);
    assert.equal((await (await post('/pair', { graphId })).json()).code, 'GRAPH_NOT_FOUND');
  },
);

test(
  'HTTP enforces strict host/origin/header validation, body limits, auth, CSP and malformed resilience',
  { timeout: 12000 },
  async (t) => {
    const { origin, service, rpcToken } = await setupDaemon(t);
    const host = new URL(origin).host;
    const { graphId } = await service.run('create_session', { title: 'HTTP hardening' });
    const browserHeaders = {
      Host: host,
      Origin: origin,
      'Content-Type': 'application/json',
      'X-Desmos-Workspace': '1',
    };

    // Empty Origin header must be rejected on GET, /rpc, /api and /pair.
    assert.equal(
      (await rawHttp(origin, { method: 'GET', path: '/', headers: { Host: host, Origin: '' } })).status,
      403,
    );
    assert.equal(
      (
        await rawHttp(origin, {
          path: '/rpc',
          headers: {
            Host: host,
            Origin: '',
            Authorization: 'Bearer ' + rpcToken,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ name: 'status', args: {} }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await rawHttp(origin, {
          path: '/pair',
          headers: { ...browserHeaders, Origin: '' },
          body: JSON.stringify({ graphId }),
        })
      ).status,
      403,
    );

    // DNS rebinding / wrong Host, cross-site Sec-Fetch-Site, and duplicate sensitive headers.
    assert.equal(
      (
        await rawHttp(origin, {
          path: '/pair',
          headers: { ...browserHeaders, Host: 'attacker.local' },
          body: JSON.stringify({ graphId }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await rawHttp(origin, {
          path: '/pair',
          headers: { ...browserHeaders, 'Sec-Fetch-Site': 'cross-site' },
          body: JSON.stringify({ graphId }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await rawHttp(origin, {
          path: '/pair',
          headers: { ...browserHeaders, Origin: [origin, 'http://evil.local'] },
          body: JSON.stringify({ graphId }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await rawHttp(origin, {
          path: '/api',
          headers: { ...browserHeaders, 'X-Desmos-Workspace': ['1', '1'] },
          body: JSON.stringify({ name: 'list_graphs', args: {} }),
        })
      ).status,
      403,
    );

    // Conflicting/invalid framing headers and malformed JSON bodies.
    assert.equal(
      (
        await rawHttp(origin, {
          path: '/api',
          headers: {
            ...browserHeaders,
            'Content-Length': '2',
            'Transfer-Encoding': 'chunked',
          },
          body: '{}',
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await rawHttp(origin, {
          path: '/api',
          headers: { ...browserHeaders, 'Transfer-Encoding': 'gzip' },
          body: '{}',
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await rawHttp(origin, {
          path: '/api',
          headers: { ...browserHeaders, 'Content-Length': '12abc' },
        })
      ).status,
      400,
    );
    assert.equal(
      (await rawHttp(origin, { path: '/api', headers: browserHeaders, body: '{bad' })).status,
      400,
    );
    assert.equal(
      (await rawHttp(origin, { path: '/api', headers: browserHeaders, body: '' })).status,
      400,
    );

    // Oversized /pair (4 KB cap) and /api (MAX_BYTES cap) rejected with 413 (Content-Length and chunked).
    const bigPair = JSON.stringify({ graphId, pad: 'x'.repeat(5000) });
    assert.equal(
      (await rawHttp(origin, { path: '/pair', headers: browserHeaders, body: bigPair })).status,
      413,
    );
    assert.equal(
      (
        await rawHttp(origin, {
          path: '/pair',
          headers: { ...browserHeaders, 'Transfer-Encoding': 'chunked' },
          body: bigPair,
        })
      ).status,
      413,
    );
    const oversized = JSON.stringify({ name: 'list_graphs', args: { pad: 'a'.repeat(MAX_BYTES) } });
    assert.equal(
      (
        await rawHttp(origin, {
          path: '/api',
          headers: { ...browserHeaders, 'Content-Length': String(Buffer.byteLength(oversized)) },
        })
      ).status,
      413,
    );

    // Traversal, backslash, and overly long request targets rejected safely.
    assert.equal(
      (
        await rawHttp(origin, {
          method: 'GET',
          path: '/assets/../package.json',
          headers: { Host: host },
        })
      ).status,
      404,
    );
    assert.equal(
      (await rawHttp(origin, { method: 'GET', path: '/assets\\app.js', headers: { Host: host } }))
        .status,
      403,
    );
    assert.equal(
      (await rawHttp(origin, { method: 'GET', path: '/' + 'a'.repeat(2100), headers: { Host: host } }))
        .status,
      403,
    );

    // CSP keeps Desmos v1.12 directives and blocks objects/framing.
    const page = await rawHttp(origin, { method: 'GET', path: '/', headers: { Host: host } });
    const csp = String(page.headers['content-security-policy'] ?? '');
    assert.match(csp, /script-src 'self' 'unsafe-eval' https:\/\/www\.desmos\.com\/api\/v1\.12\//);
    assert.match(csp, /worker-src 'self' blob:/);
    assert.match(csp, /font-src 'self' data: https:\/\/www\.desmos\.com/);
    assert.match(csp, new RegExp(`connect-src 'self' ws://${host.replace('.', '\\.')}`));
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(page.headers['x-frame-options'], 'DENY');

    // Malformed raw TCP bytes must not crash daemon.
    const url = new URL(origin);
    const garbage = netConnect({ host: url.hostname, port: Number(url.port) });
    await once(garbage, 'connect');
    let garbageReply = '';
    garbage.on('data', (chunk) => {
      garbageReply += chunk.toString('utf8');
    });
    garbage.write('NOT_HTTP \x00\r\n\r\n');
    await once(garbage, 'close');
    assert.match(garbageReply, /^HTTP\/1\.1 400 /);

    // Bearer auth checks (wrong token, wrong length, missing prefix, valid token).
    const rpcPost = (authorization?: string) =>
      rawHttp(origin, {
        path: '/rpc',
        headers: {
          Host: host,
          'Content-Type': 'application/json',
          ...(authorization !== undefined ? { Authorization: authorization } : {}),
        },
        body: JSON.stringify({ name: 'status', args: {} }),
      });
    assert.equal((await rpcPost(undefined)).status, 403);
    assert.equal((await rpcPost(rpcToken)).status, 403);
    assert.equal((await rpcPost('Bearer short')).status, 403);
    assert.equal((await rpcPost('Bearer ' + randomUUID())).status, 403);
    const ok = await rpcPost('Bearer ' + rpcToken);
    assert.equal(ok.status, 200);
    const statusBody = JSON.parse(ok.text) as Record<string, unknown>;
    const expectedVersion = (
      JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
        version: string;
      }
    ).version;
    assert.deepEqual(Object.keys(statusBody).sort(), [
      'demo',
      'headless',
      'origin',
      'pid',
      'status',
      'version',
    ]);
    assert.equal(statusBody.status, 'ok');
    assert.equal(statusBody.origin, origin);
    assert.equal(statusBody.pid, process.pid);
    assert.equal(statusBody.headless, false);
    assert.equal(typeof statusBody.demo, 'boolean');
    assert.equal(statusBody.version, expectedVersion);
  },
);

test(
  'WS bridge guards upgrades, oversized/binary frames, pairing bounds, client cap, and hello timeout',
  { timeout: 15000 },
  async (t) => {
    const { origin, service } = await setupDaemon(t);
    const host = new URL(origin).host;
    const graphId = String((await service.run('create_session', { title: 'WS bounds' })).graphId);
    const otherId = String((await service.run('create_session', { title: 'Other graph' })).graphId);
    const pair = async (id = graphId) => {
      const res = await fetch(origin + '/pair', {
        method: 'POST',
        headers: { origin, 'X-Desmos-Workspace': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ graphId: id }),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    const wsUrl = (id: string, token: string) =>
      origin.replace('http:', 'ws:') + '/ws?session=' + id + '&token=' + token;

    const validToken = String((await pair()).body.token);
    const upgradeChecks = [
      // Wrong host
      rawUpgrade(origin, `/ws?session=${graphId}&token=${validToken}`, [
        'Host: evil.local',
        `Origin: ${origin}`,
      ]),
      // Duplicate Origin
      rawUpgrade(origin, `/ws?session=${graphId}&token=${validToken}`, [
        `Host: ${host}`,
        `Origin: ${origin}`,
        'Origin: http://evil.local',
      ]),
      // Extra query parameter
      rawUpgrade(origin, `/ws?session=${graphId}&token=${validToken}&extra=1`, [
        `Host: ${host}`,
        `Origin: ${origin}`,
      ]),
      // Duplicate token query parameter
      rawUpgrade(origin, `/ws?session=${graphId}&token=${validToken}&token=${validToken}`, [
        `Host: ${host}`,
        `Origin: ${origin}`,
      ]),
      // Cross-site fetch metadata
      rawUpgrade(origin, `/ws?session=${graphId}&token=${validToken}`, [
        `Host: ${host}`,
        `Origin: ${origin}`,
        'Sec-Fetch-Site: cross-site',
      ]),
      // Wrong session for valid token
      rawUpgrade(origin, `/ws?session=${otherId}&token=${validToken}`, [
        `Host: ${host}`,
        `Origin: ${origin}`,
      ]),
    ];
    for (const res of await Promise.all(upgradeChecks)) assert.match(res, /^HTTP\/1\.1 403 /);

    // Binary frame closed with 4002.
    const binSock = new WebSocket(wsUrl(graphId, validToken), { origin });
    await once(binSock, 'open');
    binSock.send(Buffer.from([1, 2, 3]));
    assert.equal((await once(binSock, 'close'))[0], 4002);

    // Oversized frame closed with 1009 without destabilizing bridge.
    const bigSock = new WebSocket(wsUrl(graphId, String((await pair()).body.token)), { origin });
    await once(bigSock, 'open');
    bigSock.send('x'.repeat(MAX_BYTES + 1));
    assert.equal((await once(bigSock, 'close'))[0], 1009);

    // Per-graph pairing cap does not starve another graph.
    const tokens: string[] = [];
    for (let i = 0; i < 32; i++) {
      const r = await pair(graphId);
      assert.equal(r.status, 200);
      tokens.push(String(r.body.token));
    }
    const capped = await pair(graphId);
    assert.equal(capped.status, 400);
    assert.equal(capped.body.code, 'GRAPH_BUSY');
    assert.equal((await pair(otherId)).status, 200);

    // Client socket cap (32) enforced across graphs and slot released immediately on close.
    const openSockets: WebSocket[] = [];
    try {
      for (const tok of tokens) {
        const ws = new WebSocket(wsUrl(graphId, tok), { origin });
        await once(ws, 'open');
        openSockets.push(ws);
      }
      const extraTok = String((await pair(otherId)).body.token);
      await assert.rejects(once(new WebSocket(wsUrl(otherId, extraTok), { origin }), 'open'), /403/);
      const first = openSockets.pop()!;
      const closed = once(first, 'close');
      first.close();
      await closed;
      const replacement = new WebSocket(wsUrl(otherId, extraTok), { origin });
      await once(replacement, 'open');
      // Wait for hello timeout on partial connection that never sends adapter.hello.
      assert.equal((await once(replacement, 'close'))[0], 4002);
    } finally {
      for (const ws of openSockets) ws.terminate();
    }
  },
);

test(
  'WS handles disconnect during hydrate, heartbeat bursts, shutdown and invalid options',
  { timeout: 12000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'desmos-opts-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    await assert.rejects(startDaemon({ directory: dir, token: '', port: 0 }), /token/);
    await assert.rejects(
      startDaemon({ directory: dir, token: randomUUID(), port: 0, timeout: 0 }),
      /timeout/,
    );
    await assert.rejects(
      startDaemon({ directory: dir, token: randomUUID(), port: 0, timeout: Number.NaN }),
      /timeout/,
    );

    const { origin, service, close } = await setupDaemon(t, 2000);
    const { graphId } = await service.run('create_session', { title: 'Race test' });
    const pair = async () => {
      const res = await fetch(origin + '/pair', {
        method: 'POST',
        headers: { origin, 'X-Desmos-Workspace': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ graphId }),
      });
      return String(((await res.json()) as { token: string }).token);
    };
    const open = (token: string) =>
      new WebSocket(origin.replace('http:', 'ws:') + '/ws?session=' + graphId + '&token=' + token, {
        origin,
      });

    // Disconnect immediately after sending hydrate response; next tab must attach without GRAPH_BUSY.
    const envA = { protocolVersion: 1, sessionId: graphId, epoch: randomUUID() };
    const a = open(await pair());
    await once(a, 'open');
    a.send(
      JSON.stringify({
        ...envA,
        type: 'adapter.hello',
        calculatorId: randomUUID(),
        kind: 'web-app',
        calculatorType: '2d',
        capabilities,
      }),
    );
    const hydrateA = Outgoing.parse(JSON.parse((await once(a, 'message'))[0].toString()));
    assert(hydrateA.type === 'request' && hydrateA.params.method === 'hydrate');
    a.send(
      JSON.stringify({
        ...envA,
        type: 'response',
        requestId: hydrateA.requestId,
        result: {
          kind: 'state',
          frame: { spec: hydrateA.params.spec, nativeState: {}, analysis: {} },
          eventSequence: 0,
        },
      }),
    );
    a.terminate();
    await once(a, 'close');

    const envB = { protocolVersion: 1, sessionId: graphId, epoch: randomUUID() };
    const b = open(await pair());
    await once(b, 'open');
    b.send(
      JSON.stringify({
        ...envB,
        type: 'adapter.hello',
        calculatorId: randomUUID(),
        kind: 'web-app',
        calculatorType: '2d',
        capabilities,
      }),
    );
    const nextB = async () => Outgoing.parse(JSON.parse((await once(b, 'message'))[0].toString()));
    const hydrateB = await nextB();
    assert(hydrateB.type === 'request' && hydrateB.params.method === 'hydrate');
    b.send(
      JSON.stringify({
        ...envB,
        type: 'response',
        requestId: hydrateB.requestId,
        result: {
          kind: 'state',
          frame: { spec: hydrateB.params.spec, nativeState: {}, analysis: {} },
          eventSequence: 0,
        },
      }),
    );
    assert.equal((await nextB()).type, 'graph.committed');

    // Burst of heartbeats must not kill the connection or trigger unbounded pings.
    let pings = 0;
    b.on('ping', () => pings++);
    for (let i = 0; i < 40; i++) b.send(JSON.stringify({ ...envB, type: 'event.heartbeat' }));
    const evalPending = service.run('evaluate_math', { graphId, latex: '1+1' });
    const req1 = await nextB();
    assert(req1.type === 'request' && req1.params.method === 'read');
    b.send(
      JSON.stringify({
        ...envB,
        type: 'response',
        requestId: req1.requestId,
        result: { kind: 'unchanged', eventSequence: 0 },
      }),
    );
    const req2 = await nextB();
    assert(req2.type === 'request' && req2.params.method === 'evaluate');
    b.send(
      JSON.stringify({
        ...envB,
        type: 'response',
        requestId: req2.requestId,
        result: { kind: 'evaluation', value: 2 },
      }),
    );
    assert.equal((await evalPending).value, 2);
    assert(pings <= 1, `Expected throttled pings, saw ${pings}`);

    // Closing daemon rejects in-flight commands promptly and double close is safe.
    const dangling = service.run('evaluate_math', { graphId, latex: '2+2' });
    const closePromise = close();
    await close();
    await closePromise;
    assert.equal((await dangling).status, 'error');
  },
);

test('bridge truncates >123-byte UTF-8 disconnect reasons safely and validates timeout', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'desmos-reason-'));
  const store = new Store(dir);
  const service = new GraphService(store, '');
  const srv = createServer();
  assert.throws(() => bridge(srv, service, -1), RangeError);
  const hub = bridge(srv, service, 500);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  assert(addr && typeof addr === 'object');
  service.origin = `http://127.0.0.1:${addr.port}`;
  t.after(async () => {
    hub.close();
    srv.closeAllConnections();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const graphId = String((await service.run('create_session', { title: 'Reason test' })).graphId);
  const token = hub.pair(graphId);
  const sock = new WebSocket(
    `${service.origin.replace('http:', 'ws:')}/ws?session=${graphId}&token=${token}`,
    { origin: service.origin },
  );
  await once(sock, 'open');
  // Non-matching kind triggers disconnect with fault code; verify multi-byte close reason via adapter.
  const env = { protocolVersion: 1, sessionId: graphId, epoch: randomUUID() };
  const originalAttach = service.attach.bind(service);
  service.attach = async (adapter) => {
    await originalAttach(adapter);
    adapter.disconnect('é'.repeat(90));
  };
  sock.send(
    JSON.stringify({
      ...env,
      type: 'adapter.hello',
      calculatorId: randomUUID(),
      kind: 'web-app',
      calculatorType: '2d',
      capabilities,
    }),
  );
  const hydrate = Outgoing.parse(JSON.parse((await once(sock, 'message'))[0].toString()));
  assert(hydrate.type === 'request' && hydrate.params.method === 'hydrate');
  sock.send(
    JSON.stringify({
      ...env,
      type: 'response',
      requestId: hydrate.requestId,
      result: {
        kind: 'state',
        frame: { spec: hydrate.params.spec, nativeState: {}, analysis: {} },
        eventSequence: 0,
      },
    }),
  );
  const [code, reason] = await once(sock, 'close');
  assert.equal(code, 4001);
  assert(Buffer.isBuffer(reason) && reason.length <= 123);
  assert.equal(Buffer.from(reason.toString('utf8'), 'utf8').length, reason.length);
});
