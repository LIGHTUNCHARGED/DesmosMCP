import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, before, describe, it } from 'node:test';
import {
  SignJWT,
  exportJWK,
  generateKeyPair,
  generateSecret,
  type CryptoKey,
  type JSONWebKeySet,
} from 'jose';
import { OAuth, type OAuthConfig } from '../src/oauth.js';

const ORIGIN = 'https://app.example.com';
const ISSUER = 'https://auth.example.com';
const AUDIENCE = 'https://app.example.com/mcp';
const JWKS_URI = 'https://auth.example.com/.well-known/jwks.json';
const INTROSPECTION_URI = 'https://auth.example.com/oauth/introspect';
const DISCOVERY_URI = 'https://auth.example.com/.well-known/openid-configuration';
const AUTH_ENDPOINT = 'https://auth.example.com/oauth/authorize';
const TOKEN_ENDPOINT = 'https://auth.example.com/oauth/token';
const CLIENT_ID = 'desmos-web-client';
const CLIENT_SECRET = 'test-client-secret-value';
const SESSION_COOKIE = '__Host-desmos_session';
const LOGIN_COOKIE = '__Host-desmos_login';
const GRAPH_UUID = '550E8400-E29B-41D4-A716-446655440000';

const realFetch = globalThis.fetch;
const instances: OAuth[] = [];

let rs256Key: { privateKey: CryptoKey; publicKey: CryptoKey; kid: string };
let otherRs256Key: { privateKey: CryptoKey; publicKey: CryptoKey };
let rs384Key: { privateKey: CryptoKey; publicKey: CryptoKey };
let es256Key: { privateKey: CryptoKey; publicKey: CryptoKey };
let hs256Secret: CryptoKey;
let jwksPayload: JSONWebKeySet;

function makeConfig(overrides: Partial<OAuthConfig> = {}): OAuthConfig {
  return {
    origin: ORIGIN,
    issuer: ISSUER,
    audience: AUDIENCE,
    jwksUri: JWKS_URI,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    ...overrides,
  };
}

function createOAuth(overrides: Partial<OAuthConfig> = {}): OAuth {
  const oauth = new OAuth(makeConfig(overrides));
  instances.push(oauth);
  return oauth;
}

function makeReq(opts: { method?: string; url?: string; cookie?: string } = {}): IncomingMessage {
  const headers: Record<string, string> = {};
  if (opts.cookie !== undefined) headers.cookie = opts.cookie;
  return {
    method: opts.method ?? 'GET',
    url: opts.url ?? '/',
    headers,
  } as IncomingMessage;
}

interface CapturedRes {
  res: ServerResponse;
  statusCode: number;
  headers: Record<string, string | string[]>;
  body: string;
}

function makeRes(): CapturedRes {
  const captured: CapturedRes = {
    res: undefined as unknown as ServerResponse,
    statusCode: 0,
    headers: {},
    body: '',
  };
  const mock = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(status: number, headers?: Record<string, string | string[] | number>) {
      captured.statusCode = status;
      mock.headersSent = true;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          captured.headers[k.toLowerCase()] = Array.isArray(v) ? v : String(v);
        }
      }
      return mock;
    },
    end(chunk?: Buffer | string) {
      if (chunk !== undefined) captured.body += chunk.toString();
      mock.writableEnded = true;
      return mock;
    },
    destroy() {
      mock.destroyed = true;
      return mock;
    },
  };
  captured.res = mock as unknown as ServerResponse;
  return captured;
}

function getSetCookies(res: CapturedRes): string[] {
  const header = res.headers['set-cookie'];
  if (!header) return [];
  return Array.isArray(header) ? header : [header];
}

function extractCookiePair(res: CapturedRes, name: string): string {
  const match = getSetCookies(res).find((entry) => entry.startsWith(`${name}=`));
  assert.ok(match, `Expected Set-Cookie for ${name}`);
  return match.split(';', 1)[0];
}

function assertSecureHostCookie(cookie: string, name: string): void {
  assert.ok(cookie.startsWith(`${name}=`), `Cookie must start with ${name}=`);
  assert.match(cookie, /;\s*HttpOnly(?:;|$)/);
  assert.match(cookie, /;\s*Secure(?:;|$)/);
  assert.match(cookie, /;\s*SameSite=Lax(?:;|$)/);
  assert.match(cookie, /;\s*Path=\/(?:;|$)/);
  assert.doesNotMatch(cookie, /;\s*Domain=/i);
}

function jsonResponse(body: unknown, status = 200, contentType = 'application/json'): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': contentType },
  });
}

function discoveryDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    issuer: ISSUER,
    authorization_endpoint: AUTH_ENDPOINT,
    token_endpoint: TOKEN_ENDPOINT,
    jwks_uri: JWKS_URI,
    response_types_supported: ['code'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    code_challenge_methods_supported: ['S256'],
    ...overrides,
  };
}

async function signAccessToken(
  claims: Record<string, unknown> = {},
  opts: {
    alg?: string;
    key?: CryptoKey | Uint8Array;
    typ?: string | null;
    kid?: string | null;
    extraHeader?: Record<string, unknown>;
  } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header: Record<string, unknown> = {
    alg: opts.alg ?? 'RS256',
    ...(opts.typ === null ? {} : { typ: opts.typ ?? 'at+jwt' }),
    ...(opts.kid === null ? {} : { kid: opts.kid ?? rs256Key.kid }),
    ...opts.extraHeader,
  };
  return new SignJWT({
    iss: ISSUER,
    aud: AUDIENCE,
    sub: 'user-123',
    nbf: now - 10,
    exp: now + 300,
    scope: 'graphs:read graphs:write graphs:read',
    ...claims,
  })
    .setProtectedHeader(header as { alg: string })
    .sign(opts.key ?? rs256Key.privateKey);
}

async function signIdToken(
  nonce: string,
  claims: Record<string, unknown> = {},
  opts: { key?: CryptoKey; typ?: string | null; kid?: string } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header: Record<string, unknown> = {
    alg: 'RS256',
    kid: opts.kid ?? rs256Key.kid,
    ...(opts.typ === null ? {} : { typ: opts.typ ?? 'JWT' }),
  };
  return new SignJWT({
    iss: ISSUER,
    aud: CLIENT_ID,
    sub: 'oidc-user-42',
    iat: now - 5,
    exp: now + 600,
    nonce,
    ...claims,
  })
    .setProtectedHeader(header as { alg: string })
    .sign(opts.key ?? rs256Key.privateKey);
}

function mockFetch(handler: (url: string, init?: RequestInit) => Promise<Response> | Response): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return handler(url, init);
  }) as typeof fetch;
}

function s256Challenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function formUrlEncode(value: string): string {
  return encodeURIComponent(value).replace(/(?:[-_.!~*'()]|%20)/g, (ch) =>
    ch === '%20' ? '+' : `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function basicAuthHeader(clientId: string, clientSecret: string): string {
  const encoded = Buffer.from(`${formUrlEncode(clientId)}:${formUrlEncode(clientSecret)}`).toString(
    'base64',
  );
  return `Basic ${encoded}`;
}

function setupOidcFetch(opts: {
  discovery?: Record<string, unknown>;
  tokenHandler?: (body: URLSearchParams, headers: Headers, lastNonce: string) => Promise<Response>;
  introspectionHandler?: (body: URLSearchParams, headers: Headers) => Promise<Response>;
  onExternalUrl?: (url: string) => void;
}) {
  const state = { lastNonce: '', tokenCalls: 0, jwksCalls: 0, introspectionCalls: 0 };
  mockFetch(async (url, init) => {
    const headers = new Headers(init?.headers);
    if (url === JWKS_URI) {
      state.jwksCalls += 1;
      return jsonResponse(jwksPayload);
    }
    if (url === DISCOVERY_URI) {
      return jsonResponse(opts.discovery ?? discoveryDoc());
    }
    if (url === TOKEN_ENDPOINT) {
      state.tokenCalls += 1;
      const body = new URLSearchParams(String(init?.body ?? ''));
      if (opts.tokenHandler) return opts.tokenHandler(body, headers, state.lastNonce);
      const idToken = await signIdToken(state.lastNonce);
      return jsonResponse({
        access_token: 'opaque-browser-token',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'openid graphs:read graphs:write',
        id_token: idToken,
      });
    }
    if (url === INTROSPECTION_URI && opts.introspectionHandler) {
      state.introspectionCalls += 1;
      const body = new URLSearchParams(String(init?.body ?? ''));
      return opts.introspectionHandler(body, headers);
    }
    opts.onExternalUrl?.(url);
    throw new Error(`Unexpected fetch URL: ${url}`);
  });
  return state;
}

async function runLogin(
  oauth: OAuth,
  returnPath: string,
  stateRef: { lastNonce: string },
): Promise<{ loginCookie: string; authUrl: URL; res: CapturedRes }> {
  const res = makeRes();
  await oauth.login(makeReq({ method: 'GET', url: '/login' }), res.res, returnPath);
  assert.equal(res.statusCode, 302);
  const authUrl = new URL(String(res.headers.location));
  stateRef.lastNonce = authUrl.searchParams.get('nonce') ?? '';
  const loginCookie = extractCookiePair(res, LOGIN_COOKIE);
  return { loginCookie, authUrl, res };
}

before(async () => {
  const [rs256, otherRs256, rs384, es256, oct] = await Promise.all([
    generateKeyPair('RS256', { modulusLength: 2048 }),
    generateKeyPair('RS256', { modulusLength: 2048 }),
    generateKeyPair('RS384', { modulusLength: 2048 }),
    generateKeyPair('ES256'),
    generateSecret('HS256'),
  ]);
  rs256Key = { ...rs256, kid: 'key-1' };
  otherRs256Key = otherRs256;
  rs384Key = rs384;
  es256Key = es256;
  hs256Secret = oct;
  const jwk = await exportJWK(rs256Key.publicKey);
  jwksPayload = { keys: [{ ...jwk, kid: rs256Key.kid, use: 'sig', alg: 'RS256' }] };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  while (instances.length > 0) {
    instances.pop()!.close();
  }
});

describe('OAuth config validation', () => {
  it('rejects insecure HTTP URLs, credentials, paths on origin, fragments, and empty fields', () => {
    const invalidConfigs: Array<Partial<OAuthConfig>> = [
      { origin: 'http://app.example.com' },
      { origin: 'https://app.example.com/subpath' },
      { origin: 'https://user:pass@app.example.com' },
      { origin: 'https://app.example.com?a=1' },
      { origin: 'https://app.example.com#frag' },
      { issuer: 'http://auth.example.com' },
      { issuer: 'https://auth.example.com?x=1' },
      { issuer: 'https://auth.example.com#frag' },
      { jwksUri: 'http://auth.example.com/.well-known/jwks.json' },
      { jwksUri: 'https://auth.example.com/.well-known/jwks.json#frag' },
      { introspectionUri: 'http://auth.example.com/oauth/introspect' },
      { introspectionUri: '' },
      { audience: '' },
      { audience: '  ' },
      { clientId: '' },
      { clientSecret: '' },
    ];
    for (const override of invalidConfigs) {
      assert.throws(() => new OAuth(makeConfig(override)), TypeError);
    }
  });
});

describe('OAuth access token verification', () => {
  it('verifies RS256 at+jwt and application/at+jwt tokens and deduplicates scopes', async () => {
    const fetchState = setupOidcFetch({});
    const oauth = createOAuth();

    const token1 = await signAccessToken();
    const p1 = await oauth.verify(token1);
    assert.deepEqual(p1, {
      issuer: ISSUER,
      subject: 'user-123',
      scopes: ['graphs:read', 'graphs:write'],
    });
    assert.equal(fetchState.jwksCalls, 1);

    const token2 = await signAccessToken(
      {
        aud: ['https://other.example.com', AUDIENCE],
        scope: undefined,
        scp: ['graphs:read', 'graphs:read'],
      },
      { typ: 'application/at+jwt' },
    );
    const p2 = await oauth.verify(token2);
    assert.deepEqual(p2, {
      issuer: ISSUER,
      subject: 'user-123',
      scopes: ['graphs:read'],
    });

    const tokenNoScope = await signAccessToken({ scope: undefined });
    const p3 = await oauth.verify(tokenNoScope);
    assert.deepEqual(p3.scopes, []);
    assert.deepEqual((await oauth.verify(await signAccessToken({ nbf: undefined }))).scopes, [
      'graphs:read',
      'graphs:write',
    ]);
    assert.equal(fetchState.jwksCalls, 1);
  });

  it('rejects ID tokens, wrong typ, wrong alg, wrong claims, malformed tokens, and untrusted JWKS headers', async () => {
    const externalHits: string[] = [];
    setupOidcFetch({ onExternalUrl: (u) => externalHits.push(u) });
    const oauth = createOAuth();
    const now = Math.floor(Date.now() / 1000);
    const otherJwk = await exportJWK(otherRs256Key.publicKey);

    const idToken = await signIdToken('n1');
    const badTokens = [
      '',
      'not-a-jwt',
      ` ${await signAccessToken()}`,
      'a'.repeat(16_385),
      idToken,
      await signAccessToken({}, { typ: 'JWT' }),
      await signAccessToken({}, { typ: null }),
      await signAccessToken({}, { typ: 'id_token' }),
      await signAccessToken({}, { alg: 'RS384', key: rs384Key.privateKey }),
      await signAccessToken({}, { alg: 'ES256', key: es256Key.privateKey }),
      await signAccessToken({}, { alg: 'HS256', key: hs256Secret }),
      await signAccessToken({}, { key: otherRs256Key.privateKey }),
      await signAccessToken(
        {},
        {
          key: otherRs256Key.privateKey,
          extraHeader: { jku: 'https://attacker.example/jwks.json', jwk: otherJwk },
        },
      ),
      await signAccessToken({ iss: `${ISSUER}/` }),
      await signAccessToken({ aud: CLIENT_ID }),
      await signAccessToken({ aud: [AUDIENCE, 123] }),
      await signAccessToken({ exp: now - 1 }),
      await signAccessToken({ exp: undefined }),
      await signAccessToken({ nbf: now + 60 }),
      await signAccessToken({ nbf: now + 10, exp: now + 5 }),
      await signAccessToken({ sub: '' }),
      await signAccessToken({ sub: '   ' }),
      await signAccessToken({ sub: 'user\n1' }),
      await signAccessToken({ sub: undefined }),
      await signAccessToken({ scope: ['graphs:read'] }),
      await signAccessToken({ scope: 'graphs:read bad"scope' }),
    ];

    for (const token of badTokens) {
      await assert.rejects(() => oauth.verify(token));
    }
    assert.deepEqual(externalHits, []);
  });

  it('fails closed when JWKS returns non-200 or redirect', async () => {
    mockFetch(
      () => new Response(null, { status: 302, headers: { location: 'https://evil.example/jwks' } }),
    );
    const oauth = createOAuth();
    const token = await signAccessToken();
    await assert.rejects(() => oauth.verify(token));
  });

  it('requires online introspection when configured and fails closed on revocation or errors', async () => {
    let mode: 'active' | 'inactive' | 'narrow' | 'sub-mismatch' | 'expired' | 'error' | 'redirect' =
      'active';
    const fetchState = setupOidcFetch({
      introspectionHandler: async (body, headers) => {
        assert.equal(headers.get('authorization'), basicAuthHeader(CLIENT_ID, CLIENT_SECRET));
        assert.equal(body.get('token_type_hint'), 'access_token');
        if (mode === 'error') return jsonResponse({ error: 'server_error' }, 500);
        if (mode === 'redirect') {
          return new Response(null, { status: 302, headers: { location: 'https://evil.example/i' } });
        }
        if (mode === 'inactive') return jsonResponse({ active: false });
        if (mode === 'narrow') {
          return jsonResponse({
            active: true,
            iss: ISSUER,
            sub: 'user-123',
            aud: AUDIENCE,
            token_type: 'Bearer',
            scope: 'graphs:read admin:all',
          });
        }
        if (mode === 'sub-mismatch') return jsonResponse({ active: true, sub: 'other-user' });
        if (mode === 'expired') {
          return jsonResponse({ active: true, exp: Math.floor(Date.now() / 1000) - 5 });
        }
        return jsonResponse({ active: true });
      },
    });
    const oauth = createOAuth({ introspectionUri: INTROSPECTION_URI });
    const token = await signAccessToken({ scope: 'graphs:read graphs:write' });

    const p1 = await oauth.verify(token);
    assert.deepEqual(p1.scopes, ['graphs:read', 'graphs:write']);

    mode = 'narrow';
    const p2 = await oauth.verify(token);
    assert.deepEqual(p2.scopes, ['graphs:read']);
    assert.equal(fetchState.introspectionCalls, 2);

    for (const badMode of ['inactive', 'sub-mismatch', 'expired', 'error', 'redirect'] as const) {
      mode = badMode;
      await assert.rejects(() => oauth.verify(token));
    }
    assert.equal(fetchState.introspectionCalls, 7);
  });
});

describe('OAuth browser OIDC login, sessions, and logout', () => {
  it('completes PKCE S256 login flow, sets __Host- cookies, protects against fixation, and logs out', async () => {
    let seenVerifier = '';
    const fetchState = setupOidcFetch({
      tokenHandler: async (body, headers, lastNonce) => {
        assert.equal(headers.get('authorization'), basicAuthHeader(CLIENT_ID, CLIENT_SECRET));
        assert.equal(body.get('grant_type'), 'authorization_code');
        assert.equal(body.get('redirect_uri'), `${ORIGIN}/auth/callback`);
        seenVerifier = body.get('code_verifier') ?? '';
        const idToken = await signIdToken(lastNonce);
        return jsonResponse({
          access_token: 'opaque-browser-token',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'openid graphs:read graphs:write',
          id_token: idToken,
        });
      },
    });
    const oauth = createOAuth();

    // First login with /session/<uuid> return path (case-normalized to lowercase).
    const login1 = await runLogin(oauth, `/session/${GRAPH_UUID}`, fetchState);
    assertSecureHostCookie(getSetCookies(login1.res)[0], LOGIN_COOKIE);
    assert.equal(login1.res.headers['cache-control'], 'no-store');
    assert.equal(login1.authUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(login1.authUrl.searchParams.get('redirect_uri'), `${ORIGIN}/auth/callback`);
    const state1 = login1.authUrl.searchParams.get('state')!;
    const challenge1 = login1.authUrl.searchParams.get('code_challenge')!;

    const cb1 = makeRes();
    await oauth.callback(
      makeReq({
        method: 'GET',
        url: `/auth/callback?code=code-1&state=${encodeURIComponent(state1)}`,
        cookie: login1.loginCookie,
      }),
      cb1.res,
    );
    assert.equal(cb1.statusCode, 302);
    assert.equal(cb1.headers.location, `/session/${GRAPH_UUID.toLowerCase()}`);
    assert.equal(s256Challenge(seenVerifier), challenge1);
    const cb1Cookies = getSetCookies(cb1);
    assert.ok(cb1Cookies.some((c) => c.startsWith(`${LOGIN_COOKIE}=;`) && c.includes('Max-Age=0')));
    const sessionCookie1 = extractCookiePair(cb1, SESSION_COOKIE);
    assertSecureHostCookie(
      cb1Cookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`))!,
      SESSION_COOKIE,
    );

    const session1 = oauth.session(makeReq({ cookie: sessionCookie1 }));
    assert.ok(session1);
    assert.deepEqual(session1.principal, {
      issuer: ISSUER,
      subject: 'oidc-user-42',
      scopes: ['openid', 'graphs:read', 'graphs:write'],
    });
    // Mutating returned scopes must not mutate stored session.
    session1.principal.scopes.push('admin');
    assert.deepEqual(oauth.session(makeReq({ cookie: sessionCookie1 }))?.principal.scopes, [
      'openid',
      'graphs:read',
      'graphs:write',
    ]);

    // Replaying the consumed callback must fail.
    const replay = makeRes();
    await oauth.callback(
      makeReq({
        method: 'GET',
        url: `/auth/callback?code=code-1&state=${encodeURIComponent(state1)}`,
        cookie: login1.loginCookie,
      }),
      replay.res,
    );
    assert.equal(replay.statusCode, 400);

    // Second login while holding session1 must rotate session ID & CSRF and invalidate session1.
    const login2 = await runLogin(oauth, '/', fetchState);
    const state2 = login2.authUrl.searchParams.get('state')!;
    const cb2 = makeRes();
    await oauth.callback(
      makeReq({
        method: 'GET',
        url: `/auth/callback?code=code-2&state=${encodeURIComponent(state2)}`,
        cookie: `${sessionCookie1}; ${login2.loginCookie}`,
      }),
      cb2.res,
    );
    assert.equal(cb2.statusCode, 302);
    assert.equal(cb2.headers.location, '/');
    const sessionCookie2 = extractCookiePair(cb2, SESSION_COOKIE);
    assert.notEqual(sessionCookie2, sessionCookie1);
    assert.equal(oauth.session(makeReq({ cookie: sessionCookie1 })), undefined);
    const session2 = oauth.session(makeReq({ cookie: sessionCookie2 }));
    assert.ok(session2);
    assert.notEqual(session2.csrf, session1.csrf);

    // Duplicate session cookie must be rejected.
    assert.equal(oauth.session(makeReq({ cookie: `${sessionCookie2}; ${sessionCookie2}` })), undefined);

    // Logout clears both cookies and invalidates the server-side session.
    const logoutRes = makeRes();
    oauth.logout(makeReq({ method: 'POST', url: '/logout', cookie: sessionCookie2 }), logoutRes.res);
    assert.equal(logoutRes.statusCode, 204);
    const logoutCookies = getSetCookies(logoutRes);
    assert.ok(logoutCookies.some((c) => c.startsWith(`${SESSION_COOKIE}=;`) && c.includes('Max-Age=0')));
    assert.ok(logoutCookies.some((c) => c.startsWith(`${LOGIN_COOKIE}=;`) && c.includes('Max-Age=0')));
    assert.equal(oauth.session(makeReq({ cookie: sessionCookie2 })), undefined);
  });

  it('sanitizes unsafe returnPath values to /', async () => {
    const fetchState = setupOidcFetch({});
    const oauth = createOAuth();
    const unsafePaths = [
      'https://evil.example/',
      '//evil.example/session',
      '/\\evil.example',
      '/session/not-a-uuid',
      `/session/${GRAPH_UUID}?next=https://evil.example`,
      `/session/${GRAPH_UUID}/extra`,
      `/session/${GRAPH_UUID}\r\nX-Injected: 1`,
      '/login',
      '',
    ];
    for (const unsafe of unsafePaths) {
      const login = await runLogin(oauth, unsafe, fetchState);
      const state = login.authUrl.searchParams.get('state')!;
      const cb = makeRes();
      await oauth.callback(
        makeReq({
          method: 'GET',
          url: `/auth/callback?code=c&state=${encodeURIComponent(state)}`,
          cookie: login.loginCookie,
        }),
        cb.res,
      );
      assert.equal(cb.statusCode, 302);
      assert.equal(cb.headers.location, '/');
    }
  });

  it('rejects callback state/nonce/signature/typ/issuer/method/url mismatches and missing PKCE discovery', async () => {
    let tokenMode: 'ok' | 'wrong-nonce' | 'wrong-key' | 'at-jwt' | 'expired' = 'ok';
    const fetchState = setupOidcFetch({
      tokenHandler: async (_body, _headers, lastNonce) => {
        const idToken =
          tokenMode === 'wrong-nonce'
            ? await signIdToken('different-nonce')
            : tokenMode === 'wrong-key'
              ? await signIdToken(lastNonce, {}, { key: otherRs256Key.privateKey })
              : tokenMode === 'at-jwt'
                ? await signIdToken(lastNonce, {}, { typ: 'at+jwt' })
                : tokenMode === 'expired'
                  ? await signIdToken(lastNonce, { exp: Math.floor(Date.now() / 1000) - 5 })
                  : await signIdToken(lastNonce);
        return jsonResponse({
          access_token: 'opaque',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'openid',
          id_token: idToken,
        });
      },
    });
    const oauth = createOAuth();

    // Non-GET callback -> 405.
    const postRes = makeRes();
    await oauth.callback(makeReq({ method: 'POST', url: '/auth/callback?code=a&state=b' }), postRes.res);
    assert.equal(postRes.statusCode, 405);

    // Protocol-relative callback URL -> 400.
    const protoRel = makeRes();
    await oauth.callback(
      makeReq({ method: 'GET', url: '//evil.example/auth/callback?code=a' }),
      protoRel.res,
    );
    assert.equal(protoRel.statusCode, 400);

    // Wrong state -> 400.
    const badStateLogin = await runLogin(oauth, '/', fetchState);
    const badStateCb = makeRes();
    await oauth.callback(
      makeReq({
        method: 'GET',
        url: '/auth/callback?code=c&state=wrong',
        cookie: badStateLogin.loginCookie,
      }),
      badStateCb.res,
    );
    assert.equal(badStateCb.statusCode, 400);

    // Duplicate login cookie -> 400.
    const dupLogin = await runLogin(oauth, '/', fetchState);
    const dupCb = makeRes();
    await oauth.callback(
      makeReq({
        method: 'GET',
        url: `/auth/callback?code=c&state=${dupLogin.authUrl.searchParams.get('state')}`,
        cookie: `${dupLogin.loginCookie}; ${dupLogin.loginCookie}`,
      }),
      dupCb.res,
    );
    assert.equal(dupCb.statusCode, 400);

    for (const mode of ['wrong-nonce', 'wrong-key', 'at-jwt', 'expired'] as const) {
      tokenMode = mode;
      const login = await runLogin(oauth, '/', fetchState);
      const cb = makeRes();
      await oauth.callback(
        makeReq({
          method: 'GET',
          url: `/auth/callback?code=c&state=${encodeURIComponent(login.authUrl.searchParams.get('state')!)}`,
          cookie: login.loginCookie,
        }),
        cb.res,
      );
      assert.equal(cb.statusCode, 401, `Expected 401 for ${mode}`);
    }

    // Discovery without S256 PKCE support -> 502.
    setupOidcFetch({ discovery: discoveryDoc({ code_challenge_methods_supported: ['plain'] }) });
    const noPkce = createOAuth();
    const noPkceRes = makeRes();
    await noPkce.login(makeReq({ url: '/login' }), noPkceRes.res, '/');
    assert.equal(noPkceRes.statusCode, 502);

    // Discovery with issuer trailing-slash mismatch -> 502.
    setupOidcFetch({ discovery: discoveryDoc({ issuer: `${ISSUER}/` }) });
    const badIss = createOAuth();
    const badIssRes = makeRes();
    await badIss.login(makeReq({ url: '/login' }), badIssRes.res, '/');
    assert.equal(badIssRes.statusCode, 502);
  });

  it('expires sessions, bounds sessions and pending logins, and cleans up on close()', async (t) => {
    const oauth = createOAuth();

    // Short expires_in caps session lifetime.
    const nowMs = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: nowMs });
    const shortState = setupOidcFetch({
      tokenHandler: async (_b, _h, lastNonce) => {
        const idToken = await signIdToken(lastNonce, { exp: Math.floor(nowMs / 1000) + 120 });
        return jsonResponse({
          access_token: 'opaque',
          token_type: 'Bearer',
          expires_in: 60,
          scope: 'openid',
          id_token: idToken,
        });
      },
    });
    const shortLogin = await runLogin(oauth, '/', shortState);
    const shortCb = makeRes();
    await oauth.callback(
      makeReq({
        method: 'GET',
        url: `/auth/callback?code=c&state=${encodeURIComponent(shortLogin.authUrl.searchParams.get('state')!)}`,
        cookie: shortLogin.loginCookie,
      }),
      shortCb.res,
    );
    assert.equal(shortCb.statusCode, 302);
    const shortCookie = extractCookiePair(shortCb, SESSION_COOKIE);
    assert.ok(oauth.session(makeReq({ cookie: shortCookie })));
    t.mock.timers.tick(61_000);
    assert.equal(oauth.session(makeReq({ cookie: shortCookie })), undefined);
    t.mock.timers.reset();

    // Sessions are bounded to 1024 (oldest evicted).
    const boundState = setupOidcFetch({});
    const boundOauth = createOAuth();
    let firstCookie = '';
    let lastCookie = '';
    for (let i = 0; i < 1025; i++) {
      const login = await runLogin(boundOauth, '/', boundState);
      const cb = makeRes();
      await boundOauth.callback(
        makeReq({
          method: 'GET',
          url: `/auth/callback?code=c-${i}&state=${encodeURIComponent(login.authUrl.searchParams.get('state')!)}`,
          cookie: login.loginCookie,
        }),
        cb.res,
      );
      const cookie = extractCookiePair(cb, SESSION_COOKIE);
      if (i === 0) firstCookie = cookie;
      lastCookie = cookie;
    }
    assert.equal(boundOauth.session(makeReq({ cookie: firstCookie })), undefined);
    assert.ok(boundOauth.session(makeReq({ cookie: lastCookie })));

    // Pending logins are bounded to 1024 (1025th rejected with 503).
    const pendingOauth = createOAuth();
    for (let i = 0; i < 1024; i++) {
      const r = makeRes();
      await pendingOauth.login(makeReq({ url: '/login' }), r.res, '/');
      assert.equal(r.statusCode, 302);
    }
    const overflow = makeRes();
    await pendingOauth.login(makeReq({ url: '/login' }), overflow.res, '/');
    assert.equal(overflow.statusCode, 503);

    // close() is idempotent, clears sessions, and rejects subsequent verify/login/callback.
    boundOauth.close();
    boundOauth.close();
    assert.equal(boundOauth.session(makeReq({ cookie: lastCookie })), undefined);
    await assert.rejects(() => boundOauth.verify('a.b.c'));
    const closedLogin = makeRes();
    await boundOauth.login(makeReq({ url: '/login' }), closedLogin.res, '/');
    assert.equal(closedLogin.statusCode, 503);
    const closedCb = makeRes();
    await boundOauth.callback(makeReq({ url: '/auth/callback?code=x&state=y' }), closedCb.res);
    assert.equal(closedCb.statusCode, 503);
  });
});

describe('OAuth verifiedSession introspection and revocation', () => {
  async function loginBrowser(
    oauth: OAuth,
    stateRef: { lastNonce: string },
    cookie?: string,
  ): Promise<string> {
    const login = await runLogin(oauth, '/', stateRef);
    const state = login.authUrl.searchParams.get('state')!;
    const cb = makeRes();
    await oauth.callback(
      makeReq({
        method: 'GET',
        url: `/auth/callback?code=code-1&state=${encodeURIComponent(state)}`,
        cookie: cookie ? `${cookie}; ${login.loginCookie}` : login.loginCookie,
      }),
      cb.res,
    );
    assert.equal(cb.statusCode, 302);
    return extractCookiePair(cb, SESSION_COOKIE);
  }

  it('matches synchronous session() without calling introspection when unconfigured', async () => {
    const fetchState = setupOidcFetch({});
    const oauth = createOAuth();
    const sessionCookie = await loginBrowser(oauth, fetchState);

    const sync = oauth.session(makeReq({ cookie: sessionCookie }));
    const verified = await oauth.verifiedSession(makeReq({ cookie: sessionCookie }));
    assert.deepEqual(verified, sync);
    assert.deepEqual(Object.keys(verified!).sort(), ['csrf', 'principal']);
    assert.equal(fetchState.introspectionCalls, 0);

    // Mutating returned scopes does not affect stored session.
    verified!.principal.scopes.push('admin:all');
    assert.deepEqual(
      (await oauth.verifiedSession(makeReq({ cookie: sessionCookie })))?.principal.scopes,
      ['openid', 'graphs:read', 'graphs:write'],
    );
  });

  it('verifies opaque browser tokens with OIDC client audience, binds subject, prevents broadening, and keeps tokens private', async (t) => {
    const opaqueToken = 'opaque-browser-secret-token-xyz';
    let responseFactory: () => Response = () =>
      jsonResponse({
        active: true,
        iss: ISSUER,
        sub: 'oidc-user-42',
        client_id: CLIENT_ID,
        aud: [CLIENT_ID, 'https://other.example.com'],
        token_type: 'Bearer',
        scope: 'openid graphs:read graphs:write graphs:delete admin:all',
      });
    const fetchState = setupOidcFetch({
      tokenHandler: async (_body, _headers, lastNonce) =>
        jsonResponse({
          access_token: opaqueToken,
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'openid graphs:read graphs:write',
          id_token: await signIdToken(lastNonce),
        }),
      introspectionHandler: async (body, headers) => {
        assert.equal(headers.get('authorization'), basicAuthHeader(CLIENT_ID, CLIENT_SECRET));
        assert.equal(body.get('token_type_hint'), 'access_token');
        assert.equal(body.get('token'), opaqueToken);
        return responseFactory();
      },
    });
    const oauth = createOAuth({ introspectionUri: INTROSPECTION_URI });
    const sessionCookie = await loginBrowser(oauth, fetchState);

    const verified = await oauth.verifiedSession(makeReq({ cookie: sessionCookie }));
    assert.ok(verified);
    assert.deepEqual(Object.keys(verified).sort(), ['csrf', 'principal']);
    assert.equal(JSON.stringify(verified).includes(opaqueToken), false);
    assert.equal(sessionCookie.includes(opaqueToken), false);
    assert.deepEqual(verified.principal, {
      issuer: ISSUER,
      subject: 'oidc-user-42',
      scopes: ['openid', 'graphs:read', 'graphs:write'],
    });
    assert.equal(fetchState.introspectionCalls, 1);

    // Narrowing persists and never re-broadens on a later response.
    responseFactory = () =>
      jsonResponse({ active: true, sub: 'oidc-user-42', scope: 'openid graphs:read' });
    const narrowed = await oauth.verifiedSession(makeReq({ cookie: sessionCookie }));
    assert.deepEqual(narrowed?.principal.scopes, ['openid', 'graphs:read']);
    responseFactory = () =>
      jsonResponse({
        active: true,
        sub: 'oidc-user-42',
        scope: 'openid graphs:read graphs:write',
      });
    const stillNarrow = await oauth.verifiedSession(makeReq({ cookie: sessionCookie }));
    assert.deepEqual(stillNarrow?.principal.scopes, ['openid', 'graphs:read']);

    // Bearer verify() still enforces MCP AUDIENCE (not CLIENT_ID).
    const mcpToken = await signAccessToken({ sub: 'oidc-user-42', aud: AUDIENCE });
    responseFactory = () => jsonResponse({ active: true, sub: 'oidc-user-42', aud: CLIENT_ID });
    await assert.rejects(() => oauth.verify(mcpToken));

    // Earlier introspection exp clamps session expiry.
    const nowMs = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: nowMs });
    responseFactory = () =>
      jsonResponse({
        active: true,
        sub: 'oidc-user-42',
        exp: Math.floor(nowMs / 1000) + 30,
      });
    assert.ok(await oauth.verifiedSession(makeReq({ cookie: sessionCookie })));
    t.mock.timers.tick(31_000);
    const beforeCalls = fetchState.introspectionCalls;
    assert.equal(await oauth.verifiedSession(makeReq({ cookie: sessionCookie })), undefined);
    assert.equal(fetchState.introspectionCalls, beforeCalls);
    t.mock.timers.reset();
  });

  it('rejects unusable browser access tokens during callback when introspection is enabled', async () => {
    const badTokens = [
      { access_token: '', token_type: 'Bearer' },
      { access_token: 'bad token', token_type: 'Bearer' },
      { access_token: 'bad\ntoken', token_type: 'Bearer' },
      { access_token: 'a'.repeat(16_385), token_type: 'Bearer' },
      { access_token: 'opaque-token', token_type: 'DPoP' },
    ];
    let current = badTokens[0];
    const fetchState = setupOidcFetch({
      tokenHandler: async (_b, _h, lastNonce) =>
        jsonResponse({
          ...current,
          expires_in: 3600,
          scope: 'openid graphs:read',
          id_token: await signIdToken(lastNonce),
        }),
    });
    const oauth = createOAuth({ introspectionUri: INTROSPECTION_URI });

    for (const token of badTokens) {
      current = token;
      const login = await runLogin(oauth, '/', fetchState);
      const cb = makeRes();
      await oauth.callback(
        makeReq({
          method: 'GET',
          url: `/auth/callback?code=c&state=${encodeURIComponent(login.authUrl.searchParams.get('state')!)}`,
          cookie: login.loginCookie,
        }),
        cb.res,
      );
      assert.equal(cb.statusCode, 401);
      assert.ok(
        getSetCookies(cb).some((c) => c.startsWith(`${LOGIN_COOKIE}=;`) && c.includes('Max-Age=0')),
      );
    }
  });

  it('deletes session on revocation or claim mismatches and fails closed on transient errors', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    let responseFactory: () => Response = () => jsonResponse({ active: true, sub: 'oidc-user-42' });
    const fetchState = setupOidcFetch({
      introspectionHandler: async () => responseFactory(),
    });
    const oauth = createOAuth({ introspectionUri: INTROSPECTION_URI });

    // Transient provider failures fail closed without permanently deleting the session.
    const resilientCookie = await loginBrowser(oauth, fetchState);
    for (const failure of [
      () => jsonResponse({ error: 'server_error' }, 500),
      () => new Response(null, { status: 302, headers: { location: 'https://evil.example/i' } }),
      () => {
        throw new Error('network down');
      },
    ]) {
      responseFactory = failure;
      assert.equal(await oauth.verifiedSession(makeReq({ cookie: resilientCookie })), undefined);
    }
    responseFactory = () => jsonResponse({ active: true, sub: 'oidc-user-42' });
    assert.ok(await oauth.verifiedSession(makeReq({ cookie: resilientCookie })));

    // Revocation and claim mismatches reject and permanently delete the session.
    const invalidResponses: Array<[string, Record<string, unknown>]> = [
      ['inactive', { active: false, sub: 'oidc-user-42' }],
      ['missing sub', { active: true }],
      ['wrong sub', { active: true, sub: 'other-user' }],
      ['wrong issuer', { active: true, sub: 'oidc-user-42', iss: `${ISSUER}/` }],
      ['MCP audience mismatch', { active: true, sub: 'oidc-user-42', aud: AUDIENCE }],
      ['other audience mismatch', { active: true, sub: 'oidc-user-42', aud: 'https://other.example' }],
      ['client_id mismatch', { active: true, sub: 'oidc-user-42', client_id: 'other-client' }],
      ['token_type mismatch', { active: true, sub: 'oidc-user-42', token_type: 'DPoP' }],
      ['expired exp', { active: true, sub: 'oidc-user-42', exp: nowSeconds - 10 }],
      ['future nbf', { active: true, sub: 'oidc-user-42', nbf: nowSeconds + 60 }],
      ['invalid scope', { active: true, sub: 'oidc-user-42', scope: 'graphs:read bad"scope' }],
    ];
    for (const [label, body] of invalidResponses) {
      const sessionCookie = await loginBrowser(oauth, fetchState);
      responseFactory = () => jsonResponse(body);
      assert.equal(
        await oauth.verifiedSession(makeReq({ cookie: sessionCookie })),
        undefined,
        `Expected rejection for ${label}`,
      );
      assert.equal(oauth.session(makeReq({ cookie: sessionCookie })), undefined, label);
      const callsBefore = fetchState.introspectionCalls;
      assert.equal(await oauth.verifiedSession(makeReq({ cookie: sessionCookie })), undefined, label);
      assert.equal(fetchState.introspectionCalls, callsBefore, `No re-introspect for ${label}`);
    }
  });

  it('coalesces concurrent introspection calls and handles concurrent logout, rotation, and close', async () => {
    let release!: (res: Response) => void;
    let waitForStart!: () => void;
    let started = new Promise<void>((resolve) => {
      waitForStart = resolve;
    });
    const fetchState = setupOidcFetch({
      tokenHandler: async (_b, _h, lastNonce) =>
        jsonResponse({
          access_token: `tok-${Math.random()}`,
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'openid graphs:read',
          id_token: await signIdToken(lastNonce),
        }),
      introspectionHandler: () =>
        new Promise<Response>((resolve) => {
          release = resolve;
          waitForStart();
        }),
    });
    const oauth = createOAuth({ introspectionUri: INTROSPECTION_URI });
    const resetStart = () => {
      started = new Promise<void>((resolve) => {
        waitForStart = resolve;
      });
    };

    // Stampede: 5 concurrent calls share 1 introspection request.
    const stampedeCookie = await loginBrowser(oauth, fetchState);
    const burst = Promise.all(
      Array.from({ length: 5 }, () => oauth.verifiedSession(makeReq({ cookie: stampedeCookie }))),
    );
    await started;
    assert.equal(fetchState.introspectionCalls, 1);
    release(jsonResponse({ active: true, sub: 'oidc-user-42', aud: CLIENT_ID }));
    const results = await burst;
    assert.ok(results.every((r) => r?.principal.subject === 'oidc-user-42'));

    // Concurrent logout during in-flight introspection prevents session resurrection.
    resetStart();
    const logoutCall = oauth.verifiedSession(makeReq({ cookie: stampedeCookie }));
    await started;
    assert.equal(fetchState.introspectionCalls, 2);
    const logoutRes = makeRes();
    oauth.logout(makeReq({ method: 'POST', url: '/logout', cookie: stampedeCookie }), logoutRes.res);
    assert.equal(logoutRes.statusCode, 204);
    release(jsonResponse({ active: true, sub: 'oidc-user-42' }));
    assert.equal(await logoutCall, undefined);
    assert.equal(oauth.session(makeReq({ cookie: stampedeCookie })), undefined);
    assert.equal(await oauth.verifiedSession(makeReq({ cookie: stampedeCookie })), undefined);
    assert.equal(fetchState.introspectionCalls, 2);

    // Concurrent session rotation invalidates the old session without touching the new one.
    resetStart();
    const oldCookie = await loginBrowser(oauth, fetchState);
    const oldCall = oauth.verifiedSession(makeReq({ cookie: oldCookie }));
    await started;
    const newCookie = await loginBrowser(oauth, fetchState, oldCookie);
    release(jsonResponse({ active: false }));
    assert.equal(await oldCall, undefined);
    assert.ok(oauth.session(makeReq({ cookie: newCookie })));

    // Concurrent close() during in-flight introspection fails closed cleanly.
    resetStart();
    const closeCall = oauth.verifiedSession(makeReq({ cookie: newCookie }));
    await started;
    oauth.close();
    release(jsonResponse({ active: true, sub: 'oidc-user-42' }));
    assert.equal(await closeCall, undefined);
  });
});
