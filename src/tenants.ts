import { randomBytes } from 'node:crypto';
import { startDaemon } from './daemon.js';
import type { Principal } from './oauth.js';
import type { RemoteConfig } from './remote-config.js';
import { Fault } from './protocol.js';
import { Store, type Result } from './store.js';
import { failure } from './service.js';
import { parseTool, type Dispatch } from './tools.js';
import { scopeFor } from './transport.js';
import { z } from 'zod/v4';

type Runtime = {
  service: Pick<Awaited<ReturnType<typeof startDaemon>>['service'], 'run'>;
  close: () => Promise<void>;
};
type Startup = (user: Principal) => Promise<Runtime>;
type Slot = { ready: Promise<Runtime>; users: number; last: number; closing?: Promise<void> };
export const identity = (user: Principal, project: string) =>
  JSON.stringify([user.issuer, user.subject, project]);
export const scopes = ['graphs:read', 'graphs:write', 'graphs:delete'];

function waitFor<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export class Tenants {
  private workers = new Map<string, Slot>();
  private owners = new Map<string, number>();
  private sweep: NodeJS.Timeout;
  private closed = false;
  private draining?: Promise<void>;
  private active = 0;
  constructor(
    private config: RemoteConfig,
    private directory: string,
    private publicOrigin: string,
    private start?: Startup,
  ) {
    this.sweep = setInterval(() => this.reap(), Math.min(config.idleMs, 30000));
    this.sweep.unref();
  }
  private ownerLimit() {
    // Reserve room for a second tenant whenever global capacity is >= 2.
    return Math.max(1, Math.min(8, Math.floor(this.config.concurrency / 2)));
  }
  private async launch(user: Principal): Promise<Runtime> {
    return this.start ? this.start(user) : this.startup(user);
  }
  private async startup(user: Principal) {
    const c = this.config;
    const store = new Store(this.directory, {
      issuer: user.issuer,
      subject: user.subject,
      project: c.project,
      maxGraphs: c.storedGraphs,
      maxBytes: c.maxBytes,
    });
    try {
      return await startDaemon({
        directory: this.directory,
        port: 0,
        token: randomBytes(32).toString('hex'),
        headless: true,
        remote: {
          store,
          maxGraphs: c.maxGraphs,
          idleMs: c.idleMs,
          development: c.dev,
          apiKey: c.apiKey,
        },
      });
    } catch (err) {
      try {
        store.close();
      } catch {
        /* Already closed by daemon setup. */
      }
      throw err;
    }
  }
  private retire(key: string, slot: Slot) {
    return (slot.closing ??= slot.ready
      .then(
        (runtime) => runtime.close(),
        () => {},
      )
      .finally(() => {
        if (this.workers.get(key) === slot) this.workers.delete(key);
      }));
  }
  private reap() {
    for (const [key, slot] of this.workers)
      if (!slot.users && !slot.closing && Date.now() - slot.last >= this.config.idleMs)
        void this.retire(key, slot).catch(() => console.error('Workspace cleanup failed'));
  }
  private release(key: string, slot?: Slot) {
    if (slot) {
      slot.users--;
      slot.last = Date.now();
    }
    this.active--;
    const next = (this.owners.get(key) ?? 1) - 1;
    if (next <= 0) this.owners.delete(key);
    else this.owners.set(key, next);
  }
  private async waitClose(closing: Promise<void>, signal: AbortSignal) {
    try {
      await waitFor(closing, signal);
    } catch (err) {
      if (signal.aborted) throw err;
      console.error('Workspace cleanup failed');
      throw new Fault('GRAPH_BUSY', 'Workspace busy. Retry later.');
    }
  }
  private async acquire(user: Principal, key: string, signal: AbortSignal): Promise<Slot> {
    signal.throwIfAborted();
    if (this.closed) throw new Fault('GRAPH_BUSY', 'Service is draining');
    const count = this.owners.get(key) ?? 0;
    if (this.active >= this.config.concurrency || count >= this.ownerLimit())
      throw new Fault('GRAPH_BUSY', 'Workspace busy. Retry later.');
    this.active++;
    this.owners.set(key, count + 1);
    try {
      let waited = false;
      let evicted = false;
      while (true) {
        signal.throwIfAborted();
        if (this.closed) throw new Fault('GRAPH_BUSY', 'Service is draining');
        let slot = this.workers.get(key);
        if (!slot) {
          if (this.workers.size >= this.config.maxWorkspaces) {
            const closing = !waited
              ? [...this.workers.values()].find((entry) => entry.closing)
              : undefined;
            if (closing?.closing) {
              waited = true;
              await this.waitClose(closing.closing, signal);
              continue;
            }
            if (evicted) throw new Fault('GRAPH_BUSY', 'Workspace limit reached. Retry later.');
            const oldest = [...this.workers]
              .filter(([, entry]) => entry.users === 0 && !entry.closing)
              .sort((a, b) => a[1].last - b[1].last)[0];
            if (!oldest) throw new Fault('GRAPH_BUSY', 'Workspace limit reached. Retry later.');
            evicted = true;
            await this.waitClose(this.retire(...oldest), signal);
            continue;
          }
          const created: Slot = { ready: this.launch(user), last: Date.now(), users: 0 };
          this.workers.set(key, created);
          created.ready.catch(() => {
            if (this.workers.get(key) === created && !created.closing) this.workers.delete(key);
          });
          slot = created;
        }
        if (slot.closing) {
          if (waited) throw new Fault('GRAPH_BUSY', 'Workspace busy. Retry later.');
          waited = true;
          await this.waitClose(slot.closing, signal);
          continue;
        }
        slot.users++;
        return slot;
      }
    } catch (err) {
      this.release(key);
      throw err;
    }
  }
  get size() {
    return this.workers.size;
  }
  dispatch(user: Principal, actor: 'mcp' | 'user', signal: AbortSignal): Dispatch {
    return async (name, input) => {
      const manual = actor === 'user';
      const special =
        manual && name === 'pause_access'
          ? 'graphs:write'
          : manual && name === 'export_image'
            ? 'graphs:read'
            : undefined;
      const required = special ?? scopeFor(name);
      if (!required || !user.scopes.includes(required))
        return {
          status: 'error',
          code: 'UNAUTHORIZED',
          message: 'Permission required',
          requiredScope: required,
        };
      const key = identity(user, this.config.project);
      let slot: Slot | undefined;
      try {
        const args = special
          ? (name === 'pause_access'
              ? z.strictObject({ graphId: z.uuid(), paused: z.boolean() })
              : z.strictObject({ graphId: z.uuid(), format: z.enum(['png', 'svg']) })
            ).parse(input)
          : parseTool(name, input);
        signal.throwIfAborted();
        slot = await this.acquire(user, key, signal);
        const { service } = await waitFor(slot.ready, signal);
        signal.throwIfAborted();
        if (this.closed) throw new Fault('GRAPH_BUSY', 'Service is draining');
        const result = await service.run(name, args, actor, signal);
        if (
          this.config.prewarm &&
          ['create_graph', 'create_session', 'import_graph'].includes(name) &&
          result.status === 'applied' &&
          typeof result.graphId === 'string' &&
          !signal.aborted &&
          !this.closed
        ) {
          const validation = await service.run(
            'validate_graph',
            { graphId: result.graphId },
            actor,
            signal,
          );
          if (validation.status === 'ok') return this.external({ ...validation, status: 'applied' });
          // The graph is already durable. A cold browser failure must not
          // encourage an agent to retry creation and duplicate the graph.
          return this.external({
            ...result,
            live: false,
            calculatorError: validation.code ?? 'SESSION_NOT_READY',
          });
        }
        return this.external(result);
      } catch (err) {
        // Don't turn an aborted wait into a storage failure or mislabel a
        // mutation that might already have reached the calculator.
        if (signal.aborted && err === signal.reason) {
          return failure(new Fault('REQUEST_CANCELLED', 'Request cancelled before dispatch'));
        }
        return failure(err);
      } finally {
        if (slot) this.release(key, slot);
      }
    };
  }
  private external(result: Result): Result {
    // Replace even replayed receipts. The private worker origin is never a graph link.
    const { url, adapterId, ...safe } = result;
    if (url && typeof result.graphId === 'string')
      safe.url = this.publicOrigin + '/session/' + encodeURIComponent(result.graphId);
    return safe;
  }
  close() {
    return (this.draining ??= (async () => {
      this.closed = true;
      clearInterval(this.sweep);
      const until = Date.now() + this.config.deadline;
      while (this.active && Date.now() < until)
        await new Promise((r) => setTimeout(r, Math.min(50, Math.max(0, until - Date.now()))));
      await Promise.all([...this.workers].map(([key, slot]) => this.retire(key, slot)));
    })());
  }
}
