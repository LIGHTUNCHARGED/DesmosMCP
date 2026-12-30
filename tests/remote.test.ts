import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { request } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { remoteConfig } from '../src/remote-config.js';
import { startRemote } from '../src/remote.js';
import { scopes } from '../src/tenants.js';

const settings = {
  DESMOS_REMOTE_MODE: 'hosted',
  DESMOS_PUBLIC_ORIGIN: 'https://mcp.example.test',
  DESMOS_OAUTH_AUDIENCE: 'https://mcp.example.test/mcp',
  DESMOS_OAUTH_ISSUER: 'https://issuer.example.test',
  DESMOS_OAUTH_JWKS_URI: 'https://issuer.example.test/keys',
  DESMOS_OAUTH_CLIENT_ID: 'viewer',
  DESMOS_OAUTH_CLIENT_SECRET: 'fixture',
  DESMOS_API_KEY: 'fixture',
  DESMOS_HOSTING_APPROVED: 'yes',
};

test('remote startup fails closed and never adopts local data', () => {
  const dev = remoteConfig({}, ['--port', '0']);
  assert.equal(dev.port, 0);
  assert(dev.dev);
  assert(!dev.directory);
  for (const env of [
    { NODE_ENV: 'production' },
    { DESMOS_REMOTE_HOST: '0.0.0.0' },
    { DESMOS_OAUTH_ISSUER: 'http://example.org' },
    { DESMOS_REMOTE_MODE: 'hosted' },
    { DESMOS_REMOTE_DATA_DIR: tmpdir() },
  ])
    assert.throws(() => remoteConfig(env));
  for (const key of Object.keys(settings))
    assert.throws(() =>
      remoteConfig({ ...settings, DESMOS_REMOTE_DATA_DIR: tmpdir(), [key]: undefined }),
    );
  assert.throws(() =>
    remoteConfig({
      ...settings,
      DESMOS_REMOTE_DATA_DIR: tmpdir(),
      DESMOS_OAUTH_AUDIENCE: 'https://other.test/mcp',
    }),
  );
  assert.throws(() => remoteConfig({}, ['--port', '65536']));
});

test('development listener is stateless, bounded, private and independent of stdio', async (t) => {
  const gateway = await startRemote(remoteConfig({ DESMOS_REMOTE_RPM: '1' }, ['--port', '0']));
  t.after(() => gateway.close());
  assert.match(gateway.origin, /^http:\/\/127\.0\.0\.1:/);
  const get = (route: string) => fetch(gateway.origin + route);
  assert.equal((await get('/health/ready')).status, 200);
  for (const path of ['/rpc', '/ws', '/pair', '/daemon.json', '/remote.sqlite'])
    assert.equal((await get(path)).status, 404);
  assert.equal(
    (await fetch(gateway.origin + '/mcp', { headers: { origin: 'https://other.example' } })).status,
    403,
  );
  const page = await (await get('/')).text();
  if (page.includes('<head>')) assert.match(page, /desmos-hosted/);
  const route = '/api/session';
  assert.equal((await get(route)).status, 200);
  const limit = await get(route);
  assert.equal(limit.status, 429);
  assert(limit.headers.get('retry-after'));
});

test(
  'hosted OAuth edge binds requests, resources and browser edits to the verified subject',
  { timeout: 30000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'desmos-edge-'));
    const config = {
      ...remoteConfig({ ...settings, DESMOS_REMOTE_DATA_DIR: dir }),
      port: 0,
      prewarm: false,
      maxWorkspaces: 1,
    };
    const user = (subject: string) => ({
      issuer: settings.DESMOS_OAUTH_ISSUER,
      subject,
      scopes: [...scopes],
    });
    // Only the authorization provider is simulated. JWT/PKCE tests exercise the actual verifier separately.
    const auth = {
      async verify(token: string) {
        if (token === 'invalid') throw new Error();
        if (token === 'no-read') return { ...user('a'), scopes: [] };
        if (token === 'reader') return { ...user('a'), scopes: ['graphs:read'] };
        return user(token);
      },
      async login(_req: unknown, res: import('node:http').ServerResponse) {
        res.writeHead(302, { location: '/login' }).end();
      },
      async callback() {
        throw new Error();
      },
      session(req: import('node:http').IncomingMessage) {
        return req.headers.cookie === 'test=a' ? { principal: user('a'), csrf: 'csrf-a' } : undefined;
      },
      async verifiedSession(req: import('node:http').IncomingMessage) {
        return this.session(req);
      },
      logout(_req: unknown, res: import('node:http').ServerResponse) {
        res.writeHead(204).end();
      },
      close() {},
    };
    let edge = await startRemote(config, auth);
    const clients: Client[] = [];
    t.after(async () => {
      await Promise.allSettled(clients.map((c) => c.close()));
      await edge.close();
      rmSync(dir, { force: true, recursive: true, maxRetries: 5 });
    });
    await assert.rejects(startRemote(config, auth), /already in use/);
    // Reproduce reverse proxy Host forwarding while using an isolated HTTP socket.
    const proxy: typeof fetch = async (url, init) => {
      const u = new URL(String(url));
      const addr = edge.address;
      assert(addr && typeof addr !== 'string');
      const h = new Headers(init?.headers);
      h.set('host', u.host);
      return new Promise<Response>((resolve, reject) => {
        const req = request(
          {
            host: '127.0.0.1',
            port: addr.port,
            path: u.pathname + u.search,
            method: init?.method ?? 'GET',
            headers: Object.fromEntries(h),
            signal: init?.signal ?? undefined,
          },
          (res) => {
            const data: Buffer[] = [];
            res.on('data', (c) => data.push(c));
            res.once('end', () =>
              resolve(
                new Response(data.length ? Buffer.concat(data) : null, {
                  status: res.statusCode,
                  headers: res.headers as Record<string, string>,
                }),
              ),
            );
          },
        );
        req.once('error', reject);
        req.end(init?.body);
      });
    };
    const route = (path: string, headers: Record<string, string> = {}, payload?: unknown) =>
      proxy(edge.origin + path, {
        headers,
        ...(payload ? { method: 'POST', body: JSON.stringify(payload) } : {}),
      });
    const connect = async (token: string) => {
      const client = new Client(
        { name: 'edge-test', version: '1' },
        { versionNegotiation: { mode: 'auto' } },
      );
      const transport = new StreamableHTTPClientTransport(new URL(edge.origin + '/mcp'), {
        fetch: proxy,
        requestInit: { headers: { authorization: 'Bearer ' + token } },
      });
      clients.push(client);
      await client.connect(transport);
      return client;
    };
    const missing = await route('/mcp');
    assert.equal(missing.status, 401);
    assert.match(missing.headers.get('www-authenticate')!, /oauth-protected-resource\/mcp/);
    const metadata = await (await route('/.well-known/oauth-protected-resource/mcp')).json();
    assert.equal(metadata.resource, settings.DESMOS_OAUTH_AUDIENCE);
    assert.equal((await route('/mcp', { authorization: 'Bearer invalid' })).status, 401);
    assert.equal((await route('/mcp', { authorization: 'Bearer no-read' })).status, 403);
    assert.equal((await route('/api/session', { authorization: 'Bearer a' })).status, 401);
    assert.equal((await route('/')).status, 302);
    const a = await connect('a'),
      b = await connect('b'),
      reader = await connect('reader');
    const tool = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
      const r = await client.callTool({ name, arguments: args });
      return r.structuredContent as Record<string, unknown>;
    };
    assert.equal((await a.listTools()).tools.length, 36);
    const created = await tool(a, 'create_session', { title: 'PrivateA' });
    const graphId = created.graphId;
    assert.equal(created.status, 'applied');
    assert.equal(created.url, edge.origin + '/session/' + graphId);
    assert.deepEqual((await tool(b, 'list_graphs')).graphs, []);
    const saved = await tool(a, 'save_snapshot', { graphId, label: 'private' });
    assert.equal(saved.status, 'applied');
    assert.equal((await tool(reader, 'get_graph', { graphId })).title, 'PrivateA');
    for (const name of ['save_graph', 'create_session', 'delete_graph']) {
      const denied = await route(
        '/mcp',
        {
          authorization: 'Bearer reader',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        { jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name, arguments: { graphId } } },
      );
      assert.equal(denied.status, 403);
      assert.match(
        denied.headers.get('www-authenticate')!,
        name === 'delete_graph' ? /graphs:delete/ : /graphs:write/,
      );
    }
    for (const [name, args] of Object.entries({
      get_graph: {},
      list_revisions: {},
      list_snapshots: {},
      export_graph: {},
      delete_graph: { expectedRevision: 0, confirm: true },
      batch_mutate: {
        operations: [{ op: 'set_expression', id: 'a', latex: 'a=2' }],
        expectedRevision: 0,
      },
    })) {
      const denied = await tool(b, name, { ...args, graphId });
      assert.equal(denied.code, 'GRAPH_NOT_FOUND', name);
      assert(!JSON.stringify(denied).includes('PrivateA'));
    }
    assert(!JSON.stringify(await b.listResources()).includes(String(graphId)));
    await assert.rejects(b.readResource({ uri: 'desmos://graphs/' + graphId }));
    const web = {
      cookie: 'test=a',
      origin: edge.origin,
      'content-type': 'application/json',
      'x-desmos-workspace': '1',
    };
    const pause = { name: 'pause_access', args: { graphId, paused: true } };
    assert.equal((await route('/api', web, pause)).status, 403);
    assert.equal((await route('/api', { ...web, 'x-csrf-token': 'csrf-a' }, pause)).status, 200);
    assert.equal(
      (await tool(a, 'save_snapshot', { graphId, label: 'after-pause' })).code,
      'UNAUTHORIZED',
    );
    assert.equal(
      (await tool(a, 'delete_graph', { graphId, expectedRevision: 0, confirm: true })).code,
      'UNAUTHORIZED',
    );
    await Promise.all(clients.splice(0).map((c) => c.close()));
    await edge.close();
    edge = await startRemote(config, auth);
    const again = await connect('a');
    assert.equal((await tool(again, 'get_graph', { graphId })).title, 'PrivateA');
    assert.deepEqual((await tool(await connect('b'), 'list_graphs')).graphs, []);
  },
);
