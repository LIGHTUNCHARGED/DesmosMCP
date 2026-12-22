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

type Runtime = Awaited<ReturnType<typeof startDaemon>>;
type Slot = { ready: Promise<Runtime>; users: number; last: number; closing?: Promise<void> };
export const identity = (user: Principal, project: string) =>
  JSON.stringify([user.issuer, user.subject, project]);
export const scopes = ['graphs:read', 'graphs:write', 'graphs:delete'];

export class Tenants {
  private workers = new Map<string, Slot>();
  private sweep: NodeJS.Timeout;
  private closed = false;
  private active = 0;
  constructor(
    private config: RemoteConfig,
    private directory: string,
    private publicOrigin: string,
  ) {
    this.sweep = setInterval(() => this.reap(), Math.min(config.idleMs, 30000));
    this.sweep.unref();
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
      if (!slot.users && Date.now() - slot.last >= this.config.idleMs)
        void this.retire(key, slot).catch(() => console.error('Workspace cleanup failed'));
  }
  private async acquire(user: Principal, signal: AbortSignal): Promise<Slot> {
    signal.throwIfAborted();
    if (this.closed) throw new Fault('GRAPH_BUSY', 'Service is draining');
    if (this.active >= this.config.concurrency)
      throw new Fault('GRAPH_BUSY', 'Workspace busy. Retry later.');
    const key = identity(user, this.config.project);
    let slot = this.workers.get(key);
    if (!slot) {
      if (this.workers.size >= this.config.maxWorkspaces) {
        const oldest = [...this.workers]
          .filter(([, entry]) => entry.users === 0 && !entry.closing)
          .sort((a, b) => a[1].last - b[1].last)[0];
        if (!oldest) throw new Fault('GRAPH_BUSY', 'Workspace limit reached. Retry later.');
        await this.retire(...oldest);
        // Re-evaluate capacity and identity after the asynchronous checkpoint.
        return this.acquire(user, signal);
      }
      slot = { ready: this.startup(user), last: Date.now(), users: 0 };
      this.workers.set(key, slot);
      slot.ready.catch(() => {
        if (this.workers.get(key) === slot) this.workers.delete(key);
      });
    }
    if (
      slot.closing ||
      this.active >= this.config.concurrency ||
      slot.users >= Math.min(8, this.config.concurrency)
    )
      throw new Fault('GRAPH_BUSY', 'Workspace busy. Retry later.');
    slot.users++;
    this.active++;
    return slot;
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
      let slot: Slot | undefined;
      try {
        const args = special
          ? (name === 'pause_access'
              ? z.strictObject({ graphId: z.uuid(), paused: z.boolean() })
              : z.strictObject({ graphId: z.uuid(), format: z.enum(['png', 'svg']) })
            ).parse(input)
          : parseTool(name, input);
        signal.throwIfAborted();
        slot = await this.acquire(user, signal);
        const { service } = await slot.ready;
        signal.throwIfAborted();
        const result = await service.run(name, args, actor, signal);
        if (
          this.config.prewarm &&
          ['create_graph', 'create_session', 'import_graph'].includes(name) &&
          result.status === 'applied' &&
          typeof result.graphId === 'string' &&
          !signal.aborted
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
        return failure(err);
      } finally {
        if (slot) {
          slot.users--;
          this.active--;
          slot.last = Date.now();
        }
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
  async close() {
    this.closed = true;
    clearInterval(this.sweep);
    const until = Date.now() + this.config.deadline;
    while (this.active && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    await Promise.all([...this.workers].map(([key, slot]) => this.retire(key, slot)));
  }
}
