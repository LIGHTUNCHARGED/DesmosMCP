import { randomUUID, randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import {
  Adapter,
  Command,
  Fault,
  Hello,
  Incoming,
  MAX_BYTES,
  Notice,
  Reply,
  VERSION,
} from './protocol.js';
import { GraphService } from './service.js';

type Pending = { resolve: (r: Reply) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };
class Remote implements Adapter {
  private calls = new Map<string, Pending>();
  private envelope;
  constructor(
    readonly hello: Hello,
    private socket: WebSocket,
    private timeout: number,
  ) {
    this.envelope = { protocolVersion: VERSION, sessionId: hello.sessionId, epoch: hello.epoch };
  }
  request(params: Command): Promise<Reply> {
    if (this.socket.readyState !== WebSocket.OPEN)
      throw new Fault('DISCONNECTED', 'Calculator disconnected');
    const requestId = randomUUID();
    const body = JSON.stringify({ ...this.envelope, type: 'request', requestId, params });
    if (Buffer.byteLength(body) > MAX_BYTES)
      throw new Fault('INVALID_INPUT', 'Request exceeds bridge limit');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.calls.delete(requestId);
        reject(new Fault('BRIDGE_TIMEOUT', 'Calculator did not respond in time'));
      }, this.timeout);
      this.calls.set(requestId, { resolve, reject, timer });
      this.socket.send(body);
    });
  }
  response(id: string, result: Reply) {
    const call = this.calls.get(id);
    if (!call) return;
    clearTimeout(call.timer);
    this.calls.delete(id);
    call.resolve(result);
  }
  notify(n: Notice) {
    if (this.socket.readyState === WebSocket.OPEN)
      this.socket.send(JSON.stringify({ ...this.envelope, type: 'graph.committed', ...n }));
  }
  disconnect(reason: string) {
    for (const p of this.calls.values()) {
      clearTimeout(p.timer);
      p.reject(new Fault('DISCONNECTED', 'Calculator disconnected'));
    }
    this.calls.clear();
    this.socket.close(4001, reason);
  }
}

export function bridge(server: Server, service: GraphService, timeout = 12_000) {
  const ws = new WebSocketServer({ noServer: true, maxPayload: MAX_BYTES, perMessageDeflate: false });
  const pairs = new Map<string, { id: string; headless: boolean; expires: number }>();
  const pair = (id: string, headless = false) => {
    if (pairs.size >= 256) throw new Fault('GRAPH_BUSY', 'Too many pending pairings');
    const token = randomBytes(32).toString('base64url');
    pairs.set(token, { id, headless, expires: Date.now() + 60_000 });
    return token;
  };
  const expiry = setInterval(() => {
    for (const [key, p] of pairs) if (p.expires < Date.now()) pairs.delete(key);
  }, 10000);
  expiry.unref();
  server.on('upgrade', (req, socket, head) => {
    const deny = () => {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    };
    if (
      req.headers.origin !== service.origin ||
      req.headers.host !== new URL(service.origin).host ||
      !req.url?.startsWith('/ws?') ||
      ws.clients.size >= 32
    )
      return deny();
    const url = new URL(req.url, service.origin);
    const token = url.searchParams.get('token') ?? '';
    const p = pairs.get(token);
    if (!p || p.expires < Date.now() || p.id !== url.searchParams.get('session')) return deny();
    pairs.delete(token);
    ws.handleUpgrade(req, socket, head, (sock) => {
      let a: Remote | undefined;
      let lastSeen = Date.now();
      const watchdog = setInterval(() => {
        if (!a || Date.now() - lastSeen > 45000) sock.terminate();
      }, 10000);
      sock.on('error', () => sock.terminate());
      sock.on('close', () => {
        clearInterval(watchdog);
        if (a) {
          service.detach(a);
          a.disconnect('Disconnected');
        }
      });
      sock.on('pong', () => {
        lastSeen = Date.now();
      });
      sock.on('message', (bytes, binary) => {
        try {
          if (binary) throw new Error();
          const data: unknown = JSON.parse(bytes.toString());
          if (!a) {
            const hello = Hello.parse(data);
            if (hello.sessionId !== p.id || hello.kind !== (p.headless ? 'headless' : 'web-app'))
              throw new Error();
            const remote = (a = new Remote(hello, sock, timeout));
            void service
              .attach(remote)
              .then(() => {
                if (sock.readyState !== WebSocket.OPEN) service.detach(remote);
              })
              .catch((e) => remote.disconnect(e instanceof Fault ? e.code : 'Could not attach'));
            return;
          }
          const msg = Incoming.parse(data);
          if (msg.sessionId !== p.id || msg.epoch !== a.hello.epoch) throw new Error();
          lastSeen = Date.now();
          if (msg.type === 'response') a.response(msg.requestId, msg.result);
          else if (msg.type === 'event.stateChanged') {
            void service
              .changed(a, msg.eventSequence)
              .catch(() => sock.close(4010, 'Reconcile changes'));
          } else sock.ping();
        } catch {
          sock.close(4002, 'Invalid bridge message');
        }
      });
    });
  });
  return {
    pair,
    revoke(id: string) {
      for (const [token, pair] of pairs) if (pair.id === id) pairs.delete(token);
    },
    close() {
      clearInterval(expiry);
      for (const client of ws.clients) client.terminate();
      ws.close();
    },
  };
}
