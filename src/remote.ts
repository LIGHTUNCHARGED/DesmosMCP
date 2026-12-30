import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod/v4';
import { OAuth, type Principal } from './oauth.js';
import { remoteConfig, type RemoteConfig } from './remote-config.js';
import { MAX_BYTES } from './protocol.js';
import { Tenants, identity, scopes } from './tenants.js';
import { handleMcp, scopeFor, type McpActivity } from './transport.js';
import type { Dispatch } from './tools.js';
import { ErrorCode } from './domain.js';

type Auth = Pick<
  OAuth,
  'verify' | 'session' | 'verifiedSession' | 'login' | 'callback' | 'logout' | 'close'
>;
const metadataPath = '/.well-known/oauth-protected-resource/mcp';
const graphPath = /^\/session\/[0-9a-f-]{36}$/;
const requestBody = z.strictObject({
  name: z.string().min(1).max(80),
  args: z.record(z.string(), z.unknown()),
});
const json = (res: ServerResponse, code: number, data: unknown) => {
  if (!res.destroyed && !res.writableEnded)
    res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(data));
};
const reject = (res: ServerResponse, code: number, message: string) =>
  json(res, code, { status: 'error', message });
async function readBrowserInput(req: IncomingMessage) {
  let total = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BYTES) throw new RangeError();
    chunks.push(chunk);
  }
  return requestBody.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

class Rates {
  private windows = new Map<string, { until: number; count: number }>();
  admit(key: string, limit: number) {
    const now = Date.now();
    let w = this.windows.get(key);
    if (!w || now >= w.until) {
      if (this.windows.size >= 4096)
        for (const [id, x] of this.windows) if (now >= x.until) this.windows.delete(id);
      if (this.windows.size >= 4096) return false;
      w = { until: now + 60000, count: 0 };
      this.windows.set(key, w);
    }
    return ++w.count <= limit;
  }
}

export function lockStorage(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const canonical = realpathSync(directory);
  if (
    lstatSync(directory).isSymbolicLink() ||
    canonical === resolve(homedir()) ||
    existsSync(join(directory, 'graphs.sqlite')) ||
    existsSync(join(directory, 'owner.sqlite'))
  )
    throw new Error('Use dedicated remote storage');
  const path = join(directory, 'remote-owner.sqlite');
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw new Error('Unsafe remote lock');
  const db = new DatabaseSync(path);
  try {
    db.exec('BEGIN EXCLUSIVE');
  } catch {
    db.close();
    throw new Error('Remote storage already in use');
  }
  return db;
}

export async function startRemote(config: RemoteConfig, provider?: Auth) {
  const auth = config.auth ? (provider ?? new OAuth(config.auth)) : undefined;
  if (!config.dev && !auth) throw new Error('Missing OAuth configuration');
  const directory = config.directory ?? mkdtempSync(join(tmpdir(), 'desmos-http-'));
  const lock = lockStorage(directory);
  const devSession = {
    csrf: randomBytes(32).toString('base64url'),
    principal: { issuer: 'loopback', subject: 'development', scopes },
  };
  const rates = new Rates();
  // Short-lived correlation only. An operator cannot link identities across
  // restarts from these records, and an issuer or subject is never logged.
  const correlationKey = randomBytes(32);
  let serving = false,
    active = 0;
  let origin = '',
    host = '';
  let tenants: Tenants;
  const server = createServer(
    { headersTimeout: 10000, requestTimeout: 30000, keepAliveTimeout: 5000 },
    (req, res) => {
      const id = randomUUID(),
        begin = performance.now();
      let activity: McpActivity | undefined;
      let workspace: string | undefined;
      let outcome: string | undefined;
      let revision: number | undefined;
      const observe =
        (dispatch: Dispatch): Dispatch =>
        async (name, args) => {
          const result = await dispatch(name, args);
          const error = ErrorCode.safeParse(result.code);
          if (error.success) outcome = error.data;
          else if (result.code === 'QUOTA_EXCEEDED' || result.code === 'REQUEST_CANCELLED')
            outcome = result.code;
          else if (
            result.status === 'applied' ||
            result.status === 'ok' ||
            result.status === 'rolled_back'
          )
            outcome = result.status;
          else outcome = 'error';
          if (typeof result.revision === 'number' && Number.isSafeInteger(result.revision))
            revision = result.revision;
          return result;
        };
      if (!config.dev)
        res.once('close', () => {
          console.error(
            JSON.stringify({
              id,
              workspace,
              method: activity?.method,
              tool: activity?.tool,
              outcome,
              revision,
              status: res.writableFinished ? res.statusCode : 499,
              ms: Math.round(performance.now() - begin),
              active,
              workers: tenants?.size ?? 0,
            }),
          );
        });
      res.setHeader('X-Request-Id', id);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'unsafe-eval' https://www.desmos.com/api/v1.12/; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; worker-src 'self' blob:; font-src 'self' data: https://www.desmos.com; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      );
      const rejectRate = () => {
        res.setHeader('Retry-After', '60');
        reject(res, 429, 'Capacity exceeded. Retry later.');
      };
      if (!serving) return reject(res, 503, 'Draining');
      const headers = req.headersDistinct;
      const path = req.url ?? '';
      if (
        req.headers.host !== host ||
        !path.startsWith('/') ||
        path.startsWith('//') ||
        path.length > 8192 ||
        path.includes('\\') ||
        ['host', 'authorization', 'origin', 'cookie', 'x-csrf-token', 'content-type'].some(
          (k) => (headers[k]?.length ?? 0) > 1,
        )
      )
        return reject(res, 400, 'Invalid request');
      if (
        req.headers.origin !== undefined &&
        req.headers.origin !== origin &&
        !(path === '/mcp' && config.allowedOrigins.includes(req.headers.origin))
      )
        return reject(res, 403, 'Origin denied');
      if (req.method === 'GET' && path === '/health/live') return json(res, 200, { status: 'ok' });
      if (req.method === 'GET' && path === '/health/ready') {
        try {
          accessSync(directory, constants.R_OK | constants.W_OK);
          if (active >= config.concurrency) return reject(res, 503, 'Busy');
          return json(res, 200, { status: 'ok' });
        } catch {
          return reject(res, 503, 'Unavailable');
        }
      }
      if (active >= config.concurrency) return rejectRate();
      // The peer may be a reverse proxy. Never trust caller-supplied forwarding
      // headers or let authenticated traffic spend the anonymous login budget.
      const anonymous = () =>
        rates.admit(
          'anonymous:' + req.socket.remoteAddress,
          Math.max(120, config.rpm * config.maxWorkspaces),
        );
      if (Number(req.headers['content-length']) > MAX_BYTES)
        return reject(res, 413, 'Request too large');
      active++;
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort();
        if (!res.headersSent) reject(res, 504, 'Request timed out. Check graph state before retrying.');
        else res.destroy();
      }, config.deadline);
      res.once('close', () => controller.abort());
      const finish = () => {
        clearTimeout(timer);
        active--;
      };
      const handle = async () => {
        const method = req.method;
        const signal = controller.signal;
        if (
          config.auth &&
          method === 'GET' &&
          (path === metadataPath || path === '/.well-known/oauth-protected-resource')
        ) {
          if (!anonymous()) return rejectRate();
          return json(res, 200, {
            resource: origin + '/mcp',
            authorization_servers: [config.auth.issuer],
            scopes_supported: scopes,
            bearer_methods_supported: ['header'],
          });
        }
        const admit = (principal: Principal) => {
          const key = identity(principal, config.project);
          if (!config.dev)
            workspace = createHmac('sha256', correlationKey).update(key).digest('hex').slice(0, 20);
          return rates.admit('user:' + key, config.rpm);
        };
        if (path === '/mcp') {
          let user: Principal;
          if (auth) {
            const bearer = /^Bearer ([^\s,]+)$/i.exec(req.headers.authorization ?? '');
            const challenge = 'Bearer resource_metadata="' + origin + metadataPath + '"';
            try {
              if (!bearer) throw new Error();
              user = await auth.verify(bearer[1]);
            } catch {
              if (signal.aborted) return;
              if (!anonymous()) return rejectRate();
              res.setHeader('WWW-Authenticate', challenge + (bearer ? ', error="invalid_token"' : ''));
              return reject(res, 401, 'Valid access token required');
            }
            if (!user.scopes.includes('graphs:read')) {
              res.setHeader(
                'WWW-Authenticate',
                challenge + ', error="insufficient_scope", scope="graphs:read"',
              );
              return reject(res, 403, 'Read scope required');
            }
          } else user = devSession.principal;
          if (!admit(user)) return rejectRate();
          return handleMcp(
            req,
            res,
            observe(tenants.dispatch(user, 'mcp', signal)),
            signal,
            auth ? { scopes: user.scopes, metadata: origin + metadataPath } : undefined,
            (event) => {
              activity = event;
            },
          );
        }
        if (auth && method === 'GET') {
          if ((path === '/login' || path.startsWith('/auth/callback?')) && !anonymous())
            return rejectRate();
          if (path === '/login') return auth.login(req, res, '/');
          if (path.startsWith('/auth/callback?')) return auth.callback(req, res);
        }
        const page = method === 'GET' && (path === '/' || graphPath.test(path));
        const asset = method === 'GET' && /^\/assets\/[\w-]+\.(js|css)$/.test(path);
        if (!page && !asset && path !== '/api/session' && path !== '/api' && path !== '/logout')
          return reject(res, 404, 'Not found');
        // Local logout must remain available when the identity provider is down.
        const session = auth
          ? path === '/logout'
            ? auth.session(req)
            : await auth.verifiedSession(req)
          : devSession;
        if (signal.aborted) return;
        if (!session) {
          // A transient provider failure leaves the local session intact.
          // Refuse access without restarting login or discarding a draft.
          if (auth?.session(req)) {
            res.setHeader('Retry-After', '5');
            return reject(res, 503, 'Session verification unavailable. Try again shortly.');
          }
          if (!anonymous()) return rejectRate();
          if (page && auth) return auth.login(req, res, path);
          return reject(res, 401, 'Sign in again');
        }
        if (path !== '/logout' && !session.principal.scopes.includes('graphs:read'))
          return reject(res, 403, 'Read scope required');
        if (page && path !== '/') {
          if (!admit(session.principal)) return rejectRate();
          const graph = await tenants.dispatch(
            session.principal,
            'user',
            signal,
          )('open_graph', { graphId: path.slice('/session/'.length) });
          if (graph.status === 'error') {
            if (graph.code === 'GRAPH_BUSY') return rejectRate();
            return reject(res, 404, 'Graph not found');
          }
        }
        if (page || asset) {
          const file = page ? 'index.html' : path.slice(1);
          const data = await readFile(new URL('./web/' + file, import.meta.url), 'utf8').catch(
            () => null,
          );
          if (!data) return reject(res, 404, 'Not found');
          res.setHeader(
            'content-type',
            page ? 'text/html; charset=utf-8' : file.endsWith('.css') ? 'text/css' : 'text/javascript',
          );
          return res.end(
            page ? data.replace('<head>', '<head><meta name="desmos-hosted" content="true">') : data,
          );
        }
        if (!admit(session.principal)) return rejectRate();
        if (path === '/api/session' && method === 'GET')
          return json(res, 200, { csrf: session.csrf, apiKey: config.apiKey });
        if (
          method !== 'POST' ||
          req.headers.origin !== origin ||
          req.headers['x-csrf-token'] !== session.csrf
        )
          return reject(res, 403, 'Invalid browser request');
        if (path === '/logout') {
          if (auth) return auth.logout(req, res);
          return json(res, 200, { status: 'ok' });
        }
        if (
          path !== '/api' ||
          req.headers['x-desmos-workspace'] !== '1' ||
          req.headers['content-type'] !== 'application/json'
        )
          return reject(res, 400, 'Invalid request');
        let input;
        try {
          input = await readBrowserInput(req);
        } catch (err) {
          return reject(res, err instanceof RangeError ? 413 : 400, 'Invalid browser input');
        }
        const known =
          scopeFor(input.name) || input.name === 'pause_access' || input.name === 'export_image';
        activity = { method: 'viewer', tool: known ? input.name : 'unknown' };
        const result = await observe(tenants.dispatch(session.principal, 'user', signal))(
          input.name,
          input.args,
        );
        return json(res, result.code === 'UNAUTHORIZED' ? 403 : 200, result);
      };
      void handle()
        .catch(() => {
          if (!res.headersSent) reject(res, 400, 'Request could not be completed');
          else res.destroy();
        })
        .finally(finish);
    },
  );
  server.maxConnections = 128;
  server.on('upgrade', (_req, socket) => socket.destroy());
  const cleanup = () => {
    auth?.close();
    lock.close();
    if (!config.directory) rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  };
  try {
    await new Promise<void>((done, fail) => {
      server.once('error', fail);
      server.listen(config.port, config.host, () => {
        server.off('error', fail);
        done();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP socket');
    origin = config.auth?.origin ?? 'http://127.0.0.1:' + addr.port;
    host = new URL(origin).host;
    tenants = new Tenants(config, directory, origin);
    serving = true;
  } catch (err) {
    server.close();
    cleanup();
    throw err;
  }
  let closing: Promise<void> | undefined;
  return {
    origin,
    address: server.address(),
    close: () =>
      (closing ??= (async () => {
        serving = false;
        const done = new Promise<void>((r) => server.close(() => r()));
        const deadline = setTimeout(() => server.closeAllConnections(), config.deadline);
        try {
          await done;
          await tenants.close();
        } finally {
          clearTimeout(deadline);
          cleanup();
        }
      })()),
  };
}
export async function serve(args: string[]) {
  const config = remoteConfig(process.env, args);
  const remote = await startRemote(config);
  console.error(
    config.dev
      ? 'Loopback development only. One test identity, temporary data and no OAuth.'
      : 'Hosted gateway requires a trusted HTTPS reverse proxy.',
  );
  console.error('Desmos Streamable HTTP: ' + remote.origin + '/mcp');
  const stop = () => {
    void remote.close().catch(() => {
      console.error('Remote shutdown failed');
      process.exitCode = 1;
    });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
