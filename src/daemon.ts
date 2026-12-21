import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import type { Duplex } from 'node:stream';
import { z } from 'zod/v4';
import { bridge } from './bridge.js';
import { DomainError } from './domain.js';
import { Headless, WORKER_COOKIE_NAME } from './headless.js';
import { Fault, MAX_BYTES } from './protocol.js';
import { GraphService, failure } from './service.js';
import { Store } from './store.js';
import { parseTool } from './tools.js';
import { packageVersion } from './workspace.js';

// Desmos's public development key, as documented in the official sample CMS.
const DEMO = 'dcb31709b452b1cf9dc26972add0fda6';
const MAX_PAIR_BYTES = 4096;
const MAX_URL_LENGTH = 2048;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const UNIQUE_HEADERS = new Set([
  'host',
  'origin',
  'authorization',
  'content-type',
  'content-length',
  'transfer-encoding',
  'x-desmos-workspace',
]);
const input = z.strictObject({
  name: z.string().min(1).max(80),
  args: z.record(z.string(), z.unknown()),
});
const pairing = z.strictObject({ graphId: z.uuid(), headless: z.boolean().default(false) });

class HttpFault extends Fault {
  constructor(
    public status: number,
    code: string,
    message: string,
  ) {
    super(code, message);
  }
}

function hasDuplicateHeaders(req: IncomingMessage) {
  const seen = new Set<string>();
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i].toLowerCase();
    if (!UNIQUE_HEADERS.has(name)) continue;
    if (seen.has(name)) return true;
    seen.add(name);
  }
  return false;
}

function hasDuplicateHeader(req: IncomingMessage, target: string) {
  let seen = false;
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i].toLowerCase() !== target) continue;
    if (seen) return true;
    seen = true;
  }
  return false;
}

function validSecret(actualValue: string, expected: string) {
  const actual = createHash('sha256').update(actualValue).digest();
  const target = createHash('sha256').update(expected).digest();
  return timingSafeEqual(actual, target);
}

function validBearer(header: string | undefined, expected: string) {
  if (!header?.startsWith('Bearer ')) return false;
  return validSecret(header.slice(7), expected);
}

function validWorkerCookie(req: IncomingMessage, expected: string) {
  if (hasDuplicateHeader(req, 'cookie')) return false;
  const raw = req.headers.cookie;
  if (!raw) return false;
  let value: string | undefined;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (name !== WORKER_COOKIE_NAME) continue;
    if (value !== undefined) return false;
    value = part.slice(eq + 1).trim();
  }
  if (value === undefined) return false;
  return validSecret(value, expected);
}

async function waitBounded(work: Promise<unknown>, timeoutMs: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      work.catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function validateRemoteOptions(remote: RemoteRuntimeOptions): string {
  if (!remote.store || typeof remote.store !== 'object') throw new Error('Invalid remote store');
  if (!Number.isSafeInteger(remote.maxGraphs) || remote.maxGraphs < 1)
    throw new Error('Invalid remote maxGraphs');
  if (!Number.isFinite(remote.idleMs) || remote.idleMs <= 0) throw new Error('Invalid remote idleMs');
  if (typeof remote.development !== 'boolean') throw new Error('Invalid remote development flag');
  const raw = remote.apiKey;
  if (typeof raw !== 'string') throw new Error('Invalid remote apiKey');
  if (raw === '') {
    if (remote.development) return DEMO;
    throw new Error('Remote runtime requires an authorized Desmos API key');
  }
  if (CONTROL_CHAR_RE.test(raw) || raw.trim().length === 0) throw new Error('Invalid remote apiKey');
  const trimmed = raw.trim();
  if (trimmed === DEMO && !remote.development)
    throw new Error('Public demo key is not permitted outside development mode');
  return trimmed;
}

async function body(req: IncomingMessage, maxBytes = MAX_BYTES) {
  const lengthHeader = req.headers['content-length'];
  const encodingHeader = req.headers['transfer-encoding'];
  if (lengthHeader !== undefined && encodingHeader !== undefined)
    throw new HttpFault(400, 'INVALID_INPUT', 'Conflicting length headers');
  if (encodingHeader !== undefined && encodingHeader.toLowerCase() !== 'chunked')
    throw new HttpFault(400, 'INVALID_INPUT', 'Unsupported transfer encoding');
  if (lengthHeader !== undefined) {
    if (!/^\d+$/.test(lengthHeader)) throw new HttpFault(400, 'INVALID_INPUT', 'Invalid content-length');
    if (Number(lengthHeader) > maxBytes)
      throw new HttpFault(413, 'INVALID_INPUT', `Request exceeds ${maxBytes} bytes`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) throw new HttpFault(413, 'INVALID_INPUT', `Request exceeds ${maxBytes} bytes`);
    chunks.push(buf);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new HttpFault(400, 'INVALID_INPUT', 'Expected JSON');
  }
}

function reply(res: ServerResponse, value: unknown, status = 200, close = false) {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const payload = Buffer.from(JSON.stringify(value));
  const headers: Record<string, string | number> = {
    'content-type': 'application/json',
    'content-length': payload.length,
  };
  if (close) headers.connection = 'close';
  res.writeHead(status, headers).end(payload);
}

async function serveFile(res: ServerResponse, path: string) {
  let file: string;
  if (path === '/' || /^\/session\/[a-f0-9-]{36}$/.test(path)) file = 'index.html';
  else if (/^\/assets\/[\w.-]+\.(css|js)$/.test(path) && !path.includes('..')) file = path.slice(1);
  else return reply(res, {}, 404);
  const mime = file.endsWith('.js')
    ? 'text/javascript'
    : file.endsWith('.css')
      ? 'text/css'
      : 'text/html';
  const data = await readFile(new URL('./web/' + file, import.meta.url)).catch(() => null);
  if (!data) return reply(res, { message: 'Missing frontend build' }, 404);
  if (res.writableEnded || res.destroyed) return;
  res
    .writeHead(200, { 'content-type': mime + ';charset=utf-8', 'content-length': data.length })
    .end(data);
}
export interface RemoteRuntimeOptions {
  store: Store;
  maxGraphs: number;
  idleMs: number;
  development: boolean;
  apiKey: string;
}

export interface Options {
  directory: string;
  token: string;
  port: number;
  headless?: boolean;
  timeout?: number;
  onStop?: () => void;
  remote?: RemoteRuntimeOptions;
}
export async function startDaemon(opts: Options) {
  if (!opts.token) throw new Error('Missing daemon token');
  if (opts.timeout !== undefined && (!Number.isFinite(opts.timeout) || opts.timeout <= 0))
    throw new Error('Invalid bridge timeout');
  const remote = opts.remote;
  const apiKey = remote ? validateRemoteOptions(remote) : process.env.DESMOS_API_KEY || DEMO;
  const workerSecret = remote ? randomBytes(32).toString('base64url') : undefined;
  const version = packageVersion();
  const store = remote ? remote.store : new Store(opts.directory);
  const service = remote
    ? new GraphService(store, '', { headlessOnly: true, idleMs: remote.idleMs })
    : new GraphService(store, '');
  let shuttingDown = false;
  let storeClosed = false;
  const closeStoreOnce = () => {
    if (storeClosed) return;
    storeClosed = true;
    service.markStoreClosed();
    store.close();
  };
  if (apiKey === DEMO)
    console.error(
      'Desmos MCP uses the public development key for local personal testing. Set DESMOS_API_KEY for your authorized integration.',
    );
  const server = createServer((req, res) => {
    req.on('error', () => {});
    void handle(req, res).catch((e) => {
      if (e instanceof HttpFault) {
        reply(res, { status: 'error', code: e.code, message: e.message.slice(0, 600) }, e.status, true);
        return;
      }
      const result =
        e instanceof DomainError
          ? { status: 'error', code: e.code, message: e.message.slice(0, 600) }
          : failure(e);
      reply(res, result, 400, !req.complete);
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 100;
  server.maxConnections = 128;
  server.on('clientError', (err: NodeJS.ErrnoException, socket) => {
    if (socket.destroyed || !socket.writable || err.code === 'ECONNRESET') {
      socket.destroy();
      return;
    }
    const status =
      err.code === 'HPE_HEADER_OVERFLOW' ? '431 Request Header Fields Too Large' : '400 Bad Request';
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    const timer = setTimeout(() => socket.destroy(), 2000);
    timer.unref();
    socket.once('close', () => clearTimeout(timer));
  });
  const existingUpgradeListeners = new Set(server.listeners('upgrade'));
  const hub = bridge(server, service, opts.timeout);
  let guardedUpgrade: ((req: IncomingMessage, socket: Duplex, head: Buffer) => void) | undefined;
  if (workerSecret) {
    const added = server
      .listeners('upgrade')
      .filter((listener) => !existingUpgradeListeners.has(listener)) as ((
      req: IncomingMessage,
      socket: Duplex,
      head: Buffer,
    ) => void)[];
    const bridgeUpgrade = added.at(-1);
    if (!bridgeUpgrade) throw new Error('Expected bridge upgrade listener');
    server.off('upgrade', bridgeUpgrade);
    guardedUpgrade = (req, socket, head) => {
      if (shuttingDown || !validWorkerCookie(req, workerSecret)) {
        socket.once('error', () => socket.destroy());
        if (!socket.destroyed) {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          const timer = setTimeout(() => socket.destroy(), 2000);
          timer.unref();
          socket.once('close', () => clearTimeout(timer));
        }
        return;
      }
      bridgeUpgrade(req, socket, head);
    };
    server.on('upgrade', guardedUpgrade);
  }
  const listen = () =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(opts.port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
  let addr: ReturnType<typeof server.address>;
  try {
    await listen();
    addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected loopback address');
  } catch (err) {
    if (guardedUpgrade) server.off('upgrade', guardedUpgrade);
    hub.close();
    server.close();
    closeStoreOnce();
    throw err;
  }
  const host = '127.0.0.1:' + addr.port;
  const origin = (service.origin = 'http://' + host);
  const runner = remote
    ? new Headless(origin, {
        maxGraphs: remote.maxGraphs,
        sandbox: true,
        workerSecret,
        blockExternal: true,
      })
    : opts.headless
      ? new Headless(origin)
      : undefined;
  if (runner) service.startHeadless = (id) => runner.open(id);
  service.releaseGraph = async (id) => {
    hub.revoke(id);
    await runner?.release(id);
  };
  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self' 'unsafe-eval' https://www.desmos.com/api/v1.12/; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; worker-src 'self' blob:; font-src 'self' data: https://www.desmos.com; connect-src 'self' ws://${host}; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    );
    if (remote && shuttingDown)
      return reply(
        res,
        { status: 'error', code: 'DISCONNECTED', message: 'Worker shutting down' },
        503,
        true,
      );
    const deny = () => reply(res, { status: 'error', code: 'UNAUTHORIZED' }, 403, true);
    const url = req.url;
    if (
      !url ||
      !url.startsWith('/') ||
      url.length > MAX_URL_LENGTH ||
      url.includes('\\') ||
      CONTROL_CHAR_RE.test(url) ||
      hasDuplicateHeaders(req) ||
      req.headers.host !== host ||
      (req.headers.origin !== undefined && req.headers.origin !== origin)
    )
      return deny();
    if (req.method === 'GET') {
      if (workerSecret && (url === '/' || !validWorkerCookie(req, workerSecret))) return deny();
      return serveFile(res, url);
    }
    if (
      req.method !== 'POST' ||
      req.headers['content-type'] !== 'application/json' ||
      req.headers['sec-fetch-site'] === 'cross-site'
    )
      return deny();
    const ipc = url === '/rpc';
    if (ipc) {
      if (!validBearer(req.headers.authorization, opts.token) || req.headers.origin !== undefined)
        return deny();
    } else if (
      req.headers.origin !== origin ||
      req.headers['x-desmos-workspace'] !== '1' ||
      (workerSecret && !validWorkerCookie(req, workerSecret))
    )
      return deny();
    if (url === '/pair') {
      const { graphId, headless } = pairing.parse(await body(req, MAX_PAIR_BYTES));
      if (headless && !runner) return deny();
      if (remote && !headless) return deny();
      store.get(graphId);
      return reply(res, { apiKey, token: hub.pair(graphId, headless) });
    }
    if (remote && url === '/api') return deny();
    if (!ipc && url !== '/api') return deny();
    const { name, args } = input.parse(await body(req));
    if (ipc && name === 'status')
      return reply(res, {
        status: 'ok',
        origin,
        pid: process.pid,
        headless: !!runner,
        demo: apiKey === DEMO,
        version,
      });
    if (ipc && name === 'stop') {
      reply(res, { status: 'ok' });
      setImmediate(() => opts.onStop?.());
      return;
    }
    const parsed =
      !ipc && name === 'pause_access'
        ? z.strictObject({ graphId: z.uuid(), paused: z.boolean() }).parse(args)
        : !ipc && name === 'export_image'
          ? z.strictObject({ graphId: z.uuid(), format: z.enum(['png', 'svg']) }).parse(args)
          : parseTool(name, args);
    reply(res, await service.run(name, parsed, ipc ? 'mcp' : 'user'));
  }
  let closing: Promise<void> | undefined;
  return {
    origin,
    service,
    close() {
      return (closing ??= (async () => {
        shuttingDown = true;
        service.stopIdle();
        const closed = new Promise<void>((done) => server.close(() => done()));
        server.closeIdleConnections();
        if (remote) {
          const checkpointBudget = Math.min(Math.max(opts.timeout ?? 5_000, 100), 5_000);
          try {
            await waitBounded(service.checkpointAll(), checkpointBudget);
            if (guardedUpgrade) server.off('upgrade', guardedUpgrade);
            hub.close();
            server.closeAllConnections();
            await waitBounded(runner?.close() ?? Promise.resolve(), 3_000);
            await waitBounded(service.drain(), 1_000);
            await waitBounded(closed, 1_000);
          } finally {
            closeStoreOnce();
          }
          return;
        }
        await service.checkpointAll();
        hub.close();
        server.closeAllConnections();
        await runner?.close();
        await service.drain();
        await closed;
        closeStoreOnce();
      })());
    },
  };
}
