import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { z } from 'zod/v4';
import { bridge } from './bridge.js';
import { DomainError } from './domain.js';
import { Headless } from './headless.js';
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
    status;
    constructor(status, code, message) {
        super(code, message);
        this.status = status;
    }
}
function hasDuplicateHeaders(req) {
    const seen = new Set();
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i].toLowerCase();
        if (!UNIQUE_HEADERS.has(name))
            continue;
        if (seen.has(name))
            return true;
        seen.add(name);
    }
    return false;
}
function validBearer(header, expected) {
    if (!header?.startsWith('Bearer '))
        return false;
    const actual = createHash('sha256').update(header.slice(7)).digest();
    const target = createHash('sha256').update(expected).digest();
    return timingSafeEqual(actual, target);
}
async function body(req, maxBytes = MAX_BYTES) {
    const lengthHeader = req.headers['content-length'];
    const encodingHeader = req.headers['transfer-encoding'];
    if (lengthHeader !== undefined && encodingHeader !== undefined)
        throw new HttpFault(400, 'INVALID_INPUT', 'Conflicting length headers');
    if (encodingHeader !== undefined && encodingHeader.toLowerCase() !== 'chunked')
        throw new HttpFault(400, 'INVALID_INPUT', 'Unsupported transfer encoding');
    if (lengthHeader !== undefined) {
        if (!/^\d+$/.test(lengthHeader))
            throw new HttpFault(400, 'INVALID_INPUT', 'Invalid content-length');
        if (Number(lengthHeader) > maxBytes)
            throw new HttpFault(413, 'INVALID_INPUT', `Request exceeds ${maxBytes} bytes`);
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size > maxBytes)
            throw new HttpFault(413, 'INVALID_INPUT', `Request exceeds ${maxBytes} bytes`);
        chunks.push(buf);
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }
    catch {
        throw new HttpFault(400, 'INVALID_INPUT', 'Expected JSON');
    }
}
function reply(res, value, status = 200, close = false) {
    if (res.writableEnded || res.destroyed)
        return;
    if (res.headersSent) {
        res.destroy();
        return;
    }
    const payload = Buffer.from(JSON.stringify(value));
    const headers = {
        'content-type': 'application/json',
        'content-length': payload.length,
    };
    if (close)
        headers.connection = 'close';
    res.writeHead(status, headers).end(payload);
}
async function serveFile(res, path) {
    let file;
    if (path === '/' || /^\/session\/[a-f0-9-]{36}$/.test(path))
        file = 'index.html';
    else if (/^\/assets\/[\w.-]+\.(css|js)$/.test(path) && !path.includes('..'))
        file = path.slice(1);
    else
        return reply(res, {}, 404);
    const mime = file.endsWith('.js')
        ? 'text/javascript'
        : file.endsWith('.css')
            ? 'text/css'
            : 'text/html';
    const data = await readFile(new URL('./web/' + file, import.meta.url)).catch(() => null);
    if (!data)
        return reply(res, { message: 'Missing frontend build' }, 404);
    if (res.writableEnded || res.destroyed)
        return;
    res
        .writeHead(200, { 'content-type': mime + ';charset=utf-8', 'content-length': data.length })
        .end(data);
}
export async function startDaemon(opts) {
    if (!opts.token)
        throw new Error('Missing daemon token');
    if (opts.timeout !== undefined && (!Number.isFinite(opts.timeout) || opts.timeout <= 0))
        throw new Error('Invalid bridge timeout');
    const version = packageVersion();
    const store = new Store(opts.directory);
    const service = new GraphService(store, '');
    const apiKey = process.env.DESMOS_API_KEY || DEMO;
    if (apiKey === DEMO)
        console.error('Desmos MCP uses the public development key for local personal testing. Set DESMOS_API_KEY for your authorized integration.');
    const server = createServer((req, res) => {
        req.on('error', () => { });
        void handle(req, res).catch((e) => {
            if (e instanceof HttpFault) {
                reply(res, { status: 'error', code: e.code, message: e.message.slice(0, 600) }, e.status, true);
                return;
            }
            const result = e instanceof DomainError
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
    server.on('clientError', (err, socket) => {
        if (socket.destroyed || !socket.writable || err.code === 'ECONNRESET') {
            socket.destroy();
            return;
        }
        const status = err.code === 'HPE_HEADER_OVERFLOW' ? '431 Request Header Fields Too Large' : '400 Bad Request';
        socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
        const timer = setTimeout(() => socket.destroy(), 2000);
        timer.unref();
        socket.once('close', () => clearTimeout(timer));
    });
    const hub = bridge(server, service, opts.timeout);
    const listen = () => new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(opts.port, '127.0.0.1', () => {
            server.off('error', reject);
            resolve();
        });
    });
    let addr;
    try {
        await listen();
        addr = server.address();
        if (!addr || typeof addr === 'string')
            throw new Error('Expected loopback address');
    }
    catch (err) {
        hub.close();
        server.close();
        store.close();
        throw err;
    }
    const host = '127.0.0.1:' + addr.port;
    const origin = (service.origin = 'http://' + host);
    const runner = opts.headless ? new Headless(origin) : undefined;
    if (runner)
        service.startHeadless = (id) => runner.open(id);
    service.releaseGraph = async (id) => {
        hub.revoke(id);
        await runner?.release(id);
    };
    async function handle(req, res) {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self' 'unsafe-eval' https://www.desmos.com/api/v1.12/; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; worker-src 'self' blob:; font-src 'self' data: https://www.desmos.com; connect-src 'self' ws://${host}; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
        const deny = () => reply(res, { status: 'error', code: 'UNAUTHORIZED' }, 403, true);
        const url = req.url;
        if (!url ||
            !url.startsWith('/') ||
            url.length > MAX_URL_LENGTH ||
            url.includes('\\') ||
            CONTROL_CHAR_RE.test(url) ||
            hasDuplicateHeaders(req) ||
            req.headers.host !== host ||
            (req.headers.origin !== undefined && req.headers.origin !== origin))
            return deny();
        if (req.method === 'GET')
            return serveFile(res, url);
        if (req.method !== 'POST' ||
            req.headers['content-type'] !== 'application/json' ||
            req.headers['sec-fetch-site'] === 'cross-site')
            return deny();
        const ipc = url === '/rpc';
        if (ipc) {
            if (!validBearer(req.headers.authorization, opts.token) || req.headers.origin !== undefined)
                return deny();
        }
        else if (req.headers.origin !== origin || req.headers['x-desmos-workspace'] !== '1')
            return deny();
        if (url === '/pair') {
            const { graphId, headless } = pairing.parse(await body(req, MAX_PAIR_BYTES));
            if (headless && !runner)
                return deny();
            store.get(graphId);
            return reply(res, { apiKey, token: hub.pair(graphId, headless) });
        }
        if (!ipc && url !== '/api')
            return deny();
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
        const parsed = !ipc && name === 'pause_access'
            ? z.strictObject({ graphId: z.uuid(), paused: z.boolean() }).parse(args)
            : !ipc && name === 'export_image'
                ? z.strictObject({ graphId: z.uuid(), format: z.enum(['png', 'svg']) }).parse(args)
                : parseTool(name, args);
        reply(res, await service.run(name, parsed, ipc ? 'mcp' : 'user'));
    }
    let closing;
    return {
        origin,
        service,
        close() {
            return (closing ??= (async () => {
                const closed = new Promise((done) => server.close(() => done()));
                server.closeIdleConnections();
                await service.checkpointAll();
                hub.close();
                server.closeAllConnections();
                await runner?.close();
                await service.drain();
                await closed;
                store.close();
            })());
        },
    };
}
//# sourceMappingURL=daemon.js.map