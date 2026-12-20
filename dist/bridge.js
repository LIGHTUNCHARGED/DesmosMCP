import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { z } from 'zod/v4';
import { Fault, Hello, Incoming, MAX_BYTES, VERSION, } from './protocol.js';
const MAX_PAIRINGS = 256;
const MAX_PAIRINGS_PER_GRAPH = 32;
const PAIR_TTL_MS = 60_000;
const MAX_CLIENTS = 32;
const MAX_PENDING_CALLS = 32;
const MAX_BUFFERED_BYTES = MAX_BYTES * 2;
const MAX_UPGRADE_URL_LENGTH = 512;
const HELLO_TIMEOUT_MS = 5_000;
const WATCHDOG_INTERVAL_MS = 10_000;
const PING_INTERVAL_MS = 5_000;
const PROACTIVE_PING_IDLE_MS = 15_000;
const CLOSE_GRACE_MS = 2_000;
const MAX_CLOSE_REASON_BYTES = 123;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const UPGRADE_UNIQUE_HEADERS = new Set([
    'host',
    'origin',
    'upgrade',
    'sec-websocket-key',
    'sec-websocket-version',
]);
function hasDuplicateHeaders(req) {
    const seen = new Set();
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i].toLowerCase();
        if (!UPGRADE_UNIQUE_HEADERS.has(name))
            continue;
        if (seen.has(name))
            return true;
        seen.add(name);
    }
    return false;
}
function hashToken(token) {
    return createHash('sha256').update(token).digest();
}
function rawToString(bytes) {
    if (Buffer.isBuffer(bytes))
        return bytes.toString('utf8');
    if (Array.isArray(bytes))
        return Buffer.concat(bytes).toString('utf8');
    return Buffer.from(bytes).toString('utf8');
}
function truncateReason(reason) {
    const buf = Buffer.from(reason, 'utf8');
    if (buf.length <= MAX_CLOSE_REASON_BYTES)
        return reason;
    let end = 0;
    for (const ch of reason) {
        const size = Buffer.byteLength(ch, 'utf8');
        if (end + size > MAX_CLOSE_REASON_BYTES)
            break;
        end += size;
    }
    return buf.subarray(0, end).toString('utf8');
}
function terminateAfterGrace(socket) {
    const timer = setTimeout(() => socket.terminate(), CLOSE_GRACE_MS);
    timer.unref();
    socket.once('close', () => clearTimeout(timer));
}
function closeSocketWithGrace(socket, code, reason) {
    if (socket.readyState === WebSocket.OPEN) {
        socket.close(code, truncateReason(reason));
        terminateAfterGrace(socket);
    }
    else if (socket.readyState === WebSocket.CONNECTING) {
        socket.terminate();
    }
}
class Remote {
    hello;
    socket;
    timeout;
    onClosedNotify;
    calls = new Map();
    closed = false;
    envelope;
    constructor(hello, socket, timeout, onClosedNotify) {
        this.hello = hello;
        this.socket = socket;
        this.timeout = timeout;
        this.onClosedNotify = onClosedNotify;
        this.envelope = { protocolVersion: VERSION, sessionId: hello.sessionId, epoch: hello.epoch };
    }
    get isClosed() {
        return this.closed;
    }
    fail(id, err) {
        const call = this.calls.get(id);
        if (!call)
            return;
        clearTimeout(call.timer);
        this.calls.delete(id);
        call.reject(err);
    }
    request(params) {
        if (this.closed || this.socket.readyState !== WebSocket.OPEN)
            return Promise.reject(new Fault('DISCONNECTED', 'Calculator disconnected'));
        if (this.calls.size >= MAX_PENDING_CALLS)
            return Promise.reject(new Fault('GRAPH_BUSY', 'Too many in-flight bridge requests'));
        const requestId = randomUUID();
        const body = JSON.stringify({ ...this.envelope, type: 'request', requestId, params });
        const bytes = Buffer.byteLength(body);
        if (bytes > MAX_BYTES)
            return Promise.reject(new Fault('INVALID_INPUT', 'Request exceeds bridge limit'));
        if (this.socket.bufferedAmount + bytes > MAX_BUFFERED_BYTES) {
            this.disconnect('Backpressure limit');
            return Promise.reject(new Fault('DISCONNECTED', 'Calculator connection stalled'));
        }
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.fail(requestId, new Fault('BRIDGE_TIMEOUT', 'Calculator did not respond in time'));
            }, this.timeout);
            this.calls.set(requestId, { resolve, reject, timer });
            this.socket.send(body, (err) => {
                if (err)
                    this.fail(requestId, new Fault('DISCONNECTED', 'Calculator disconnected'));
            });
        });
    }
    response(id, result) {
        const call = this.calls.get(id);
        if (!call)
            return;
        clearTimeout(call.timer);
        this.calls.delete(id);
        call.resolve(result);
    }
    notify(n) {
        if (this.closed) {
            // Close happened between hydrate reply and attach registering the session.
            this.onClosedNotify();
            return;
        }
        if (this.socket.readyState !== WebSocket.OPEN)
            return;
        const body = JSON.stringify({ ...this.envelope, type: 'graph.committed', ...n });
        const bytes = Buffer.byteLength(body);
        if (bytes > MAX_BYTES)
            return;
        if (this.socket.bufferedAmount + bytes > MAX_BUFFERED_BYTES) {
            this.disconnect('Backpressure limit');
            return;
        }
        this.socket.send(body, (err) => {
            if (err)
                this.disconnect('Disconnected');
        });
    }
    disconnect(reason, code = 4001, immediate = false) {
        if (this.closed) {
            if (immediate)
                this.socket.terminate();
            return;
        }
        this.closed = true;
        for (const p of this.calls.values()) {
            clearTimeout(p.timer);
            p.reject(new Fault('DISCONNECTED', 'Calculator disconnected'));
        }
        this.calls.clear();
        if (immediate)
            this.socket.terminate();
        else
            closeSocketWithGrace(this.socket, code, reason);
    }
}
export function bridge(server, service, timeout = 12_000) {
    if (!Number.isFinite(timeout) || timeout <= 0)
        throw new RangeError('Invalid bridge timeout');
    const idleTimeout = Math.max(45_000, timeout + 15_000);
    const ws = new WebSocketServer({ noServer: true, maxPayload: MAX_BYTES, perMessageDeflate: false });
    const pairs = new Map();
    const remotes = new Set();
    let closed = false;
    let upgrading = 0;
    const prunePairs = (now = Date.now()) => {
        for (const [key, entry] of pairs)
            if (entry.expires <= now)
                pairs.delete(key);
    };
    const pair = (id, headless = false) => {
        if (closed)
            throw new Fault('DISCONNECTED', 'Bridge closed');
        if (!z.uuid().safeParse(id).success)
            throw new Fault('INVALID_INPUT', 'Invalid graphId');
        const now = Date.now();
        prunePairs(now);
        let forGraph = 0;
        for (const entry of pairs.values())
            if (entry.id === id)
                forGraph++;
        if (pairs.size >= MAX_PAIRINGS || forGraph >= MAX_PAIRINGS_PER_GRAPH)
            throw new Fault('GRAPH_BUSY', 'Too many pending pairings');
        const token = randomBytes(32).toString('base64url');
        const digest = hashToken(token);
        pairs.set(digest.toString('hex'), { id, headless, digest, expires: now + PAIR_TTL_MS });
        return token;
    };
    const expiry = setInterval(() => prunePairs(), WATCHDOG_INTERVAL_MS);
    expiry.unref();
    const onUpgrade = (req, socket, head) => {
        const onSocketError = () => socket.destroy();
        socket.once('error', onSocketError);
        const deny = () => {
            if (socket.destroyed)
                return;
            socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
            const timer = setTimeout(() => socket.destroy(), CLOSE_GRACE_MS);
            timer.unref();
            socket.once('close', () => clearTimeout(timer));
        };
        if (closed || !service.origin)
            return deny();
        let expectedHost;
        try {
            expectedHost = new URL(service.origin).host;
        }
        catch {
            return deny();
        }
        if (req.method !== 'GET' ||
            !req.url ||
            req.url.length > MAX_UPGRADE_URL_LENGTH ||
            !req.url.startsWith('/ws?') ||
            hasDuplicateHeaders(req) ||
            req.headers.origin !== service.origin ||
            req.headers.host !== expectedHost ||
            req.headers['sec-fetch-site'] === 'cross-site' ||
            ws.clients.size + upgrading >= MAX_CLIENTS)
            return deny();
        let url;
        try {
            url = new URL(req.url, service.origin);
        }
        catch {
            return deny();
        }
        if (url.origin !== service.origin ||
            url.pathname !== '/ws' ||
            url.hash !== '' ||
            url.searchParams.getAll('token').length !== 1 ||
            url.searchParams.getAll('session').length !== 1)
            return deny();
        for (const key of url.searchParams.keys())
            if (key !== 'token' && key !== 'session')
                return deny();
        const token = url.searchParams.get('token');
        const session = url.searchParams.get('session');
        if (!TOKEN_RE.test(token) || !z.uuid().safeParse(session).success)
            return deny();
        const now = Date.now();
        prunePairs(now);
        const digest = hashToken(token);
        const key = digest.toString('hex');
        const p = pairs.get(key);
        if (!p || p.expires <= now || p.id !== session || !timingSafeEqual(p.digest, digest))
            return deny();
        pairs.delete(key);
        upgrading++;
        let released = false;
        const releaseUpgrade = () => {
            if (released)
                return;
            released = true;
            upgrading--;
        };
        socket.once('close', releaseUpgrade);
        ws.handleUpgrade(req, socket, head, (sock) => {
            releaseUpgrade();
            socket.off('error', onSocketError);
            if (closed) {
                sock.terminate();
                return;
            }
            let a;
            let closing = false;
            let lastSeen = Date.now();
            let lastPing = 0;
            const sendPing = (at) => {
                if (sock.readyState !== WebSocket.OPEN || at - lastPing < PING_INTERVAL_MS)
                    return;
                lastPing = at;
                sock.ping(undefined, undefined, (err) => {
                    if (err)
                        sock.terminate();
                });
            };
            const helloTimer = setTimeout(() => {
                if (a || closing)
                    return;
                closing = true;
                closeSocketWithGrace(sock, 4002, 'Hello timeout');
            }, HELLO_TIMEOUT_MS);
            helloTimer.unref();
            const watchdog = setInterval(() => {
                const at = Date.now();
                if (!a || at - lastSeen > idleTimeout) {
                    closing = true;
                    if (a)
                        a.disconnect('Heartbeat timeout', 4001, true);
                    else
                        sock.terminate();
                    return;
                }
                if (at - lastSeen > PROACTIVE_PING_IDLE_MS)
                    sendPing(at);
            }, WATCHDOG_INTERVAL_MS);
            watchdog.unref();
            sock.on('error', (err) => {
                if (err.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') {
                    closing = true;
                    terminateAfterGrace(sock);
                    return;
                }
                sock.terminate();
            });
            sock.on('close', () => {
                closing = true;
                clearTimeout(helloTimer);
                clearInterval(watchdog);
                if (a) {
                    remotes.delete(a);
                    service.detach(a);
                    a.disconnect('Disconnected');
                }
            });
            sock.on('pong', () => {
                lastSeen = Date.now();
            });
            sock.on('message', (bytes, binary) => {
                if (closing || sock.readyState !== WebSocket.OPEN)
                    return;
                try {
                    if (binary)
                        throw new Error();
                    const data = JSON.parse(rawToString(bytes));
                    if (!a) {
                        const hello = Hello.parse(data);
                        if (hello.sessionId !== p.id || hello.kind !== (p.headless ? 'headless' : 'web-app'))
                            throw new Error();
                        clearTimeout(helloTimer);
                        lastSeen = Date.now();
                        const remote = new Remote(hello, sock, timeout, () => service.detach(remote));
                        a = remote;
                        remotes.add(remote);
                        void service
                            .attach(remote)
                            .then(() => {
                            if (remote.isClosed || sock.readyState !== WebSocket.OPEN)
                                service.detach(remote);
                        })
                            .catch((e) => {
                            closing = true;
                            remote.disconnect(e instanceof Fault ? e.code : 'Could not attach');
                        });
                        return;
                    }
                    const msg = Incoming.parse(data);
                    if (msg.sessionId !== p.id || msg.epoch !== a.hello.epoch)
                        throw new Error();
                    const at = Date.now();
                    lastSeen = at;
                    if (msg.type === 'response')
                        a.response(msg.requestId, msg.result);
                    else if (msg.type === 'event.stateChanged') {
                        const remote = a;
                        void service.changed(remote, msg.eventSequence).catch(() => {
                            closing = true;
                            remote.disconnect('Reconcile changes', 4010);
                        });
                    }
                    else
                        sendPing(at);
                }
                catch {
                    closing = true;
                    clearTimeout(helloTimer);
                    if (a)
                        a.disconnect('Invalid bridge message', 4002);
                    else
                        closeSocketWithGrace(sock, 4002, 'Invalid bridge message');
                }
            });
        });
    };
    server.on('upgrade', onUpgrade);
    return {
        pair,
        revoke(id) {
            for (const [token, entry] of pairs)
                if (entry.id === id)
                    pairs.delete(token);
        },
        close() {
            if (closed)
                return;
            closed = true;
            server.off('upgrade', onUpgrade);
            clearInterval(expiry);
            pairs.clear();
            for (const remote of remotes) {
                service.detach(remote);
                remote.disconnect('Server closed', 4001, true);
            }
            remotes.clear();
            for (const client of ws.clients)
                client.terminate();
            ws.close();
        },
    };
}
//# sourceMappingURL=bridge.js.map