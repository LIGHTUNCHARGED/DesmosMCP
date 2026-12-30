import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import * as oidc from 'openid-client';

const SESSION_COOKIE = '__Host-desmos_session';
const LOGIN_COOKIE = '__Host-desmos_login';
const CALLBACK_PATH = '/auth/callback';
const LOGIN_SCOPE = 'openid graphs:read graphs:write graphs:delete';

const SESSION_TTL_MS = 60 * 60 * 1000;
const PENDING_LOGIN_TTL_MS = 5 * 60 * 1000;
const MAX_SESSIONS = 1024;
const MAX_PENDING_LOGINS = 1024;
const SWEEP_INTERVAL_MS = 60 * 1000;
const FETCH_TIMEOUT_SECONDS = 5;
const JWKS_TIMEOUT_MS = 5_000;

const MAX_TOKEN_LENGTH = 16_384;
const MAX_COOKIE_HEADER_BYTES = 16_384;
const MAX_CALLBACK_URL_LENGTH = 8_192;
const MAX_SUBJECT_LENGTH = 255;
const MAX_SCOPES_STRING_LENGTH = 4_096;
const MAX_SCOPES_COUNT = 256;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const COMPACT_JWS_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const COOKIE_VALUE_RE = /^[A-Za-z0-9_-]{43}$/;
const SCOPE_TOKEN_RE = /^[\x21\x23-\x5b\x5d-\x7e]+$/;
const SESSION_RETURN_PATH_RE =
  /^\/session\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface OAuthConfig {
  origin: string;
  issuer: string;
  audience: string;
  jwksUri: string;
  clientId: string;
  clientSecret: string;
  introspectionUri?: string;
}

export type Principal = {
  issuer: string;
  subject: string;
  scopes: string[];
};

interface SessionEntry {
  principal: Principal;
  csrf: string;
  expiresAt: number;
  accessToken?: string;
  pendingIntrospection?: Promise<boolean>;
}

interface IntrospectionExpectation {
  audience: string;
  requireSubject?: boolean;
  clientId?: string;
}

type IntrospectionResult =
  { ok: true; scopes: string[]; expiresAt?: number } | { ok: false; revoked: boolean; error: string };

interface PendingLogin {
  codeVerifier: string;
  state: string;
  nonce: string;
  returnPath: string;
  expiresAt: number;
}

interface VerifiedConfig {
  origin: string;
  issuer: string;
  audience: string;
  jwksUri: string;
  clientId: string;
  clientSecret: string;
  introspectionUri?: string;
}

function assertNonEmptyString(
  value: unknown,
  field: string,
  maxLength: number,
  exactTrim = true,
): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maxLength ||
    CONTROL_CHAR_RE.test(value) ||
    value.trim().length === 0 ||
    (exactTrim && value.trim() !== value)
  ) {
    throw new TypeError(`Invalid OAuth config: ${field}`);
  }
  return value;
}

function parseHttpsUrl(
  value: unknown,
  field: string,
  opts: { originOnly?: boolean; noQuery?: boolean } = {},
): URL {
  const raw = assertNonEmptyString(value, field, 2048);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TypeError(`Invalid OAuth config: ${field} must be a valid URL`);
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.hash !== '') {
    throw new TypeError(
      `Invalid OAuth config: ${field} must be an HTTPS URL without credentials or fragment`,
    );
  }
  if (opts.noQuery && url.search !== '') {
    throw new TypeError(`Invalid OAuth config: ${field} must not include a query string`);
  }
  if (opts.originOnly && (url.pathname !== '/' || url.search !== '' || url.origin === 'null')) {
    throw new TypeError(`Invalid OAuth config: ${field} must be a bare HTTPS origin`);
  }
  return url;
}

function normalizeConfig(config: OAuthConfig): VerifiedConfig {
  if (typeof config !== 'object' || config === null) {
    throw new TypeError('Invalid OAuth config');
  }
  const origin = parseHttpsUrl(config.origin, 'origin', { originOnly: true }).origin;
  parseHttpsUrl(config.issuer, 'issuer', { noQuery: true });
  const issuer = config.issuer;
  const audience = assertNonEmptyString(config.audience, 'audience', 2048);
  const jwksUri = parseHttpsUrl(config.jwksUri, 'jwksUri').href;
  const clientId = assertNonEmptyString(config.clientId, 'clientId', 512);
  const clientSecret = assertNonEmptyString(config.clientSecret, 'clientSecret', 4096, false);
  const introspectionUri =
    config.introspectionUri !== undefined
      ? parseHttpsUrl(config.introspectionUri, 'introspectionUri').href
      : undefined;
  return { origin, issuer, audience, jwksUri, clientId, clientSecret, introspectionUri };
}

function hashToken(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right);
}

function sanitizeReturnPath(returnPath: string): string {
  if (typeof returnPath !== 'string') return '/';
  if (returnPath === '/') return '/';
  if (SESSION_RETURN_PATH_RE.test(returnPath)) return returnPath.toLowerCase();
  return '/';
}

function normalizeTyp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.toLowerCase();
  return normalized.includes('/') ? normalized : `application/${normalized}`;
}

function hasValidAudience(aud: unknown, expected: string): boolean {
  if (typeof aud === 'string') return aud === expected;
  if (Array.isArray(aud)) {
    return aud.length > 0 && aud.every((entry) => typeof entry === 'string') && aud.includes(expected);
  }
  return false;
}

function assertValidSubject(sub: unknown): string {
  if (
    typeof sub !== 'string' ||
    sub.length === 0 ||
    sub.length > MAX_SUBJECT_LENGTH ||
    sub.trim().length === 0 ||
    CONTROL_CHAR_RE.test(sub)
  ) {
    throw new Error('Invalid subject claim');
  }
  return sub;
}

function parseScopes(value: unknown, allowArray = false): string[] {
  if (value === undefined) return [];
  const result = new Set<string>();
  if (typeof value === 'string') {
    if (value.length > MAX_SCOPES_STRING_LENGTH || CONTROL_CHAR_RE.test(value)) {
      throw new Error('Invalid scope claim');
    }
    if (value.length === 0) return [];
    for (const token of value.split(' ')) {
      if (token.length === 0) continue;
      if (!SCOPE_TOKEN_RE.test(token)) throw new Error('Invalid scope token');
      result.add(token);
      if (result.size > MAX_SCOPES_COUNT) throw new Error('Too many scopes');
    }
    return Array.from(result);
  }
  if (allowArray && Array.isArray(value)) {
    if (value.length > MAX_SCOPES_COUNT) throw new Error('Too many scopes');
    for (const entry of value) {
      if (typeof entry !== 'string' || !SCOPE_TOKEN_RE.test(entry)) {
        throw new Error('Invalid scope token');
      }
      result.add(entry);
    }
    return Array.from(result);
  }
  throw new Error('Invalid scope claim');
}

function extractScopes(payload: JWTPayload): string[] {
  if (Object.hasOwn(payload, 'scope')) return parseScopes(payload.scope, false);
  if (Object.hasOwn(payload, 'scp')) return parseScopes(payload.scp, true);
  return [];
}

function readCookie(req: IncomingMessage, name: string): string | undefined {
  const header = req.headers.cookie;
  if (typeof header !== 'string' || header.length === 0 || header.length > MAX_COOKIE_HEADER_BYTES) {
    return undefined;
  }
  let match: string | undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (key !== name) continue;
    if (match !== undefined) return undefined;
    const value = part.slice(eq + 1).trim();
    if (!COOKIE_VALUE_RE.test(value)) return undefined;
    match = value;
  }
  return match;
}

function buildCookie(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
}

function clearCookie(name: string): string {
  return buildCookie(name, '', 0);
}

function baseHeaders(): Record<string, string> {
  return {
    'cache-control': 'no-store',
    pragma: 'no-cache',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  };
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: Record<string, string>,
  extraHeaders: Record<string, string | string[]> = {},
): void {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const payload = Buffer.from(JSON.stringify(body));
  res
    .writeHead(status, {
      ...baseHeaders(),
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(payload.length),
      ...extraHeaders,
    })
    .end(payload);
}

function sendRedirect(res: ServerResponse, location: string, cookies: string[]): void {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res
    .writeHead(302, {
      ...baseHeaders(),
      location,
      'set-cookie': cookies,
      'content-length': '0',
    })
    .end();
}

function snapshotSession(entry: SessionEntry): { principal: Principal; csrf: string } {
  return {
    principal: {
      issuer: entry.principal.issuer,
      subject: entry.principal.subject,
      scopes: [...entry.principal.scopes],
    },
    csrf: entry.csrf,
  };
}

function pruneExpired<T extends { expiresAt: number }>(map: Map<string, T>, now: number): void {
  for (const [key, entry] of map) {
    if (entry.expiresAt <= now) map.delete(key);
  }
}

export class OAuth {
  private readonly config: VerifiedConfig;
  private readonly redirectUri: string;
  private readonly jwks: ReturnType<typeof createRemoteJWKSet>;
  private readonly introspectionConfig?: oidc.Configuration;
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly pendingLogins = new Map<string, PendingLogin>();
  private readonly sweepTimer: NodeJS.Timeout;
  private oidcConfigPromise?: Promise<oidc.Configuration>;
  private closed = false;

  constructor(config: OAuthConfig) {
    this.config = normalizeConfig(config);
    this.redirectUri = `${this.config.origin}${CALLBACK_PATH}`;
    this.jwks = createRemoteJWKSet(new URL(this.config.jwksUri), {
      timeoutDuration: JWKS_TIMEOUT_MS,
    });
    if (this.config.introspectionUri !== undefined) {
      this.introspectionConfig = new oidc.Configuration(
        {
          issuer: this.config.issuer,
          introspection_endpoint: this.config.introspectionUri,
        },
        this.config.clientId,
        {
          client_secret: this.config.clientSecret,
          [oidc.clockTolerance]: 0,
        },
        oidc.ClientSecretBasic(this.config.clientSecret),
      );
      this.introspectionConfig.timeout = FETCH_TIMEOUT_SECONDS;
    }
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  async verify(token: string): Promise<Principal> {
    if (this.closed) throw new Error('OAuth client is closed');
    if (
      typeof token !== 'string' ||
      token.length === 0 ||
      token.length > MAX_TOKEN_LENGTH ||
      !COMPACT_JWS_RE.test(token)
    ) {
      throw new Error('Invalid access token');
    }

    let payload: JWTPayload;
    try {
      const verified = await jwtVerify(token, this.jwks, {
        algorithms: ['RS256'],
        typ: 'at+jwt',
        issuer: this.config.issuer,
        audience: this.config.audience,
        clockTolerance: 0,
        requiredClaims: ['exp', 'sub'],
      });
      payload = verified.payload;
    } catch {
      throw new Error('Invalid access token');
    }

    if (this.closed) throw new Error('OAuth client is closed');
    if (payload.iss !== this.config.issuer || !hasValidAudience(payload.aud, this.config.audience)) {
      throw new Error('Invalid access token');
    }
    if (
      typeof payload.exp !== 'number' ||
      !Number.isFinite(payload.exp) ||
      (payload.nbf !== undefined && (!Number.isFinite(payload.nbf) || payload.nbf > payload.exp))
    ) {
      throw new Error('Invalid access token');
    }

    const subject = assertValidSubject(payload.sub);
    let scopes = extractScopes(payload);

    if (this.introspectionConfig !== undefined) {
      const result = await this.introspect(token, subject, scopes, {
        audience: this.config.audience,
      });
      if (!result.ok) throw new Error(result.error);
      scopes = result.scopes;
    }
    if (this.closed) throw new Error('OAuth client is closed');

    return {
      issuer: this.config.issuer,
      subject,
      scopes,
    };
  }

  async login(req: IncomingMessage, res: ServerResponse, returnPath: string): Promise<void> {
    if (this.closed) {
      sendJson(res, 503, { error: 'Authentication unavailable' });
      return;
    }
    if (req.method !== undefined && req.method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' }, { allow: 'GET' });
      return;
    }

    const now = Date.now();
    pruneExpired(this.pendingLogins, now);
    if (this.pendingLogins.size >= MAX_PENDING_LOGINS) {
      sendJson(res, 503, { error: 'Too many pending logins' });
      return;
    }

    let oidcConfig: oidc.Configuration;
    try {
      oidcConfig = await this.getOidcConfig();
    } catch {
      sendJson(res, 502, { error: 'Authentication provider unavailable' });
      return;
    }
    if (this.closed) {
      sendJson(res, 503, { error: 'Authentication unavailable' });
      return;
    }

    const loginNow = Date.now();
    pruneExpired(this.pendingLogins, loginNow);
    if (this.pendingLogins.size >= MAX_PENDING_LOGINS) {
      sendJson(res, 503, { error: 'Too many pending logins' });
      return;
    }

    const loginId = randomToken();
    const codeVerifier = oidc.randomPKCECodeVerifier();
    const codeChallenge = await oidc.calculatePKCECodeChallenge(codeVerifier);
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const safePath = sanitizeReturnPath(returnPath);

    let authorizationUrl: URL;
    try {
      authorizationUrl = oidc.buildAuthorizationUrl(oidcConfig, {
        redirect_uri: this.redirectUri,
        response_type: 'code',
        scope: LOGIN_SCOPE,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        state,
        nonce,
      });
    } catch {
      sendJson(res, 502, { error: 'Authentication provider unavailable' });
      return;
    }
    if (this.closed) {
      sendJson(res, 503, { error: 'Authentication unavailable' });
      return;
    }

    this.pendingLogins.set(hashToken(loginId), {
      codeVerifier,
      state,
      nonce,
      returnPath: safePath,
      expiresAt: loginNow + PENDING_LOGIN_TTL_MS,
    });

    sendRedirect(res, authorizationUrl.href, [
      buildCookie(LOGIN_COOKIE, loginId, Math.floor(PENDING_LOGIN_TTL_MS / 1000)),
    ]);
  }

  async callback(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const clearLogin = clearCookie(LOGIN_COOKIE);
    if (this.closed) {
      sendJson(res, 503, { error: 'Authentication unavailable' }, { 'set-cookie': [clearLogin] });
      return;
    }
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' }, { allow: 'GET' });
      return;
    }

    const rawUrl = req.url;
    if (
      typeof rawUrl !== 'string' ||
      rawUrl.length > MAX_CALLBACK_URL_LENGTH ||
      rawUrl.includes('\\') ||
      CONTROL_CHAR_RE.test(rawUrl) ||
      (rawUrl !== CALLBACK_PATH && !rawUrl.startsWith(`${CALLBACK_PATH}?`))
    ) {
      sendJson(res, 400, { error: 'Invalid callback request' }, { 'set-cookie': [clearLogin] });
      return;
    }

    const callbackUrl = new URL(rawUrl, this.config.origin);
    if (callbackUrl.origin !== this.config.origin || callbackUrl.pathname !== CALLBACK_PATH) {
      sendJson(res, 400, { error: 'Invalid callback request' }, { 'set-cookie': [clearLogin] });
      return;
    }

    const loginId = readCookie(req, LOGIN_COOKIE);
    if (loginId === undefined) {
      sendJson(res, 400, { error: 'Missing login state' }, { 'set-cookie': [clearLogin] });
      return;
    }

    const loginKey = hashToken(loginId);
    const pending = this.pendingLogins.get(loginKey);
    this.pendingLogins.delete(loginKey);

    const now = Date.now();
    if (!pending || pending.expiresAt <= now) {
      sendJson(res, 400, { error: 'Invalid or expired login state' }, { 'set-cookie': [clearLogin] });
      return;
    }

    const returnedStates = callbackUrl.searchParams.getAll('state');
    if (returnedStates.length !== 1 || !constantTimeEqual(returnedStates[0], pending.state)) {
      sendJson(res, 400, { error: 'Invalid login state' }, { 'set-cookie': [clearLogin] });
      return;
    }

    let oidcConfig: oidc.Configuration;
    try {
      oidcConfig = await this.getOidcConfig();
    } catch {
      sendJson(
        res,
        502,
        { error: 'Authentication provider unavailable' },
        { 'set-cookie': [clearLogin] },
      );
      return;
    }
    if (this.closed) {
      sendJson(res, 503, { error: 'Authentication unavailable' }, { 'set-cookie': [clearLogin] });
      return;
    }

    let tokens: Awaited<ReturnType<typeof oidc.authorizationCodeGrant>>;
    try {
      tokens = await oidc.authorizationCodeGrant(oidcConfig, callbackUrl, {
        pkceCodeVerifier: pending.codeVerifier,
        expectedState: pending.state,
        expectedNonce: pending.nonce,
        idTokenExpected: true,
      });
    } catch {
      sendJson(res, 401, { error: 'Authentication failed' }, { 'set-cookie': [clearLogin] });
      return;
    }

    const idToken = tokens.id_token;
    if (typeof idToken !== 'string' || !COMPACT_JWS_RE.test(idToken)) {
      sendJson(res, 401, { error: 'Authentication failed' }, { 'set-cookie': [clearLogin] });
      return;
    }

    let idPayload: JWTPayload;
    try {
      const verified = await jwtVerify(idToken, this.jwks, {
        algorithms: ['RS256'],
        issuer: this.config.issuer,
        audience: this.config.clientId,
        clockTolerance: 0,
        requiredClaims: ['exp', 'sub'],
      });
      if (normalizeTyp(verified.protectedHeader.typ) === 'application/at+jwt') {
        throw new Error('Unexpected access token type');
      }
      idPayload = verified.payload;
    } catch {
      sendJson(res, 401, { error: 'Authentication failed' }, { 'set-cookie': [clearLogin] });
      return;
    }

    if (this.closed) {
      sendJson(res, 503, { error: 'Authentication unavailable' }, { 'set-cookie': [clearLogin] });
      return;
    }

    let subject: string;
    let scopes: string[];
    let accessToken: string | undefined;
    try {
      if (
        idPayload.iss !== this.config.issuer ||
        !hasValidAudience(idPayload.aud, this.config.clientId) ||
        typeof idPayload.nonce !== 'string' ||
        !constantTimeEqual(idPayload.nonce, pending.nonce) ||
        typeof idPayload.exp !== 'number' ||
        !Number.isFinite(idPayload.exp)
      ) {
        throw new Error('Invalid ID token claims');
      }
      subject = assertValidSubject(idPayload.sub);
      // RFC 6749 §5.1 allows omission when the granted scope equals the request.
      scopes = parseScopes(tokens.scope === undefined ? LOGIN_SCOPE : tokens.scope, false);
      if (this.introspectionConfig !== undefined) {
        const rawAccessToken = tokens.access_token;
        if (
          typeof rawAccessToken !== 'string' ||
          rawAccessToken.length === 0 ||
          rawAccessToken.length > MAX_TOKEN_LENGTH ||
          /\s/.test(rawAccessToken) ||
          CONTROL_CHAR_RE.test(rawAccessToken) ||
          typeof tokens.token_type !== 'string' ||
          tokens.token_type.toLowerCase() !== 'bearer'
        ) {
          throw new Error('Invalid access token');
        }
        accessToken = rawAccessToken;
      }
    } catch {
      sendJson(res, 401, { error: 'Authentication failed' }, { 'set-cookie': [clearLogin] });
      return;
    }

    const finishNow = Date.now();
    let expiresAt = Math.min(finishNow + SESSION_TTL_MS, idPayload.exp * 1000);
    if (
      typeof tokens.expires_in === 'number' &&
      Number.isFinite(tokens.expires_in) &&
      tokens.expires_in > 0
    ) {
      expiresAt = Math.min(expiresAt, finishNow + tokens.expires_in * 1000);
    }
    if (expiresAt <= finishNow) {
      sendJson(res, 401, { error: 'Authentication failed' }, { 'set-cookie': [clearLogin] });
      return;
    }

    // Rotate session on authentication to prevent session fixation.
    const previousSessionId = readCookie(req, SESSION_COOKIE);
    if (previousSessionId !== undefined) {
      this.deleteSession(hashToken(previousSessionId));
    }

    pruneExpired(this.sessions, finishNow);
    while (this.sessions.size >= MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.deleteSession(oldest);
    }

    const sessionId = randomToken();
    const csrf = randomToken();
    this.sessions.set(hashToken(sessionId), {
      principal: {
        issuer: this.config.issuer,
        subject,
        scopes,
      },
      csrf,
      expiresAt,
      ...(accessToken !== undefined ? { accessToken } : {}),
    });

    const maxAgeSeconds = Math.max(1, Math.floor((expiresAt - finishNow) / 1000));
    sendRedirect(res, pending.returnPath, [
      clearLogin,
      buildCookie(SESSION_COOKIE, sessionId, maxAgeSeconds),
    ]);
  }

  session(req: IncomingMessage): { principal: Principal; csrf: string } | undefined {
    const current = this.readSession(req);
    return current ? snapshotSession(current.entry) : undefined;
  }

  async verifiedSession(
    req: IncomingMessage,
  ): Promise<{ principal: Principal; csrf: string } | undefined> {
    const current = this.readSession(req);
    if (!current) return undefined;
    if (this.introspectionConfig === undefined) return snapshotSession(current.entry);

    const { key, entry } = current;
    const token = entry.accessToken;
    if (!token) {
      this.deleteSession(key, entry);
      return undefined;
    }

    let pending = entry.pendingIntrospection;
    if (!pending) {
      const promise = this.introspect(token, entry.principal.subject, [...entry.principal.scopes], {
        audience: this.config.clientId,
        requireSubject: true,
        clientId: this.config.clientId,
      })
        .then((result) => {
          if (!this.isCurrentSession(key, entry)) {
            this.deleteSession(key, entry);
            return false;
          }
          if (!result.ok) {
            if (result.revoked) this.deleteSession(key, entry);
            return false;
          }
          const allowed = new Set(result.scopes);
          entry.principal.scopes = entry.principal.scopes.filter((scope) => allowed.has(scope));
          if (result.expiresAt !== undefined) {
            entry.expiresAt = Math.min(entry.expiresAt, result.expiresAt);
          }
          if (entry.expiresAt <= Date.now()) {
            this.deleteSession(key, entry);
            return false;
          }
          return true;
        })
        .finally(() => {
          if (entry.pendingIntrospection === promise) entry.pendingIntrospection = undefined;
        });
      entry.pendingIntrospection = promise;
      pending = promise;
    }

    const valid = await pending;
    if (!valid || !this.isCurrentSession(key, entry)) return undefined;
    return snapshotSession(entry);
  }

  logout(req: IncomingMessage, res: ServerResponse): void {
    const sessionId = readCookie(req, SESSION_COOKIE);
    if (sessionId !== undefined) {
      this.deleteSession(hashToken(sessionId));
    }
    const loginId = readCookie(req, LOGIN_COOKIE);
    if (loginId !== undefined) {
      this.pendingLogins.delete(hashToken(loginId));
    }
    if (res.writableEnded || res.destroyed) return;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res
      .writeHead(204, {
        ...baseHeaders(),
        'set-cookie': [clearCookie(SESSION_COOKIE), clearCookie(LOGIN_COOKIE)],
      })
      .end();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.sweepTimer);
    for (const entry of this.sessions.values()) entry.accessToken = undefined;
    this.sessions.clear();
    this.pendingLogins.clear();
    this.oidcConfigPromise = undefined;
  }

  private readSession(req: IncomingMessage): { key: string; entry: SessionEntry } | undefined {
    if (this.closed) return undefined;
    const sessionId = readCookie(req, SESSION_COOKIE);
    if (sessionId === undefined) return undefined;
    const key = hashToken(sessionId);
    const entry = this.sessions.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.deleteSession(key, entry);
      return undefined;
    }
    return { key, entry };
  }

  private isCurrentSession(key: string, entry: SessionEntry): boolean {
    return !this.closed && this.sessions.get(key) === entry && entry.expiresAt > Date.now();
  }

  private deleteSession(key: string, expected?: SessionEntry): void {
    const entry = this.sessions.get(key);
    if (!entry || (expected !== undefined && entry !== expected)) return;
    entry.accessToken = undefined;
    this.sessions.delete(key);
  }

  private sweep(): void {
    const now = Date.now();
    pruneExpired(this.sessions, now);
    pruneExpired(this.pendingLogins, now);
  }

  private getOidcConfig(): Promise<oidc.Configuration> {
    if (!this.oidcConfigPromise) {
      const metadata: oidc.ClientMetadata = {
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        id_token_signed_response_alg: 'RS256',
        [oidc.clockTolerance]: 0,
      };
      const promise = oidc
        .discovery(
          new URL(this.config.issuer),
          this.config.clientId,
          metadata,
          oidc.ClientSecretBasic(this.config.clientSecret),
          {
            algorithm: 'oidc',
            timeout: FETCH_TIMEOUT_SECONDS,
          },
        )
        .then((config) => {
          const server = config.serverMetadata();
          if (server.issuer !== this.config.issuer) {
            throw new Error('Discovered issuer mismatch');
          }
          if (!server.supportsPKCE('S256')) {
            throw new Error('Authorization server must support PKCE S256');
          }
          return config;
        })
        .catch((err) => {
          if (this.oidcConfigPromise === promise) this.oidcConfigPromise = undefined;
          throw err;
        });
      this.oidcConfigPromise = promise;
    }
    return this.oidcConfigPromise;
  }

  private async introspect(
    token: string,
    subject: string,
    baseScopes: string[],
    expected: IntrospectionExpectation,
  ): Promise<IntrospectionResult> {
    const introspectionConfig = this.introspectionConfig!;
    let response: Awaited<ReturnType<typeof oidc.tokenIntrospection>>;
    try {
      response = await oidc.tokenIntrospection(introspectionConfig, token, {
        token_type_hint: 'access_token',
      });
    } catch {
      return { ok: false, revoked: false, error: 'Token introspection failed' };
    }
    if (response.active !== true) {
      return { ok: false, revoked: true, error: 'Access token is not active' };
    }
    if (response.iss !== undefined && response.iss !== this.config.issuer) {
      return { ok: false, revoked: true, error: 'Introspection issuer mismatch' };
    }
    if (
      expected.requireSubject
        ? response.sub !== subject
        : response.sub !== undefined && response.sub !== subject
    ) {
      return { ok: false, revoked: true, error: 'Introspection subject mismatch' };
    }
    if (
      expected.clientId !== undefined &&
      response.client_id !== undefined &&
      response.client_id !== expected.clientId
    ) {
      return { ok: false, revoked: true, error: 'Introspection client mismatch' };
    }
    if (response.aud !== undefined && !hasValidAudience(response.aud, expected.audience)) {
      return { ok: false, revoked: true, error: 'Introspection audience mismatch' };
    }
    if (
      response.token_type !== undefined &&
      (typeof response.token_type !== 'string' || response.token_type.toLowerCase() !== 'bearer')
    ) {
      return { ok: false, revoked: true, error: 'Introspection token type mismatch' };
    }
    const nowSeconds = Math.floor(Date.now() / 1000);
    let expiresAt: number | undefined;
    if (response.exp !== undefined) {
      if (
        typeof response.exp !== 'number' ||
        !Number.isFinite(response.exp) ||
        response.exp <= nowSeconds
      ) {
        return { ok: false, revoked: true, error: 'Introspection token expired' };
      }
      expiresAt = response.exp * 1000;
    }
    if (response.nbf !== undefined) {
      if (
        typeof response.nbf !== 'number' ||
        !Number.isFinite(response.nbf) ||
        response.nbf > nowSeconds
      ) {
        return { ok: false, revoked: true, error: 'Introspection token not yet valid' };
      }
    }
    if (response.scope !== undefined) {
      let activeScopes: Set<string>;
      try {
        activeScopes = new Set(parseScopes(response.scope, false));
      } catch {
        return { ok: false, revoked: true, error: 'Introspection scope invalid' };
      }
      return {
        ok: true,
        scopes: baseScopes.filter((scope) => activeScopes.has(scope)),
        expiresAt,
      };
    }
    return { ok: true, scopes: baseScopes, expiresAt };
  }
}
