import { randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod/v4';
import {
  applyOperations,
  GraphExpression,
  GraphSpec,
  LIMITS,
  normalizeTickerMinStep,
  Operation,
} from './domain.js';
import { Adapter, Capability, Command, errors, Fault, Frame, Reply } from './protocol.js';
import { Graph, portable, Result, Store, unpack } from './store.js';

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

export function failure(err: unknown): Result {
  if (err instanceof Fault) return { status: 'error', code: err.code, message: err.message };
  if (err instanceof z.ZodError)
    return {
      status: 'error',
      code: 'INVALID_INPUT',
      message: err.issues
        .slice(0, 3)
        .map((i) => i.path.join('.') + ' ' + i.message)
        .join(', ')
        .slice(0, 500),
    };
  return { status: 'error', code: 'PERSISTENCE_ERROR', message: 'Could not access workspace data.' };
}

function operations(name: string, args: Result) {
  const { graphId, expectedRevision, validationMode, idempotencyKey, ...body } = args;
  let list: unknown[];
  switch (name) {
    case 'apply_operations':
    case 'batch_mutate':
      list = body.operations as unknown[];
      break;
    case 'upsert_expressions':
      list = (body.expressions as GraphExpression[]).map((expression) => ({
        op: 'upsert_expression',
        expression,
      }));
      break;
    case 'delete_expressions':
      list = (body.expressionIds as string[]).map((expressionId) => ({
        op: 'remove_expression',
        expressionId,
      }));
      break;
    default:
      list = [{ op: name, ...body }];
  }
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

export class GraphService {
  private queues = new Map<string, Promise<void>>();
  private sessions = new Map<string, Attachment>();
  private launching = new Map<string, Promise<void>>();
  startHeadless?: (id: string) => Promise<void>;
  releaseGraph?: (id: string) => Promise<void>;
  constructor(
    private store: Store,
    public origin: string,
  ) {}
  private async serial<T>(id: string, work: () => Promise<T>) {
    const prev = this.queues.get(id) ?? Promise.resolve();
    const result = prev.then(work);
    const tail = result.then(
      () => {},
      () => {},
    );
    this.queues.set(id, tail);
    try {
      return await result;
    } finally {
      if (this.queues.get(id) === tail) this.queues.delete(id);
    }
  }
  async drain() {
    await Promise.all(this.queues.values());
  }
  async checkpointAll() {
    await Promise.allSettled(
      [...this.sessions.keys()].map((id) =>
        this.serial(id, async () => {
          const session = this.sessions.get(id);
          if (session) this.store.checkpoint(await this.flush(this.store.get(id), session));
        }),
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
    return this.serial(id, async () => {
      if (a.hello.calculatorType !== '2d' || a.hello.kind === 'extension')
        throw new Fault('UNSUPPORTED_CAPABILITY', 'Only embedded 2D calculators are supported');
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
      this.announce(
        g,
        'system',
        a.hello.recovery ? 'Reconnected · saved browser edits as a snapshot' : 'Connected',
      );
    });
  }
  detach(a: Adapter) {
    if (this.sessions.get(a.hello.sessionId)?.adapter === a) this.sessions.delete(a.hello.sessionId);
  }
  async changed(a: Adapter, sequence: number) {
    const id = a.hello.sessionId;
    return this.serial(id, async () => {
      const s = this.sessions.get(id);
      if (s?.adapter === a && sequence > s.sequence) await this.flush(this.store.get(id), s);
    });
  }
  private async flush(g: Graph, s: Attachment) {
    const reply = await this.send(s.adapter, { method: 'read' });
    if (reply.kind === 'unchanged' && reply.eventSequence === s.sequence) return g;
    const state = expectState(reply, g.spec.id);
    if (state.eventSequence < s.sequence) throw new Fault('REVISION_CONFLICT', 'Stale change event');
    if (state.eventSequence === s.sequence) return { ...g, ...state.frame };
    if (
      !isDeepStrictEqual(g.spec, state.frame.spec) ||
      !isDeepStrictEqual(g.nativeState, state.frame.nativeState)
    ) {
      g = this.store.next(g, state.frame, 'edit');
      this.store.commit(g, 'user', 'edit');
    } else if (!isDeepStrictEqual(g.analysis, state.frame.analysis)) {
      g.analysis = state.frame.analysis;
      this.store.checkpoint(g);
    }
    s.sequence = state.eventSequence;
    this.announce(g, 'user', 'edit');
    return g;
  }
  async run(name: string, args: Result, actor = 'mcp'): Promise<Result> {
    const id = String(args.graphId ?? '');
    try {
      if (name === 'list_graphs')
        return {
          status: 'ok',
          graphs: this.store
            .list()
            .map((x) => ({ ...x, sessionId: x.graphId, live: this.sessions.has(x.graphId) })),
        };
      if (createNames.includes(name)) {
        const {
          title = 'Untitled graph',
          description,
          expressions = [],
          viewport = { left: -10, right: 10, bottom: -10, top: 10 },
          settings = {},
          ticker,
        } = args;
        const f =
          name === 'import_graph'
            ? unpack(args.document)
            : {
                spec: args.spec ?? {
                  schemaVersion: '1.0',
                  calculatorType: '2d',
                  title,
                  description,
                  expressions,
                  viewport,
                  settings,
                  ticker,
                },
                analysis: {},
                nativeState: null,
              };
        const spec = GraphSpec.parse({ ...(f.spec as object), id: randomUUID() });
        if (spec.ticker) spec.ticker.minStepLatex = normalizeTickerMinStep(spec.ticker.minStepLatex);
        if (!f.nativeState) checkSupport(spec);
        const g = this.store.create({ ...f, spec }, actor);
        return { ...this.info(g), status: 'applied' };
      }
      if (!id) throw new Fault('INVALID_INPUT', 'Missing graphId');
      const graph = this.store.get(id);
      if (
        (liveReads.has(name) || writes.has(name)) &&
        !this.sessions.has(id) &&
        this.startHeadless &&
        (!graph.paused || actor === 'user')
      ) {
        let task = this.launching.get(id);
        if (!task) {
          task = this.startHeadless(id).finally(() => this.launching.delete(id));
          this.launching.set(id, task);
        }
        await task;
      }
      return await this.serial(id, () => this.execute(id, name, args, actor));
    } catch (err) {
      const g = id ? this.safeInfo(id) : {};
      return { ...g, ...failure(err) };
    }
  }
  private safeInfo(id: string) {
    try {
      return this.info(this.store.get(id));
    } catch {
      return { graphId: id, adapterId: null, expressionAnalysis: {} };
    }
  }
  private async execute(id: string, name: string, args: Result, actor: string): Promise<Result> {
    let g = this.store.get(id);
    const s = this.sessions.get(id);
    const op = {
      graphId: id,
      actor,
      key: String(args.idempotencyKey ?? randomUUID()),
      hash: createHash('sha256')
        .update(JSON.stringify([name, args]))
        .digest('hex'),
    };
    const deleting = name === 'delete_graph';
    if (deleting && args.confirm !== true) {
      throw new Fault('INVALID_INPUT', 'Confirm permanent graph deletion first.');
    }
    if (writes.has(name) || deleting) {
      if (g.paused && actor !== 'user') throw new Fault('UNAUTHORIZED', 'Agent edits are paused');
    }
    if (writes.has(name)) {
      const previous = this.store.replay(op);
      if (previous) return { ...previous, replayed: true };
    }
    if (name === 'pause_access' && actor === 'user') {
      g.paused = Boolean(args.paused);
      this.store.pause(id, g.paused);
      this.announce(g, actor, g.paused ? 'Paused agent edits' : 'Resumed agent edits');
      return { status: 'applied', ...this.info(g) };
    }
    if (s && name !== 'open_graph') g = await this.flush(g, s);
    const info = this.info(g);
    if ((writes.has(name) || deleting) && args.expectedRevision !== g.revision)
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
      s?.adapter.disconnect(cleanupPending ? 'GRAPH_DELETED_PENDING' : 'GRAPH_DELETED');
      await this.releaseGraph?.(id);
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
        const snapshotId = this.store.save(g, String(args.label));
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
      const result = await this.send(a, { method: 'evaluate', ...check, latex: String(args.latex) });
      if (result.kind !== 'evaluation') throw new Fault('INVALID_INPUT', 'Expected an evaluation');
      return { ...ok, value: result.value, defined: result.value !== null };
    }
    if (['get_screenshot', 'capture_screenshot', 'export_image'].includes(name)) {
      requireCaps(a, ['screenshot']);
      const { graphId, ...options } = args;
      if (
        Number(options.width ?? 1000) *
          Number(options.height ?? 800) *
          Number(options.targetPixelRatio ?? 1) ** 2 >
        16_000_000
      )
        throw new Fault('INVALID_INPUT', 'Screenshot exceeds 16 megapixels');
      const result = await this.send(a, { method: 'screenshot', ...check, options });
      if (result.kind !== 'image') throw new Fault('INVALID_INPUT', 'Expected an image');
      return {
        ...ok,
        data: result.data,
        mimeType: options.format === 'svg' ? 'image/svg+xml' : 'image/png',
      };
    }
    if (!writes.has(name)) throw new Fault('INVALID_INPUT', 'Unknown operation');
    let command: Command;
    if (
      ['undo_graph', 'redo_graph', 'restore_revision', 'load_graph', 'restore_snapshot'].includes(name)
    ) {
      requireCaps(a, ['restore', 'snapshot']);
      const rev =
        name === 'undo_graph' ? g.undo.at(-1) : name === 'redo_graph' ? g.redo.at(-1) : args.revision;
      const f = args.snapshotId
        ? this.store.load(String(args.snapshotId))
        : this.store.at(id, z.int().nonnegative().parse(rev));
      command = { method: 'restore', ...check, spec: { ...f.spec, id }, nativeState: f.nativeState };
    } else {
      const ops = operations(name, args);
      requireCaps(a, needs(ops));
      let spec: GraphSpec;
      try {
        spec = applyOperations(g.spec, ops);
      } catch (err) {
        throw new Fault(
          'INVALID_INPUT',
          err instanceof Error ? err.message.slice(0, 300) : 'Invalid operations',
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
    this.store.begin(op);
    try {
      const state = expectState(await this.send(a, command), id);
      if (state.rejected) {
        const result = {
          ...info,
          status: 'rolled_back',
          code: 'EXPRESSION_ERROR',
          message: 'New expression errors. Restored the prior graph.',
          rejectedAnalysis: state.rejected,
          diagnostics: errors(state.rejected),
        };
        this.store.finish(op, result);
        this.announce(g, actor, name, 'rolled_back');
        return result;
      }
      const next = this.store.next(g, state.frame, name);
      const result = { ...this.info(next), status: 'applied', previousRevision: g.revision };
      this.store.commit(next, actor, name, op, result);
      s.sequence = state.eventSequence;
      this.announce(next, actor, name);
      return result;
    } catch (err) {
      const uncertain =
        !(err instanceof Fault) ||
        ['BRIDGE_TIMEOUT', 'EXECUTION_UNCERTAIN', 'DISCONNECTED'].includes(err.code);
      const result = {
        ...info,
        ...failure(
          uncertain
            ? new Fault(
                'EXECUTION_UNCERTAIN',
                'Read the graph and inspect recovery snapshots before retrying',
              )
            : err,
        ),
      };
      this.store.finish(op, result);
      this.announce(g, actor, name, 'error');
      if (uncertain) {
        this.detach(a);
        a.disconnect('Execution uncertain');
      }
      return result;
    }
  }
}
