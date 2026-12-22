import { randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod/v4';
import {
  applyOperations,
  Bounds,
  canonicalJson,
  DomainError,
  EvaluateLatex,
  ExportDocument,
  ExpressionId,
  formatZodIssues,
  GraphExpression,
  GraphSpec,
  IdempotencyKey,
  isPlainRecord,
  LIMITS,
  normalizeTickerMinStep,
  Operation,
  SnapshotId,
  SnapshotLabel,
  validateBatchSize,
  validateNativeState,
  validateSpecSize,
} from './domain.js';
import { Adapter, Capability, Command, errors, Fault, Reply } from './protocol.js';
import { Graph, portable, Result, Store, unpack } from './store.js';

export const MAX_QUEUE_DEPTH = 32;
const MAX_CHANGE_FLUSH_PASSES = 4;

const INFO_ERROR_CODES = new Set([
  'REVISION_CONFLICT',
  'SESSION_NOT_READY',
  'UNSUPPORTED_CAPABILITY',
  'EXECUTION_UNCERTAIN',
  'EXPRESSION_ERROR',
]);

const writes = new Set([
  'apply_operations',
  'batch_mutate',
  'upsert_expressions',
  'delete_expressions',
  'add_expression',
  'update_expression',
  'remove_expression',
  'set_color',
  'set_slider',
  'set_viewport',
  'configure_ticker',
  'update_settings',
  'undo_graph',
  'redo_graph',
  'restore_revision',
  'load_graph',
  'restore_snapshot',
]);
const liveReads = new Set([
  'evaluate_expression',
  'evaluate_math',
  'capture_screenshot',
  'get_screenshot',
  'export_image',
  'validate_graph',
]);
const createNames = ['create_graph', 'create_session', 'import_graph'];

const ScreenshotOptions = z
  .strictObject({
    width: z.int().min(1).max(4096).optional(),
    height: z.int().min(1).max(4096).optional(),
    targetPixelRatio: z.number().finite().min(0.25).max(4).optional(),
    mathBounds: Bounds.optional(),
    format: z.enum(['svg', 'png']).optional(),
  })
  .refine(
    (o) =>
      (o.width ?? 1000) * (o.height ?? 800) * (o.targetPixelRatio ?? 1) ** 2 <=
      LIMITS.maxScreenshotPixels,
    { message: 'Screenshot exceeds 16 megapixels' },
  );

function assertValid(error: string | null) {
  if (error !== null) throw new Fault('INVALID_INPUT', error);
}

function validateFrameBounds(spec: GraphSpec, nativeState: unknown) {
  assertValid(validateSpecSize(spec));
  assertValid(validateNativeState(nativeState));
}

function checkValidationMode(args: Result) {
  if (
    args.validationMode !== undefined &&
    args.validationMode !== 'strict' &&
    args.validationMode !== 'draft'
  )
    throw new Fault('INVALID_INPUT', 'validationMode must be "strict" or "draft"');
}

function sha256Hex(payload: string) {
  return createHash('sha256').update(payload).digest('hex');
}

function buildOp(graphId: string, actor: string, name: string, args: Result) {
  const hasKey = args.idempotencyKey !== undefined;
  const key = hasKey ? IdempotencyKey.parse(args.idempotencyKey) : randomUUID();
  const hash = sha256Hex(canonicalJson([name, args]));
  return { op: { graphId, actor, key, hash }, hasKey };
}

function replayOp(store: Store, op: ReturnType<typeof buildOp>['op'], name: string, args: Result) {
  try {
    return store.replay(op);
  } catch (err) {
    if (!(err instanceof Fault) || err.code !== 'IDEMPOTENCY_CONFLICT') throw err;
    const legacyHash = sha256Hex(JSON.stringify([name, args]));
    if (legacyHash === op.hash) throw err;
    return store.replay({ ...op, hash: legacyHash });
  }
}

function parseImportFrame(raw: unknown) {
  if (!isPlainRecord(raw)) throw new Fault('INVALID_INPUT', 'Expected export document object');
  if (isPlainRecord(raw.spec)) assertValid(validateSpecSize(raw.spec));
  if (raw.nativeState !== undefined && raw.nativeState !== null)
    assertValid(validateNativeState(raw.nativeState));
  return unpack(ExportDocument.parse(raw));
}

function parseCreateFrame(args: Result) {
  if (args.spec !== undefined) {
    if (!isPlainRecord(args.spec)) throw new Fault('INVALID_INPUT', 'spec must be a plain object');
    assertValid(validateSpecSize(args.spec));
    return { spec: args.spec, analysis: {}, nativeState: null };
  }
  const {
    title = 'Untitled graph',
    description,
    expressions = [],
    viewport = { left: -10, right: 10, bottom: -10, top: 10 },
    settings = {},
    ticker,
  } = args;
  const candidate = {
    schemaVersion: '1.0',
    calculatorType: '2d',
    title,
    description,
    expressions,
    viewport,
    settings,
    ticker,
  };
  assertValid(validateSpecSize(candidate));
  return { spec: candidate, analysis: {}, nativeState: null };
}

export function failure(err: unknown): Result {
  if (err instanceof Fault)
    return {
      status: 'error',
      code: err.code,
      message: err.message.slice(0, LIMITS.maxDiagnosticLength),
    };
  if (err instanceof DomainError)
    return {
      status: 'error',
      code: err.code,
      message: err.message.slice(0, LIMITS.maxDiagnosticLength),
    };
  if (err instanceof z.ZodError)
    return {
      status: 'error',
      code: 'INVALID_INPUT',
      message: formatZodIssues(err),
    };
  return { status: 'error', code: 'PERSISTENCE_ERROR', message: 'Could not access workspace data.' };
}

function operations(name: string, args: Result) {
  const { graphId, expectedRevision, validationMode, idempotencyKey, ...body } = args;
  let list: unknown[];
  switch (name) {
    case 'apply_operations':
    case 'batch_mutate':
      if (!Array.isArray(body.operations))
        throw new Fault('INVALID_INPUT', 'operations must be an array');
      list = body.operations;
      break;
    case 'upsert_expressions':
      if (!Array.isArray(body.expressions))
        throw new Fault('INVALID_INPUT', 'expressions must be an array');
      list = (body.expressions as GraphExpression[]).map((expression) => ({
        op: 'upsert_expression',
        expression,
      }));
      break;
    case 'delete_expressions':
      if (!Array.isArray(body.expressionIds))
        throw new Fault('INVALID_INPUT', 'expressionIds must be an array');
      list = (body.expressionIds as string[]).map((expressionId) => ({
        op: 'remove_expression',
        expressionId,
      }));
      break;
    default:
      list = [{ op: name, ...body }];
  }
  assertValid(validateBatchSize(list));
  return z.array(Operation).min(1).max(LIMITS.maxOperationsPerBatch).parse(list);
}
function checkSupport(spec: GraphSpec) {
  for (const e of spec.expressions) {
    const unsupported =
      e.type === 'folder'
        ? e.collapsed || e.hidden
          ? 'collapsed or hidden folders'
          : undefined
        : e.readonly !== undefined
          ? 'readonly'
          : e.type !== 'expression' && e.hidden !== undefined
            ? 'hidden'
            : undefined;
    if (unsupported)
      throw new Fault(
        'UNSUPPORTED_CAPABILITY',
        'The embedded API cannot set ' + unsupported + ' on ' + e.id,
      );
  }
  if (spec.settings.squareAxes !== undefined)
    throw new Fault('UNSUPPORTED_CAPABILITY', 'The embedded API cannot set squareAxes');
}
function needs(ops: Operation[]): Set<Capability> {
  const required = new Set<Capability>(['snapshot', 'restore', 'validate']);
  for (const op of ops) {
    if (op.op === 'set_viewport') {
      required.add('editViewport');
      continue;
    }
    required.add('writeExpressions');
    if (op.op === 'set_slider') required.add('sliders');
    if (op.op === 'configure_ticker') required.add('actions');
    if ('expression' in op) {
      if (op.expression.type === 'table') required.add('tables');
      if (op.expression.type === 'expression' && op.expression.sliderBounds) required.add('sliders');
    }
  }
  return required;
}
interface Attachment {
  adapter: Adapter;
  sequence: number;
}
function requireCaps(a: Adapter, caps: Iterable<Capability>) {
  for (const cap of caps)
    if (!a.hello.capabilities.includes(cap))
      throw new Fault('UNSUPPORTED_CAPABILITY', 'Adapter lacks ' + cap);
}
function expectState(result: Reply, id: string) {
  if (result.kind !== 'state' || result.frame.spec.id !== id || !result.frame.nativeState)
    throw new Fault('EXECUTION_UNCERTAIN', 'Invalid calculator readback');
  return result;
}

export interface GraphServiceOptions {
  headlessOnly?: boolean;
  idleMs?: number;
}

export class GraphService {
  private queues = new Map<string, { tail: Promise<void>; count: number }>();
  private launchWaiters = new Map<string, number>();
  private pendingChanges = new Map<string, { promise: Promise<void>; target: number }>();
  private sessions = new Map<string, Attachment>();
  private launching = new Map<string, Promise<void>>();
  private releasing = new Map<string, Promise<void>>();
  private idleTimers = new Map<string, NodeJS.Timeout>();
  private lastActivity = new Map<string, number>();
  private activeRuns = new Map<string, number>();
  private headlessOnly: boolean;
  private idleMs?: number;
  private stopped = false;
  private storeClosed = false;
  startHeadless?: (id: string) => Promise<void>;
  releaseGraph?: (id: string) => Promise<void>;
  constructor(
    private store: Store,
    public origin: string,
    options: GraphServiceOptions = {},
  ) {
    if (options.idleMs !== undefined && (!Number.isFinite(options.idleMs) || options.idleMs <= 0))
      throw new Error('Invalid idleMs');
    this.headlessOnly = options.headlessOnly ?? false;
    this.idleMs = options.idleMs;
  }
  stopIdle() {
    this.stopped = true;
    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();
    this.lastActivity.clear();
  }
  markStoreClosed() {
    this.storeClosed = true;
    this.stopIdle();
  }
  private clearIdle(id: string) {
    const timer = this.idleTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.idleTimers.delete(id);
    }
  }
  private scheduleIdle(id: string, delayMs: number) {
    this.clearIdle(id);
    if (!this.idleMs || this.stopped || this.storeClosed || !this.sessions.has(id)) return;
    const wait = Math.max(0, Math.ceil(delayMs));
    const timer = setTimeout(() => {
      this.idleTimers.delete(id);
      void this.evictIfIdle(id);
    }, wait);
    timer.unref();
    this.idleTimers.set(id, timer);
  }
  private trackActive(id: string, delta: 1 | -1) {
    if (!this.idleMs) return;
    const next = (this.activeRuns.get(id) ?? 0) + delta;
    if (delta === 1) {
      this.activeRuns.set(id, next);
      if (!this.stopped && !this.storeClosed) this.lastActivity.set(id, Date.now());
      this.clearIdle(id);
      return;
    }
    if (next <= 0) {
      this.activeRuns.delete(id);
      if (!this.stopped && !this.storeClosed && this.sessions.has(id)) {
        this.lastActivity.set(id, Date.now());
        this.scheduleIdle(id, this.idleMs);
      } else {
        this.lastActivity.delete(id);
      }
    } else {
      this.activeRuns.set(id, next);
    }
  }
  private releaseWithTracking(id: string): Promise<void> {
    if (!this.releaseGraph) return Promise.resolve();
    const existing = this.releasing.get(id);
    if (existing) return existing;
    let promise: Promise<void>;
    try {
      promise = Promise.resolve(this.releaseGraph(id));
    } catch (err) {
      return Promise.reject(err);
    }
    const task = promise.finally(() => {
      if (this.releasing.get(id) === task) this.releasing.delete(id);
    });
    this.releasing.set(id, task);
    return task;
  }
  async evictIfIdle(id: string): Promise<boolean> {
    if (!this.idleMs || this.stopped || this.storeClosed) return false;
    const session = this.sessions.get(id);
    if (!session) return false;
    if ((this.activeRuns.get(id) ?? 0) > 0 || this.launching.has(id)) return false;
    const elapsed = Date.now() - (this.lastActivity.get(id) ?? 0);
    if (elapsed < this.idleMs) {
      this.scheduleIdle(id, this.idleMs - elapsed);
      return false;
    }
    let evicted = false;
    await this.serial(
      id,
      async () => {
        if (this.stopped || this.storeClosed) return;
        const current = this.sessions.get(id);
        if (!current || current !== session) return;
        if ((this.activeRuns.get(id) ?? 0) > 0 || this.launching.has(id)) return;
        const currentElapsed = Date.now() - (this.lastActivity.get(id) ?? 0);
        if (currentElapsed < this.idleMs!) {
          this.scheduleIdle(id, this.idleMs! - currentElapsed);
          return;
        }
        let flushSucceeded = false;
        try {
          const graph = this.store.get(id);
          const flushed = await this.flush(graph, current);
          if (!this.storeClosed) this.store.checkpoint(flushed);
          flushSucceeded = true;
        } catch {
          // A hung/crashed browser or concurrently deleted graph leaves committed state intact.
        }
        if (this.stopped || this.storeClosed || this.sessions.get(id) !== current) return;
        if (flushSucceeded) {
          if ((this.activeRuns.get(id) ?? 0) > 0 || this.launching.has(id)) return;
          const postElapsed = Date.now() - (this.lastActivity.get(id) ?? 0);
          if (postElapsed < this.idleMs!) {
            this.scheduleIdle(id, this.idleMs! - postElapsed);
            return;
          }
        }
        this.detach(current.adapter);
        current.adapter.disconnect('Idle evicted');
        await this.releaseWithTracking(id).catch(() => {});
        evicted = true;
      },
      true,
    ).catch(() => {});
    return evicted;
  }
  private async serial<T>(id: string, work: () => Promise<T>, bypassLimit = false) {
    let entry = this.queues.get(id);
    if (!bypassLimit && (entry?.count ?? 0) >= MAX_QUEUE_DEPTH)
      throw new Fault('GRAPH_BUSY', 'Too many queued requests for this graph');
    if (!entry) {
      entry = { tail: Promise.resolve(), count: 0 };
      this.queues.set(id, entry);
    }
    entry.count++;
    const result = entry.tail.then(work);
    entry.tail = result.then(
      () => {},
      () => {},
    );
    try {
      return await result;
    } finally {
      entry.count--;
      if (entry.count === 0 && this.queues.get(id) === entry) this.queues.delete(id);
    }
  }
  async drain() {
    await Promise.all([...this.queues.values()].map((q) => q.tail));
  }
  async checkpointAll() {
    await Promise.allSettled(
      [...this.sessions.keys()].map((id) =>
        this.serial(
          id,
          async () => {
            if (this.storeClosed) return;
            const session = this.sessions.get(id);
            if (!session) return;
            const flushed = await this.flush(this.store.get(id), session);
            if (!this.storeClosed) this.store.checkpoint(flushed);
          },
          true,
        ),
      ),
    );
  }
  private info(g: Graph) {
    const graphId = g.spec.id;
    const a = this.sessions.get(graphId)?.adapter.hello;
    return {
      graphId,
      sessionId: graphId,
      revision: g.revision,
      stateVersion: g.revision,
      title: g.spec.title,
      calculatorType: g.spec.calculatorType,
      url: this.origin + '/session/' + graphId,
      live: !!a,
      paused: g.paused,
      adapterId: a?.calculatorId ?? null,
      kind: a?.kind ?? null,
      capabilities: a?.capabilities ?? [],
      expressionAnalysis: g.analysis,
      diagnostics: errors(g.analysis),
    };
  }
  private announce(g: Graph, actor: string, action: string, status = 'applied') {
    const s = this.sessions.get(g.spec.id);
    if (s)
      s.adapter.notify({
        actor,
        action,
        status,
        revision: g.revision,
        eventSequence: s.sequence,
        paused: g.paused,
      });
  }
  private async send(a: Adapter, cmd: Command) {
    const result = await a.request(Command.parse(cmd));
    if (result.kind === 'failure') throw new Fault(result.code, result.message);
    return result;
  }
  attach(a: Adapter) {
    const id = a.hello.sessionId;
    return this.serial(
      id,
      async () => {
        if (
          a.hello.calculatorType !== '2d' ||
          a.hello.kind === 'extension' ||
          (this.headlessOnly && a.hello.kind !== 'headless')
        )
          throw new Fault(
            'UNSUPPORTED_CAPABILITY',
            this.headlessOnly
              ? 'Only headless 2D calculators are supported on remote workers'
              : 'Only embedded 2D calculators are supported',
          );
        requireCaps(a, ['snapshot', 'restore', 'readExpressions']);
        const existing = this.sessions.get(id);
        if (existing && (existing.adapter.hello.kind !== 'headless' || a.hello.kind !== 'web-app'))
          throw new Fault('GRAPH_BUSY', 'Already open in another tab');
        let g = this.store.get(id);
        if (existing) {
          g = await this.flush(g, existing);
          this.detach(existing.adapter);
          existing.adapter.disconnect('Replaced by interactive calculator');
        }
        if (a.hello.recovery) {
          if (a.hello.recovery.spec.id !== id)
            throw new Fault('INVALID_INPUT', 'Mismatched recovery graph');
          validateFrameBounds(a.hello.recovery.spec, a.hello.recovery.nativeState);
          this.store.save({ ...g, ...a.hello.recovery }, 'Recovered browser edits');
        }
        const state = expectState(
          await this.send(a, {
            method: 'hydrate',
            spec: g.spec,
            nativeState: g.nativeState,
            revision: g.revision,
          }),
          id,
        );
        g = { ...g, ...state.frame };
        this.store.checkpoint(g);
        this.sessions.set(id, { adapter: a, sequence: state.eventSequence });
        if (this.idleMs && !this.stopped && !this.storeClosed) {
          this.lastActivity.set(id, Date.now());
          if ((this.activeRuns.get(id) ?? 0) === 0) this.scheduleIdle(id, this.idleMs);
        }
        this.announce(
          g,
          'system',
          a.hello.recovery ? 'Reconnected · saved browser edits as a snapshot' : 'Connected',
        );
      },
      true,
    );
  }
  detach(a: Adapter) {
    const id = a.hello.sessionId;
    if (this.sessions.get(id)?.adapter === a) {
      this.sessions.delete(id);
      this.clearIdle(id);
      this.lastActivity.delete(id);
    }
  }
  changed(a: Adapter, sequence: number): Promise<void> {
    const id = a.hello.sessionId;
    const current = this.sessions.get(id);
    if (current?.adapter !== a || sequence <= current.sequence) return Promise.resolve();
    const existing = this.pendingChanges.get(id);
    if (existing) {
      if (sequence > existing.target) existing.target = sequence;
      return existing.promise;
    }
    const pending = { target: sequence, promise: Promise.resolve() };
    pending.promise = this.serial(
      id,
      async () => {
        for (let pass = 0; pass < MAX_CHANGE_FLUSH_PASSES; pass++) {
          const s = this.sessions.get(id);
          if (s?.adapter !== a || s.sequence >= pending.target) break;
          const target = pending.target;
          const prevSequence = s.sequence;
          await this.flush(this.store.get(id), s);
          if (s.sequence <= prevSequence || pending.target <= target || s.sequence >= pending.target)
            break;
        }
      },
      true,
    ).finally(() => {
      if (this.pendingChanges.get(id) === pending) this.pendingChanges.delete(id);
    });
    this.pendingChanges.set(id, pending);
    return pending.promise;
  }
  private announceSafe(g: Graph, actor: string, action: string, status = 'applied') {
    try {
      this.announce(g, actor, action, status);
    } catch {
      /* Preserve commit outcome and teardown. */
    }
  }
  private tryFinish(
    op: Parameters<Store['finish']>[0] | undefined,
    result: Result,
  ): { ok: true; result: Result } | { ok: false } {
    if (!op) return { ok: true, result };
    try {
      return { ok: true, result: this.store.finish(op, result) };
    } catch {
      return { ok: false };
    }
  }
  private async teardownAdapter(id: string, a: Adapter, reason: string) {
    const wasCurrent = this.sessions.get(id)?.adapter === a;
    this.detach(a);
    try {
      a.disconnect(reason);
    } catch {
      /* Preserve primary outcome and still release headless slot. */
    }
    if (wasCurrent && (this.headlessOnly || a.hello.kind === 'headless') && this.releaseGraph) {
      await this.releaseWithTracking(id).catch(() => {});
    }
  }
  private async flush(g: Graph, s: Attachment) {
    const reply = await this.send(s.adapter, { method: 'read' });
    if (reply.kind === 'unchanged' && reply.eventSequence === s.sequence) return g;
    const state = expectState(reply, g.spec.id);
    if (state.eventSequence < s.sequence) throw new Fault('REVISION_CONFLICT', 'Stale change event');
    if (state.eventSequence === s.sequence) return { ...g, ...state.frame };
    const actor = this.headlessOnly ? 'calculator' : 'user';
    if (
      !isDeepStrictEqual(g.spec, state.frame.spec) ||
      !isDeepStrictEqual(g.nativeState, state.frame.nativeState)
    ) {
      g = this.store.next(g, state.frame, 'edit');
      this.store.commit(g, actor, 'edit');
    } else if (!isDeepStrictEqual(g.analysis, state.frame.analysis)) {
      g.analysis = state.frame.analysis;
      this.store.checkpoint(g);
    }
    s.sequence = state.eventSequence;
    this.announce(g, actor, 'edit');
    return g;
  }
  private precheckBeforeHeadless(id: string, graph: Graph, name: string, args: Result, actor: string) {
    if (writes.has(name)) {
      if (graph.paused && actor !== 'user') throw new Fault('UNAUTHORIZED', 'Agent edits are paused');
      const { op, hasKey } = buildOp(id, actor, name, args);
      if (hasKey) {
        const previous = replayOp(this.store, op, name, args);
        if (previous) return { ...previous, replayed: true };
      }
      if (args.expectedRevision !== graph.revision)
        return {
          ...this.info(graph),
          status: 'error',
          code: 'REVISION_CONFLICT',
          currentRevision: graph.revision,
          message: 'Read the graph before editing it again',
        };
      if (name === 'undo_graph') {
        if (!graph.undo.length) throw new Fault('INVALID_INPUT', 'Revision is outside retained history');
      } else if (name === 'redo_graph') {
        if (!graph.redo.length) throw new Fault('INVALID_INPUT', 'Revision is outside retained history');
      } else if (name === 'restore_revision') {
        const f = this.store.at(id, z.int().nonnegative().parse(args.revision));
        validateFrameBounds(f.spec, f.nativeState);
      } else if (name === 'load_graph' || name === 'restore_snapshot') {
        const f = this.store.load(SnapshotId.parse(args.snapshotId));
        validateFrameBounds(f.spec, f.nativeState);
      } else {
        checkValidationMode(args);
        operations(name, args);
      }
    } else if (name === 'evaluate_expression' || name === 'evaluate_math') {
      EvaluateLatex.parse(args.latex);
    } else if (['get_screenshot', 'capture_screenshot', 'export_image'].includes(name)) {
      const { graphId: _graphId, ...options } = args;
      ScreenshotOptions.parse(options);
    }
    return undefined;
  }
  async run(name: string, args: Result, actor = 'mcp', signal?: AbortSignal): Promise<Result> {
    const rawId = args.graphId;
    const validId = typeof rawId === 'string' && ExpressionId.safeParse(rawId).success;
    const id = validId ? rawId : '';
    try {
      if (signal?.aborted) throw new Fault('REQUEST_CANCELLED', 'Request cancelled before execution');
      if (name === 'list_graphs')
        return {
          status: 'ok',
          graphs: this.store
            .list()
            .map((x) => ({ ...x, sessionId: x.graphId, live: this.sessions.has(x.graphId) })),
        };
      if (createNames.includes(name)) {
        const f = name === 'import_graph' ? parseImportFrame(args.document) : parseCreateFrame(args);
        const spec = GraphSpec.parse({ ...f.spec, id: randomUUID() });
        if (spec.ticker) spec.ticker.minStepLatex = normalizeTickerMinStep(spec.ticker.minStepLatex);
        if (!f.nativeState) checkSupport(spec);
        const g = this.store.create({ ...f, spec }, actor);
        return { ...this.info(g), status: 'applied' };
      }
      if (!validId) throw new Fault('INVALID_INPUT', 'Missing or invalid graphId');
      const bypassLimit = actor === 'user' && (name === 'pause_access' || name === 'delete_graph');
      const graph = this.store.get(id);
      this.trackActive(id, 1);
      try {
        if (
          (liveReads.has(name) || writes.has(name)) &&
          !this.sessions.has(id) &&
          this.startHeadless &&
          !this.stopped &&
          !this.storeClosed &&
          (!graph.paused || actor === 'user')
        ) {
          const early = this.precheckBeforeHeadless(id, graph, name, args, actor);
          if (early) return early;
          const queued = this.queues.get(id)?.count ?? 0;
          const waiting = this.launchWaiters.get(id) ?? 0;
          if (!bypassLimit && queued + waiting >= MAX_QUEUE_DEPTH)
            throw new Fault('GRAPH_BUSY', 'Too many queued requests for this graph');
          this.launchWaiters.set(id, waiting + 1);
          try {
            const pendingRelease = this.releasing.get(id);
            if (pendingRelease) await pendingRelease;
            if (!this.sessions.has(id) && !this.stopped && !this.storeClosed) {
              let task = this.launching.get(id);
              if (!task) {
                task = this.startHeadless(id).finally(() => this.launching.delete(id));
                this.launching.set(id, task);
              }
              await task;
            }
          } finally {
            const next = (this.launchWaiters.get(id) ?? 1) - 1;
            if (next <= 0) this.launchWaiters.delete(id);
            else this.launchWaiters.set(id, next);
          }
        }
        return await this.serial(id, () => this.execute(id, name, args, actor, signal), bypassLimit);
      } finally {
        this.trackActive(id, -1);
      }
    } catch (err) {
      const base = validId
        ? err instanceof Fault && INFO_ERROR_CODES.has(err.code)
          ? this.safeInfo(id)
          : { graphId: id, adapterId: null, expressionAnalysis: {} }
        : {};
      return { ...base, ...failure(err) };
    }
  }
  private safeInfo(id: string) {
    try {
      return this.info(this.store.get(id));
    } catch {
      return { graphId: id, adapterId: null, expressionAnalysis: {} };
    }
  }
  private async execute(
    id: string,
    name: string,
    args: Result,
    actor: string,
    signal?: AbortSignal,
  ): Promise<Result> {
    if (signal?.aborted) throw new Fault('REQUEST_CANCELLED', 'Request cancelled in queue');
    let g = this.store.get(id);
    const s = this.sessions.get(id);
    const isWrite = writes.has(name);
    const deleting = name === 'delete_graph';
    if (deleting && args.confirm !== true) {
      throw new Fault('INVALID_INPUT', 'Confirm permanent graph deletion first.');
    }
    if (isWrite || deleting || name === 'save_snapshot' || name === 'save_graph') {
      if (g.paused && actor !== 'user') throw new Fault('UNAUTHORIZED', 'Agent edits are paused');
    }
    const opInfo = isWrite ? buildOp(id, actor, name, args) : undefined;
    if (opInfo?.hasKey) {
      const previous = replayOp(this.store, opInfo.op, name, args);
      if (previous) return { ...previous, replayed: true };
    }
    if (name === 'pause_access' && actor === 'user') {
      if (typeof args.paused !== 'boolean') throw new Fault('INVALID_INPUT', 'paused must be a boolean');
      g.paused = args.paused;
      this.store.pause(id, g.paused);
      this.announce(g, actor, g.paused ? 'Paused agent edits' : 'Resumed agent edits');
      return { status: 'applied', ...this.info(g) };
    }
    if (s && name !== 'open_graph') g = await this.flush(g, s);
    if (signal?.aborted) throw new Fault('REQUEST_CANCELLED', 'Request cancelled before dispatch');
    const info = this.info(g);
    if ((isWrite || deleting) && args.expectedRevision !== g.revision)
      return {
        ...info,
        status: 'error',
        code: 'REVISION_CONFLICT',
        currentRevision: g.revision,
        message: deleting
          ? 'This graph changed. Review the latest revision before deleting it.'
          : 'Read the graph before editing it again',
      };
    // A cached graph can be deleted without starting a calculator. Disconnect
    // only after SQLite commits, so a failed deletion keeps the live view.
    if (deleting) {
      const { cleanupPending } = this.store.deleteGraph(id, g.revision);
      this.sessions.delete(id);
      this.clearIdle(id);
      this.lastActivity.delete(id);
      s?.adapter.disconnect(cleanupPending ? 'GRAPH_DELETED_PENDING' : 'GRAPH_DELETED');
      await this.releaseWithTracking(id);
      return { status: 'applied', graphId: id, revision: g.revision, deleted: true, cleanupPending };
    }
    const ok = { ...info, status: 'ok' };
    switch (name) {
      case 'open_graph':
        return ok;
      case 'get_graph':
        return { ...ok, spec: g.spec };
      case 'get_graph_summary': {
        const { expressionAnalysis, ...compact } = ok;
        return {
          ...compact,
          expressions: g.spec.expressions.map((e) => ({
            id: e.id,
            type: e.type,
            ...('latex' in e ? { latex: e.latex.slice(0, 160) } : {}),
          })),
          settings: g.spec.settings,
          viewport: g.spec.viewport,
          ticker: g.spec.ticker,
        };
      }
      case 'get_graph_state':
        return { ...ok, nativeState: g.nativeState };
      case 'export_graph':
        return { ...ok, document: portable(g) };
      case 'list_revisions':
        return { ...ok, revisions: this.store.history(id) };
      case 'list_snapshots':
        return { ...ok, snapshots: this.store.snapshots(id) };
      case 'save_graph':
      case 'save_snapshot': {
        const snapshotId = this.store.save(g, SnapshotLabel.parse(args.label));
        this.announce(g, actor, name);
        return { ...info, status: 'applied', snapshotId };
      }
    }
    if (!s) throw new Fault('SESSION_NOT_READY', 'Open the session URL or enable headless mode');
    const a = s.adapter;
    const check = { baseRevision: g.revision, eventSequence: s.sequence };
    if (name === 'validate_graph') {
      requireCaps(a, ['validate']);
      return { ...ok, valid: !info.diagnostics.length };
    }
    if (name === 'evaluate_expression' || name === 'evaluate_math') {
      requireCaps(a, ['evaluate']);
      const latex = EvaluateLatex.parse(args.latex);
      const result = await this.send(a, { method: 'evaluate', ...check, latex });
      if (result.kind !== 'evaluation') throw new Fault('INVALID_INPUT', 'Expected an evaluation');
      return { ...ok, value: result.value, defined: result.value !== null };
    }
    if (['get_screenshot', 'capture_screenshot', 'export_image'].includes(name)) {
      requireCaps(a, ['screenshot']);
      const { graphId, ...rawOptions } = args;
      const options = ScreenshotOptions.parse(rawOptions);
      const result = await this.send(a, { method: 'screenshot', ...check, options });
      if (result.kind !== 'image') throw new Fault('INVALID_INPUT', 'Expected an image');
      return {
        ...ok,
        data: result.data,
        mimeType: options.format === 'svg' ? 'image/svg+xml' : 'image/png',
      };
    }
    if (!opInfo) throw new Fault('INVALID_INPUT', 'Unknown operation');
    // Unkeyed remote requests cannot be replayed. Don't retain a full receipt
    // per call forever. The graph revision is still transactionally durable.
    const op = this.headlessOnly && !opInfo.hasKey ? undefined : opInfo.op;
    let command: Command;
    if (
      ['undo_graph', 'redo_graph', 'restore_revision', 'load_graph', 'restore_snapshot'].includes(name)
    ) {
      requireCaps(a, ['restore', 'snapshot']);
      const f =
        name === 'load_graph' || name === 'restore_snapshot'
          ? this.store.load(SnapshotId.parse(args.snapshotId))
          : this.store.at(
              id,
              z
                .int()
                .nonnegative()
                .parse(
                  name === 'undo_graph'
                    ? g.undo.at(-1)
                    : name === 'redo_graph'
                      ? g.redo.at(-1)
                      : args.revision,
                ),
            );
      validateFrameBounds(f.spec, f.nativeState);
      command = { method: 'restore', ...check, spec: { ...f.spec, id }, nativeState: f.nativeState };
    } else {
      checkValidationMode(args);
      const ops = operations(name, args);
      requireCaps(a, needs(ops));
      let spec: GraphSpec;
      try {
        spec = applyOperations(g.spec, ops);
      } catch (err) {
        throw new Fault(
          'INVALID_INPUT',
          err instanceof DomainError ? err.message.slice(0, 300) : 'Invalid operations',
        );
      }
      checkSupport(spec);
      command = {
        method: 'apply',
        ...check,
        spec,
        operations: ops,
        strict: args.validationMode !== 'draft',
      };
    }
    // After dispatch the calculator may already have applied the command.
    // Complete reconciliation even if the HTTP client has since disconnected.
    if (op) this.store.begin(op);
    let appliedOnAdapter = false;
    let state: Extract<Reply, { kind: 'state' }>;
    let next: Graph;
    let result: Result;
    try {
      state = expectState(await this.send(a, command), id);
      if (state.rejected) {
        const rejectedResult = {
          ...info,
          status: 'rolled_back',
          code: 'EXPRESSION_ERROR',
          message: 'New expression errors. Restored the prior graph.',
          rejectedAnalysis: state.rejected,
          diagnostics: errors(state.rejected),
        };
        const persisted = this.tryFinish(op, rejectedResult);
        if (!persisted.ok) {
          const receiptInfo =
            this.sessions.get(id)?.adapter === a
              ? { ...info, live: false, adapterId: null, kind: null, capabilities: [] }
              : info;
          this.announceSafe(g, actor, name, 'error');
          await this.teardownAdapter(id, a, 'Execution uncertain');
          return {
            ...receiptInfo,
            ...failure(
              new Fault(
                'EXECUTION_UNCERTAIN',
                'Read the graph and inspect recovery snapshots before retrying',
              ),
            ),
          };
        }
        this.announceSafe(g, actor, name, 'rolled_back');
        return persisted.result;
      }
      appliedOnAdapter = true;
      next = this.store.next(g, state.frame, name);
      result = { ...this.info(next), status: 'applied', previousRevision: g.revision };
      this.store.commit(next, actor, name, op, result);
    } catch (err) {
      const isUncertain =
        !(err instanceof Fault) ||
        (!appliedOnAdapter &&
          ['BRIDGE_TIMEOUT', 'EXECUTION_UNCERTAIN', 'DISCONNECTED'].includes(err.code));
      const shouldTeardown = isUncertain || appliedOnAdapter;
      const receiptInfo =
        shouldTeardown && this.sessions.get(id)?.adapter === a
          ? { ...info, live: false, adapterId: null, kind: null, capabilities: [] }
          : info;
      const errorResult = {
        ...receiptInfo,
        ...failure(
          isUncertain
            ? new Fault(
                'EXECUTION_UNCERTAIN',
                'Read the graph and inspect recovery snapshots before retrying',
              )
            : err,
        ),
      };
      const persisted = this.tryFinish(op, errorResult);
      this.announceSafe(g, actor, name, 'error');
      if (shouldTeardown) {
        await this.teardownAdapter(id, a, isUncertain ? 'Execution uncertain' : 'Commit failed');
      }
      return persisted.ok ? persisted.result : errorResult;
    }
    s.sequence = state.eventSequence;
    this.announceSafe(next, actor, name);
    return result;
  }
}
