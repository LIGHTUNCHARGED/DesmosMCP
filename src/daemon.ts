import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { z } from 'zod/v4';
import { bridge } from './bridge.js';
import { DomainError } from './domain.js';
import { Headless } from './headless.js';
import { Fault, MAX_BYTES } from './protocol.js';
import { GraphService, failure } from './service.js';
import { Store } from './store.js';
import { parseTool } from './tools.js';

// Desmos's public development key, as documented in the official sample CMS.
const DEMO = 'dcb31709b452b1cf9dc26972add0fda6';
const input = z.strictObject({ name: z.string().max(80), args: z.record(z.string(), z.unknown()) });
const pairing = z.strictObject({ graphId: z.uuid(), headless: z.boolean().default(false) });
async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new Fault('INVALID_INPUT', 'Request exceeds 10 MB');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString()) as unknown;
  } catch {
    throw new Fault('INVALID_INPUT', 'Expected JSON');
  }
}
function reply(res: ServerResponse, value: unknown, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
}
async function serveFile(res: ServerResponse, path: string) {
  let file: string;
  if (path === '/' || /^\/session\/[a-f0-9-]{36}$/.test(path)) file = 'index.html';
  else if (/^\/assets\/[\w.-]+\.(css|js)$/.test(path)) file = path.slice(1);
  else return reply(res, {}, 404);
  const mime = file.endsWith('.js')
    ? 'text/javascript'
    : file.endsWith('.css')
      ? 'text/css'
      : 'text/html';
  const data = await readFile(new URL('./web/' + file, import.meta.url)).catch(() => null);
  if (!data) return reply(res, { message: 'Missing frontend build' }, 404);
  res.writeHead(200, { 'content-type': mime + ';charset=utf-8' }).end(data);
}
export interface Options {
  directory: string;
  token: string;
  port: number;
  headless?: boolean;
  timeout?: number;
  onStop?: () => void;
}
export async function startDaemon(opts: Options) {
  const store = new Store(opts.directory);
  const service = new GraphService(store, '');
  const apiKey = process.env.DESMOS_API_KEY || DEMO;
  if (apiKey === DEMO)
    console.error(
      'Desmos MCP uses the public development key for local personal testing. Set DESMOS_API_KEY for your authorized integration.',
    );
  const server = createServer((req, res) => {
    void handle(req, res).catch((e) => {
      const result =
        e instanceof DomainError
          ? { status: 'error', code: e.code, message: e.message.slice(0, 600) }
          : failure(e);
      reply(res, result, 400);
    });
  });
  const hub = bridge(server, service, opts.timeout);
  const listen = () =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(opts.port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
  try {
    await listen();
  } catch (err) {
    hub.close();
    store.close();
    throw err;
  }
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected loopback address');
  const host = '127.0.0.1:' + addr.port;
  const origin = (service.origin = 'http://' + host);
  const runner = opts.headless ? new Headless(origin) : undefined;
  if (runner) service.startHeadless = (id) => runner.open(id);
  service.releaseGraph = async (id) => {
    hub.revoke(id);
    await runner?.release(id);
  };
  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self' 'unsafe-eval' https://www.desmos.com/api/v1.12/; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; worker-src 'self' blob:; font-src 'self' data: https://www.desmos.com; connect-src 'self' ws://${host}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    );
    const deny = () => reply(res, { status: 'error', code: 'UNAUTHORIZED' }, 403);
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin))
      return deny();
    if (req.method === 'GET') return serveFile(res, req.url ?? '');
    if (req.method !== 'POST' || req.headers['content-type'] !== 'application/json') return deny();
    const ipc = req.url === '/rpc';
    if (ipc) {
      if (req.headers.authorization !== 'Bearer ' + opts.token || req.headers.origin) return deny();
    } else if (req.headers.origin !== origin || req.headers['x-desmos-workspace'] !== '1') return deny();
    if (req.url === '/pair') {
      const { graphId, headless } = pairing.parse(await body(req));
      if (headless && !runner) return deny();
      store.get(graphId);
      return reply(res, { apiKey, token: hub.pair(graphId, headless) });
    }
    if (!ipc && req.url !== '/api') return deny();
    const { name, args } = input.parse(await body(req));
    if (ipc && name === 'status')
      return reply(res, {
        status: 'ok',
        origin,
        pid: process.pid,
        headless: !!runner,
        demo: apiKey === DEMO,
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
  return {
    origin,
    service,
    async close() {
      const closed = new Promise<void>((done) => server.close(() => done()));
      await service.checkpointAll();
      server.closeAllConnections();
      hub.close();
      await runner?.close();
      await service.drain();
      await closed;
      store.close();
    },
  };
}
