import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey } from 'jose';
import { remoteConfig } from '../src/remote-config.js';
import { startRemote } from '../src/remote.js';

const ORIGIN = 'https://mcp.example.test';
const ISSUER = 'https://issuer.example.test';
const AUD = `${ORIGIN}/mcp`;
const JWKS = `${ISSUER}/.well-known/jwks.json`;
const CLIENT_ID = 'viewer-client';
const FULL = 'graphs:read graphs:write graphs:delete';
const urlOf = (i: string | URL | Request) =>
  typeof i === 'string' ? i : i instanceof URL ? i.href : i.url;
const cookie = (r: Response, name: string) => {
  const m = r.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  assert.ok(m, `missing ${name}`);
  return m.split(';', 1)[0];
};
const s256 = (v: string) => createHash('sha256').update(v).digest('base64url');
const bodyJson = async (r: Response) => (await r.json()) as Record<string, unknown>;

test(
  'hosted OAuth links browser and MCP identities, enforces revocation and redacts logs',
  { timeout: 30000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'desmos-auth-'));
    const logs: string[] = [];
    t.mock.method(console, 'error', (...args: unknown[]) => logs.push(args.join(' ')));
    const revoked = new Set<string>();
    let offline = false;
    const realFetch = globalThis.fetch;
    const [k1, k2] = await Promise.all([generateKeyPair('RS256'), generateKeyPair('RS256')]);
    const jwks = { keys: [{ ...(await exportJWK(k1.publicKey)), kid: 'k1', use: 'sig', alg: 'RS256' }] };
    const sign = (claims: Record<string, unknown>, typ = 'at+jwt', key: CryptoKey = k1.privateKey) => {
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT({ iss: ISSUER, iat: now - 5, nbf: now - 5, exp: now + 300, ...claims })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1', typ })
        .sign(key);
    };
    let sub = 'alice';
    let challenge = '';
    let nonce = '';
    let badNonce: string | undefined;
    let pkceOk = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = urlOf(input);
      if (url === JWKS) return Response.json(jwks);
      if (url === ISSUER + '/introspect') {
        if (offline) return new Response(null, { status: 503 });
        const token = new URLSearchParams(String(init?.body)).get('token');
        assert(token);
        if (revoked.has(token)) return Response.json({ active: false });
        return Response.json(
          token.startsWith('browser_')
            ? {
                active: true,
                client_id: CLIENT_ID,
                sub: token.slice('browser_'.length),
                aud: CLIENT_ID,
                scope: FULL,
              }
            : { active: true, aud: AUD },
        );
      }
      if (url === `${ISSUER}/.well-known/openid-configuration`)
        return Response.json({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
          jwks_uri: JWKS,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          code_challenge_methods_supported: ['S256'],
        });
      if (url === `${ISSUER}/token`) {
        const b = new URLSearchParams(String(init?.body ?? ''));
        assert.equal(b.get('redirect_uri'), `${ORIGIN}/auth/callback`);
        assert.equal(s256(b.get('code_verifier') ?? ''), challenge);
        pkceOk++;
        const id_token = await sign({ aud: CLIENT_ID, sub, nonce: badNonce ?? nonce }, 'JWT');
        return Response.json({
          access_token: 'browser_' + sub,
          token_type: 'Bearer',
          expires_in: 300,
          scope: `openid ${FULL}`,
          id_token,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const cfg = remoteConfig({
      DESMOS_REMOTE_MODE: 'hosted',
      DESMOS_PUBLIC_ORIGIN: ORIGIN,
      DESMOS_OAUTH_AUDIENCE: AUD,
      DESMOS_OAUTH_ISSUER: ISSUER,
      DESMOS_OAUTH_JWKS_URI: JWKS,
      DESMOS_OAUTH_INTROSPECTION_URI: ISSUER + '/introspect',
      DESMOS_OAUTH_CLIENT_ID: CLIENT_ID,
      DESMOS_OAUTH_CLIENT_SECRET: 'fixture-secret',
      DESMOS_API_KEY: 'fixture',
      DESMOS_HOSTING_APPROVED: 'yes',
      DESMOS_REMOTE_DATA_DIR: dir,
    });
    const gateway = await startRemote({ ...cfg, port: 0, prewarm: false, maxWorkspaces: 2 });
    const clients: Client[] = [];
    t.after(async () => {
      await Promise.allSettled(clients.map((c) => c.close()));
      await gateway.close();
      globalThis.fetch = realFetch;
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });
    const addr = gateway.address;
    assert(addr && typeof addr !== 'string');
    const proxy: typeof fetch = (input, init) => {
      const u = new URL(urlOf(input));
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      headers.host = u.host;
      return new Promise((resolve, reject) => {
        const req = request(
          {
            host: '127.0.0.1',
            port: addr.port,
            path: u.pathname + u.search,
            method: init?.method ?? 'GET',
            headers,
            signal: init?.signal ?? undefined,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.once('end', () => {
              const out = new Headers();
              for (let i = 0; i < res.rawHeaders.length; i += 2)
                out.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
              resolve(
                new Response(chunks.length ? Buffer.concat(chunks) : null, {
                  status: res.statusCode,
                  headers: out,
                }),
              );
            });
          },
        );
        req.once('error', reject);
        req.end(init?.body);
      });
    };
    const hit = (path: string, headers: Record<string, string> = {}, body?: unknown) =>
      proxy(ORIGIN + path, {
        headers,
        ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}),
      });
    const connect = async (token: string) => {
      const c = new Client({ name: 'auth-int', version: '1' }, { versionNegotiation: { mode: 'auto' } });
      clients.push(c);
      await c.connect(
        new StreamableHTTPClientTransport(new URL(AUD), {
          fetch: proxy,
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }),
      );
      return c;
    };
    const tool = async (c: Client, name: string, args: Record<string, unknown> = {}) =>
      (await c.callTool({ name, arguments: args })).structuredContent as Record<string, unknown>;
    const begin = async () => {
      const r = await hit('/login');
      assert.equal(r.status, 302);
      const u = new URL(r.headers.get('location')!);
      assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
      challenge = u.searchParams.get('code_challenge')!;
      nonce = u.searchParams.get('nonce')!;
      return { login: cookie(r, '__Host-desmos_login'), state: u.searchParams.get('state')! };
    };
    const login = async (who: string) => {
      sub = who;
      badNonce = undefined;
      const { login, state } = await begin();
      const cb = await hit(`/auth/callback?code=c-${who}&state=${encodeURIComponent(state)}`, {
        cookie: login,
      });
      assert.equal(cb.status, 302);
      const sess = cookie(cb, '__Host-desmos_session');
      const s = await hit('/api/session', { cookie: sess });
      assert.equal(s.status, 200);
      return { cookie: sess, csrf: String((await bodyJson(s)).csrf) };
    };
    const web = (
      s: { cookie: string; csrf?: string },
      name: string,
      args: object = {},
      origin = ORIGIN,
    ) =>
      hit(
        '/api',
        {
          cookie: s.cookie,
          origin,
          'content-type': 'application/json',
          'x-desmos-workspace': '1',
          ...(s.csrf ? { 'x-csrf-token': s.csrf } : {}),
        },
        { name, args },
      );

    // Missing, invalid (wrong key / ID token), and empty-scope bearers on /mcp.
    const miss = await hit('/mcp');
    assert.equal(miss.status, 401);
    assert.match(miss.headers.get('www-authenticate')!, /oauth-protected-resource\/mcp/);
    for (const bad of [
      await sign({ aud: AUD, sub: 'alice', scope: 'graphs:read' }, 'at+jwt', k2.privateKey),
      await sign({ aud: CLIENT_ID, sub: 'alice', nonce: 'n' }, 'JWT'),
    ]) {
      const r = await hit('/mcp', { authorization: `Bearer ${bad}` });
      assert.equal(r.status, 401);
      assert.match(r.headers.get('www-authenticate')!, /invalid_token/);
    }
    const none = await hit('/mcp', {
      authorization: `Bearer ${await sign({ aud: AUD, sub: 'alice' })}`,
    });
    assert.equal(none.status, 403);
    assert.match(none.headers.get('www-authenticate')!, /graphs:read/);

    // OIDC state and nonce mismatches rejected via /login and /auth/callback.
    const s1 = await begin();
    assert.equal((await hit('/auth/callback?code=c&state=bad', { cookie: s1.login })).status, 400);
    const s2 = await begin();
    badNonce = 'wrong-nonce';
    assert.equal(
      (await hit(`/auth/callback?code=c&state=${encodeURIComponent(s2.state)}`, { cookie: s2.login }))
        .status,
      401,
    );

    // Real MCP HTTP clients and write/delete scope denial.
    const ro = await sign({ aud: AUD, sub: 'alice', scope: 'graphs:read' });
    const [alice, reader, bob] = await Promise.all([
      connect(await sign({ aud: AUD, sub: 'alice', scope: FULL })),
      connect(ro),
      connect(await sign({ aud: AUD, sub: 'bob', scope: FULL })),
    ]);
    const created = await tool(alice, 'create_session', { title: 'AliceGraph' });
    const graphId = String(created.graphId);
    assert.equal(created.status, 'applied');
    assert.equal((await tool(reader, 'get_graph', { graphId })).title, 'AliceGraph');
    for (const [name, re] of [
      ['create_session', /graphs:write/],
      ['delete_graph', /graphs:delete/],
    ] as const) {
      const r = await hit(
        '/mcp',
        {
          authorization: `Bearer ${ro}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { graphId } } },
      );
      assert.equal(r.status, 403);
      assert.match(r.headers.get('www-authenticate')!, re);
    }

    // Browser cookie session, CSRF, cross-surface identity mapping, isolation, logout.
    assert.equal((await hit('/api/session')).status, 401);
    assert.equal((await hit('/api/session', { authorization: `Bearer ${ro}` })).status, 401);
    const [aliceWeb, bobWeb] = [await login('alice'), await login('bob')];
    assert.equal(pkceOk, 3);
    assert.equal((await web({ cookie: aliceWeb.cookie }, 'list_graphs')).status, 403);
    assert.equal((await web(aliceWeb, 'list_graphs', {}, 'https://evil.example')).status, 403);
    assert.equal(
      ((await bodyJson(await web(aliceWeb, 'list_graphs'))).graphs as { graphId: string }[])[0]?.graphId,
      graphId,
    );
    assert.equal((await web(aliceWeb, 'pause_access', { graphId, paused: true })).status, 200);
    assert.equal(
      (await tool(alice, 'save_snapshot', { graphId, label: 'blocked' })).code,
      'UNAUTHORIZED',
    );
    assert.deepEqual((await tool(bob, 'list_graphs')).graphs, []);
    const bobGet = await tool(bob, 'get_graph', { graphId });
    assert.equal(bobGet.code, 'GRAPH_NOT_FOUND');
    assert(!JSON.stringify(bobGet).includes('AliceGraph'));
    assert(!JSON.stringify(await bob.listResources()).includes(graphId));
    await assert.rejects(bob.readResource({ uri: `desmos://graphs/${graphId}` }));
    assert.deepEqual((await bodyJson(await web(bobWeb, 'list_graphs'))).graphs, []);
    assert.equal((await bodyJson(await web(bobWeb, 'get_graph', { graphId }))).code, 'GRAPH_NOT_FOUND');
    assert.equal((await hit(`/session/${graphId}`, { cookie: bobWeb.cookie })).status, 404);
    assert.equal((await hit('/logout', { cookie: aliceWeb.cookie, origin: ORIGIN }, {})).status, 403);
    offline = true;
    const interrupted = await web(bobWeb, 'list_graphs');
    assert.equal(interrupted.status, 503);
    assert.equal(interrupted.headers.get('retry-after'), '5');
    assert.equal((await hit('/', { cookie: bobWeb.cookie })).status, 503);
    assert.equal(
      (
        await hit(
          '/logout',
          { cookie: aliceWeb.cookie, origin: ORIGIN, 'x-csrf-token': aliceWeb.csrf },
          {},
        )
      ).status,
      204,
    );
    assert.equal((await hit('/api/session', { cookie: aliceWeb.cookie })).status, 401);
    assert.equal((await web(aliceWeb, 'list_graphs')).status, 401);
    offline = false;
    assert.equal((await web(bobWeb, 'list_graphs')).status, 200);
    revoked.add(ro);
    revoked.add('browser_bob');
    assert.equal((await hit('/mcp', { authorization: 'Bearer ' + ro })).status, 401);
    assert.equal((await web(bobWeb, 'list_graphs')).status, 401);
    revoked.clear();
    assert.equal((await hit('/api/session', { cookie: bobWeb.cookie })).status, 401);

    const records = logs.map((line) => JSON.parse(line));
    const creation = records.find((r) => r.tool === 'create_session' && r.outcome === 'applied');
    assert.equal(creation?.method, 'tools/call');
    assert.match(creation.workspace, /^[a-f0-9]{20}$/);
    const paused = records.find((r) => r.method === 'viewer' && r.tool === 'pause_access');
    assert.equal(paused?.workspace, creation.workspace);
    const foreign = records.find((r) => r.tool === 'get_graph' && r.outcome === 'GRAPH_NOT_FOUND');
    assert(foreign?.workspace && foreign.workspace !== creation.workspace);
    for (const secret of [
      graphId,
      ro,
      aliceWeb.csrf,
      aliceWeb.cookie,
      nonce,
      ISSUER,
      'browser_bob',
      'AliceGraph',
      'fixture-secret',
      'blocked',
    ]) {
      assert(!logs.join('\n').includes(secret), 'private value in operational logs');
    }
  },
);
