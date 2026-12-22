import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, rmdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  API_VERSION,
  Adapter,
  capabilities,
  Command,
  Fault,
  Frame,
  Hello,
  Notice,
  Reply,
} from '../src/protocol.js';
import { GraphService, MAX_QUEUE_DEPTH } from '../src/service.js';
import { Store, TERMINAL_RECEIPT_RESERVE_BYTES } from '../src/store.js';
import { parseTool } from '../src/tools.js';
import { canonicalJson, DomainError, LIMITS } from '../src/domain.js';

class Mock implements Adapter {
  hello: Hello;
  seq = 0;
  ack = 0;
  lose = false;
  frame!: Frame;
  mutations = 0;
  constructor(id: string, kind: Hello['kind'] = 'web-app') {
    this.hello = {
      epoch: randomUUID(),
      calculatorId: randomUUID(),
      sessionId: id,
      kind,
      capabilities: [...capabilities],
      protocolVersion: 1,
      type: 'adapter.hello',
      calculatorType: '2d',
    };
  }
  notify(n: Notice) {
    this.ack = n.eventSequence;
  }
  disconnected?: string;
  disconnect(reason: string) {
    this.disconnected = reason;
  }
  async request(c: Command): Promise<Reply> {
    if (c.method === 'read' && this.ack === this.seq)
      return { kind: 'unchanged', eventSequence: this.seq };
    if (c.method === 'apply') {
      this.mutations++;
      if (this.lose) throw new Fault('BRIDGE_TIMEOUT', 'Lost acknowledgement');
      if (c.strict && c.spec.expressions.some((e) => e.id === 'bad'))
        return {
          kind: 'state',
          eventSequence: this.seq,
          frame: this.frame,
          rejected: { bad: { isError: true, errorMessage: 'syntax' } },
        };
    }
    if ('spec' in c) this.frame = { spec: c.spec, nativeState: { mock: true }, analysis: {} };
    return { kind: 'state', frame: this.frame, eventSequence: this.seq };
  }
}
describe('Workspace graph service', () => {
  let dir: string, store: Store, service: GraphService, id: string, adapter: Mock;
  const run = (name: string, args: Record<string, unknown> = {}) =>
    service.run(name, { graphId: id, ...args });
  const write = (revision: number, latex = 'a=1', key = randomUUID() as string) =>
    run('apply_operations', {
      expectedRevision: revision,
      idempotencyKey: key,
      operations: [{ op: 'set_expression', id: 'a', latex }],
    });
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'desmos-service-'));
    store = new Store(dir);
    service = new GraphService(store, 'http://127.0.0.1:4317');
    id = String((await service.run('create_graph', {})).graphId);
    adapter = new Mock(id);
    await service.attach(adapter);
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  it('drops a cancelled queued edit without dispatching it to the calculator', async () => {
    const controller = new AbortController();
    const original = adapter.request.bind(adapter);
    adapter.request = async (cmd) => {
      if (cmd.method === 'read') controller.abort();
      return original(cmd);
    };
    const result = await service.run(
      'batch_mutate',
      {
        graphId: id,
        expectedRevision: 0,
        operations: [{ op: 'set_expression', id: 'a', latex: 'a=3' }],
      },
      'mcp',
      controller.signal,
    );
    assert.equal(result.code, 'REQUEST_CANCELLED');
    assert.equal(adapter.mutations, 0);
    assert.equal(store.get(id).revision, 0);
  });
  it('persists unkeyed remote edits without accumulating unusable retry receipts', async () => {
    const remote = new Store(dir, {
      issuer: 'https://example.test',
      subject: 'smoke',
      project: 'p',
      maxGraphs: 3,
      maxBytes: 1024 * 1024,
    });
    const cloud = new GraphService(remote, 'https://graphs.example.test', { headlessOnly: true });
    try {
      const graphId = String((await cloud.run('create_graph', {})).graphId);
      await cloud.attach(new Mock(graphId, 'headless'));
      const result = await cloud.run('batch_mutate', {
        graphId,
        expectedRevision: 0,
        operations: [{ op: 'set_expression', id: 'a', latex: 'a=3' }],
      });
      assert.equal(result.status, 'applied');
      assert.equal(remote.get(graphId).revision, 1);
      const db = new DatabaseSync(join(dir, 'remote.sqlite'), { readOnly: true });
      try {
        assert.equal(db.prepare('SELECT COUNT(*) AS total FROM operations').get()!.total, 0);
      } finally {
        db.close();
      }
    } finally {
      remote.close();
    }
  });
  it('serializes same-revision writers, replays retries and rejects different payloads', async () => {
    const [a, b, c] = await Promise.all([
      write(0, 'a=1', 'key'),
      write(0, 'a=2'),
      write(0, 'a=1', 'key'),
    ]);
    assert.equal(a.revision, 1);
    assert.equal(b.code, 'REVISION_CONFLICT');
    assert.equal(c.replayed, true);
    assert.equal((await write(1, 'a=3', 'key')).code, 'IDEMPOTENCY_CONFLICT');
    assert.equal(adapter.mutations, 1);
  });
  it('protects live edits and paused agents, and allows the user to remove the confirmed revision', async () => {
    const deletion = { expectedRevision: 0, confirm: true };
    assert.equal((await run('delete_graph', { expectedRevision: 0 })).code, 'INVALID_INPUT');
    adapter.frame.spec.expressions.push({ id: 'user', type: 'expression', latex: 'y=x' });
    adapter.seq++;
    assert.equal((await run('delete_graph', deletion)).code, 'REVISION_CONFLICT');
    assert.equal(store.get(id).revision, 1);
    await service.run('pause_access', { graphId: id, paused: true }, 'user');
    assert.equal((await run('delete_graph', { ...deletion, expectedRevision: 1 })).code, 'UNAUTHORIZED');
    assert.equal(adapter.disconnected, undefined);
    const result = await service.run(
      'delete_graph',
      { graphId: id, expectedRevision: 1, confirm: true },
      'user',
    );
    assert.equal(result.deleted, true);
    assert.equal(adapter.disconnected, 'GRAPH_DELETED');
    await service.changed(adapter, adapter.seq + 1);
    await assert.rejects(service.attach(new Mock(id)), { code: 'GRAPH_NOT_FOUND' });
    assert.equal((await run('delete_graph', deletion)).code, 'GRAPH_NOT_FOUND');
  });
  it('deletes only the selected cached graph and its records, never opening a headless page', async () => {
    await write(0, 'a=1', 'before');
    const snapshot = await run('save_snapshot', { label: 'duplicate' });
    const other = String((await service.run('create_graph', {})).graphId);
    const otherSave = await service.run('save_snapshot', { graphId: other, label: 'duplicate' });
    const path = (snapshotId: unknown) => join(dir, 'graphs', snapshotId + '.desmos.json');
    assert(existsSync(path(snapshot.snapshotId)));
    service.detach(adapter);
    let launches = 0;
    service.startHeadless = async () => {
      launches++;
    };
    // The revision guard covers all dependent rows, even if it fails at commit.
    assert.throws(() => store.deleteGraph(id, 0), { code: 'REVISION_CONFLICT' });
    assert.equal(store.history(id).length, 2);
    assert.equal(store.snapshots(id).length, 1);
    const result = await run('delete_graph', { expectedRevision: 1, confirm: true });
    assert.equal(launches, 0);
    assert.equal(result.cleanupPending, false);
    assert(!existsSync(path(snapshot.snapshotId)));
    assert(existsSync(path(otherSave.snapshotId)));
    assert.throws(() => store.load(String(snapshot.snapshotId)), { code: 'INVALID_INPUT' });
    store.close();
    store = new Store(dir);
    assert.deepEqual(
      store.list().map((g) => g.graphId),
      [other],
    );
    assert.equal(store.load(String(otherSave.snapshotId)).spec.id, other);
    assert.deepEqual(store.history(id), []);
    assert.deepEqual(store.snapshots(id), []);
    assert.equal(store.replay({ graphId: id, actor: 'mcp', key: 'before', hash: 'missing' }), undefined);
  });
  it('upgrades a v1 workspace in place and retries unavailable snapshot files on restart', async () => {
    const { snapshotId } = await run('save_graph', { label: 'locked' });
    const file = join(dir, 'graphs', snapshotId + '.desmos.json');
    store.close();
    const db = new DatabaseSync(join(dir, 'graphs.sqlite'));
    db.exec(
      'DROP TABLE pending_snapshot_deletions; DROP INDEX snapshots_by_graph; PRAGMA user_version=1;',
    );
    db.close();
    store = new Store(dir);
    assert.equal(store.get(id).revision, 0);
    assert.equal(store.load(String(snapshotId)).spec.id, id);
    renameSync(file, file + '.held');
    mkdirSync(file);
    assert.equal(store.deleteGraph(id, 0).cleanupPending, true);
    assert.equal(store.list().length, 0);
    rmdirSync(file);
    renameSync(file + '.held', file);
    store.close();
    store = new Store(dir);
    assert(!existsSync(file));
    assert.equal(store.list().length, 0);
  });
  it('finishes an earlier write before checking deletion and rejects queued writes after deletion', async () => {
    const [changed, stale] = await Promise.all([
      write(0),
      run('delete_graph', { expectedRevision: 0, confirm: true }),
    ]);
    assert.equal(changed.revision, 1);
    assert.equal(stale.code, 'REVISION_CONFLICT');
    const [removed, late] = await Promise.all([
      run('delete_graph', { expectedRevision: 1, confirm: true }),
      write(1),
    ]);
    assert.equal(removed.deleted, true);
    assert.equal(late.code, 'GRAPH_NOT_FOUND');
    assert.equal(adapter.mutations, 1);
  });
  it('flushes unsent human changes before an agent write and respects pause', async () => {
    adapter.frame.spec.expressions.push({ id: 'u', type: 'expression', latex: 'y=x' });
    adapter.seq++;
    assert.equal((await write(0)).code, 'REVISION_CONFLICT');
    assert.equal(store.get(id).spec.expressions[0].id, 'u');
    await service.run('pause_access', { graphId: id, paused: true }, 'user');
    assert.equal((await write(1)).code, 'UNAUTHORIZED');
    assert.equal(
      (await service.run('pause_access', { graphId: id, paused: false })).code,
      'INVALID_INPUT',
    );
    assert.equal((await run('get_graph')).paused, true);
  });
  it('rejects unsupported edits and leaves the revision untouched on a strict rollback', async () => {
    const rejected = await run('batch_mutate', {
      expectedRevision: 0,
      operations: [{ op: 'set_expression', id: 'bad', latex: 'x=' }],
    });
    assert.equal(rejected.status, 'rolled_back');
    assert.equal(rejected.revision, 0);
    assert.deepEqual(store.get(id).spec.expressions, []);
    adapter.hello.capabilities = adapter.hello.capabilities.filter((c) => c !== 'writeExpressions');
    assert.equal((await write(0)).code, 'UNSUPPORTED_CAPABILITY');
    assert.equal(
      (await run('remove_expression', { expressionId: 'missing', expectedRevision: 0 })).code,
      'UNSUPPORTED_CAPABILITY',
    );
  });
  it('keeps revisions monotonic across undo, redo, snapshot recovery, imports and restart', async () => {
    await write(0, 'a=1', 'original');
    const { snapshotId } = await run('save_graph', { label: 'First version' });
    await write(1, 'a=2');
    assert.equal((await run('undo_graph', { expectedRevision: 2 })).revision, 3);
    assert.equal((await run('redo_graph', { expectedRevision: 3 })).revision, 4);
    assert.equal((await run('load_graph', { snapshotId, expectedRevision: 4 })).revision, 5);
    assert.equal((await run('restore_revision', { revision: 0, expectedRevision: 5 })).revision, 6);
    assert.equal(store.get(id).spec.expressions.length, 0);
    store.close();
    store = new Store(dir);
    service = new GraphService(store, 'http://127.0.0.1:4317');
    assert.equal((await run('get_graph')).live, false);
    assert.equal((await write(0, 'a=1', 'original')).replayed, true);
    assert.equal((await run('evaluate_math', { latex: '1' })).code, 'SESSION_NOT_READY');
    assert.equal((await run('get_graph')).revision, 6);
    const { document } = await run('export_graph');
    const imported = await service.run('import_graph', { document });
    assert.notEqual(imported.graphId, id);
    await service.attach(new Mock(String(imported.graphId)));
    const loaded = await service.run('load_graph', {
      graphId: imported.graphId,
      snapshotId,
      expectedRevision: 0,
    });
    assert.equal(loaded.status, 'applied');
    assert.equal(store.get(String(imported.graphId)).spec.expressions.length, 1);
    assert.equal(store.get(id).spec.expressions.length, 0);
  });
  it('retains bounded history and preserves saved snapshots after pruning', async () => {
    const { snapshotId } = await run('save_graph', { label: 'Initial' });
    for (let i = 0; i < 108; i++) assert.equal((await write(i, 'a=' + i)).revision, i + 1);
    assert.equal(store.history(id).length, 101);
    assert.equal(store.get(id).undo.length, 100);
    assert.equal(store.load(String(snapshotId)).spec.expressions.length, 0);
  });
  it('hydrates a replacement tab from headless state and declines a second writer', async () => {
    service.detach(adapter);
    const headless = new Mock(id, 'headless');
    await service.attach(headless);
    await write(0);
    await service.attach(adapter);
    assert.equal(adapter.frame.spec.expressions[0].id, 'a');
    await assert.rejects(service.attach(new Mock(id)), { code: 'GRAPH_BUSY' });
  });
  it('never blindly replays uncertain writes and recovers pending operations across restarts', async () => {
    adapter.lose = true;
    assert.equal((await write(0, 'a=2', 'lost')).code, 'EXECUTION_UNCERTAIN');
    assert.equal((await run('get_graph')).live, false);
    assert.equal((await write(0, 'a=2', 'lost')).code, 'EXECUTION_UNCERTAIN');
    const op = { graphId: id, actor: 'mcp', key: 'crash', hash: 'payload' };
    store.begin(op);
    store.close();
    store = new Store(dir);
    assert.equal(store.replay(op)?.code, 'EXECUTION_UNCERTAIN');
  });
  it('honors retries, conflicts, and input checks before auto-starting headless', async () => {
    await write(0, 'a=1', 'retry-key');
    service.detach(adapter);
    let launches = 0;
    service.startHeadless = async (target) => {
      launches++;
      await service.attach(new Mock(target, 'headless'));
    };

    // Reordered keys still match canonical idempotency hash without launching headless.
    const replayed = await service.run('apply_operations', {
      operations: [{ latex: 'a=1', id: 'a', op: 'set_expression' }],
      idempotencyKey: 'retry-key',
      expectedRevision: 0,
      graphId: id,
    });
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.revision, 1);
    assert.equal(launches, 0);

    // Same key with changed payload rejects without launching headless.
    assert.equal((await write(1, 'a=99', 'retry-key')).code, 'IDEMPOTENCY_CONFLICT');
    assert.equal(launches, 0);

    // Unresolved pending op fails with EXECUTION_UNCERTAIN without launching headless.
    const pendingOp = { graphId: id, actor: 'mcp', key: 'pending-key', hash: '' };
    const pendingArgs = {
      graphId: id,
      expectedRevision: 1,
      idempotencyKey: 'pending-key',
      operations: [{ op: 'set_expression', id: 'a', latex: 'a=2' }],
    };
    const { createHash } = await import('node:crypto');
    const { canonicalJson } = await import('../src/domain.js');
    pendingOp.hash = createHash('sha256')
      .update(canonicalJson(['apply_operations', pendingArgs]))
      .digest('hex');
    store.begin(pendingOp);
    assert.equal((await service.run('apply_operations', pendingArgs)).code, 'EXECUTION_UNCERTAIN');
    assert.equal(launches, 0);

    // Stale revision, empty redo stack, missing snapshot, bad latex, huge screenshot, bad ops skip headless.
    assert.equal((await write(0, 'a=5', 'stale-key')).code, 'REVISION_CONFLICT');
    assert.equal((await run('redo_graph', { expectedRevision: 1 })).code, 'INVALID_INPUT');
    assert.equal(
      (await run('load_graph', { expectedRevision: 1, snapshotId: '' })).code,
      'INVALID_INPUT',
    );
    assert.equal((await run('evaluate_expression', { latex: '   ' })).code, 'INVALID_INPUT');
    assert.equal(
      (await run('get_screenshot', { width: 4096, height: 4096, targetPixelRatio: 4 })).code,
      'INVALID_INPUT',
    );
    assert.equal(
      (await run('upsert_expressions', { expectedRevision: 1, expressions: 'not-array' })).code,
      'INVALID_INPUT',
    );
    assert.equal(launches, 0);

    // Valid live write still auto-starts headless as expected.
    const applied = await write(1, 'a=3', 'live-key');
    assert.equal(applied.revision, 2);
    assert.equal(launches, 1);
  });
  it('replays exact v0.1 legacy hashes across both replay paths while keeping canonical hashes for new writes', async () => {
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    const legacyArgs = {
      graphId: id,
      expectedRevision: 5,
      idempotencyKey: 'legacy-done',
      operations: [{ op: 'set_expression', id: 'a', latex: 'a=1' }],
    };
    const legacyJson = JSON.stringify(['apply_operations', legacyArgs]);
    assert.notEqual(legacyJson, canonicalJson(['apply_operations', legacyArgs]));

    const legacyOp = {
      graphId: id,
      actor: 'mcp',
      key: 'legacy-done',
      hash: hash(legacyJson),
    };
    store.begin(legacyOp);
    store.finish(legacyOp, {
      graphId: id,
      revision: 6,
      previousRevision: 5,
      status: 'applied',
    });

    // Execute path (attached adapter): exact v0.1 request replays without mutating.
    const execReplay = await service.run('apply_operations', legacyArgs);
    assert.equal(execReplay.replayed, true);
    assert.equal(execReplay.revision, 6);
    assert.equal(adapter.mutations, 0);

    // Scope stays restricted to the same actor.
    assert.equal((await service.run('apply_operations', legacyArgs, 'user')).code, 'REVISION_CONFLICT');
    assert.equal(adapter.mutations, 0);

    // Mismatched payload, tool name, or non-identical key order reject without mutating.
    const changedPayload = {
      ...legacyArgs,
      operations: [{ op: 'set_expression', id: 'a', latex: 'a=9' }],
    };
    const reorderedLegacy = {
      operations: [{ latex: 'a=1', id: 'a', op: 'set_expression' }],
      idempotencyKey: 'legacy-done',
      expectedRevision: 5,
      graphId: id,
    };
    assert.equal((await service.run('apply_operations', changedPayload)).code, 'IDEMPOTENCY_CONFLICT');
    assert.equal((await service.run('batch_mutate', legacyArgs)).code, 'IDEMPOTENCY_CONFLICT');
    assert.equal((await service.run('apply_operations', reorderedLegacy)).code, 'IDEMPOTENCY_CONFLICT');
    assert.equal(adapter.mutations, 0);

    // Pending legacy record reports EXECUTION_UNCERTAIN without mutating.
    const pendingArgs = {
      graphId: id,
      expectedRevision: 0,
      idempotencyKey: 'legacy-pending',
      operations: [{ op: 'set_expression', id: 'a', latex: 'a=2' }],
    };
    const pendingLegacyJson = JSON.stringify(['apply_operations', pendingArgs]);
    assert.notEqual(pendingLegacyJson, canonicalJson(['apply_operations', pendingArgs]));
    store.begin({
      graphId: id,
      actor: 'mcp',
      key: 'legacy-pending',
      hash: hash(pendingLegacyJson),
    });
    assert.equal((await service.run('apply_operations', pendingArgs)).code, 'EXECUTION_UNCERTAIN');
    assert.equal(adapter.mutations, 0);

    // New v0.2 writes still store the canonical hash rather than the legacy hash.
    const freshArgs = {
      graphId: id,
      expectedRevision: 0,
      idempotencyKey: 'v2-canonical',
      operations: [{ op: 'set_expression', id: 'a', latex: 'a=3' }],
    };
    const freshLegacyJson = JSON.stringify(['apply_operations', freshArgs]);
    const freshCanonicalJson = canonicalJson(['apply_operations', freshArgs]);
    assert.notEqual(freshLegacyJson, freshCanonicalJson);
    assert.equal((await service.run('apply_operations', freshArgs)).revision, 1);
    assert.equal(adapter.mutations, 1);
    const db = new DatabaseSync(join(dir, 'graphs.sqlite'), { readOnly: true });
    try {
      const row = db
        .prepare('SELECT hash FROM operations WHERE graphId=? AND actor=? AND key=?')
        .get(id, 'mcp', 'v2-canonical');
      assert.equal(row?.hash, hash(freshCanonicalJson));
      assert.notEqual(row?.hash, hash(freshLegacyJson));
    } finally {
      db.close();
    }

    // Precheck path (detached adapter): legacy replay, mismatch, and pending op skip headless launch.
    service.detach(adapter);
    let launches = 0;
    service.startHeadless = async (target) => {
      launches++;
      await service.attach(new Mock(target, 'headless'));
    };
    const precheckReplay = await service.run('apply_operations', legacyArgs);
    assert.equal(precheckReplay.replayed, true);
    assert.equal(precheckReplay.revision, 6);
    assert.equal((await service.run('apply_operations', changedPayload)).code, 'IDEMPOTENCY_CONFLICT');
    assert.equal((await service.run('apply_operations', reorderedLegacy)).code, 'IDEMPOTENCY_CONFLICT');
    assert.equal((await service.run('apply_operations', pendingArgs)).code, 'EXECUTION_UNCERTAIN');
    assert.equal(launches, 0);

    // Pending legacy record also stays uncertain after restart.
    store.close();
    store = new Store(dir);
    service = new GraphService(store, 'http://127.0.0.1:4317');
    service.startHeadless = async (target) => {
      launches++;
      await service.attach(new Mock(target, 'headless'));
    };
    assert.equal((await service.run('apply_operations', pendingArgs)).code, 'EXECUTION_UNCERTAIN');
    assert.equal(launches, 0);
  });
  it('bounds per-session queue growth, coalesces change events, and lets the user pause', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const origRequest = adapter.request.bind(adapter);
    adapter.request = async (cmd) => {
      if (cmd.method === 'apply') await gate;
      return origRequest(cmd);
    };

    const queued: Promise<Record<string, unknown>>[] = [];
    for (let i = 0; i < MAX_QUEUE_DEPTH; i++) {
      queued.push(write(0, `a=${i}`));
    }
    const overflow = await write(0, 'a=999');
    assert.equal(overflow.code, 'GRAPH_BUSY');

    // Rapid stateChanged events coalesce without disconnecting or blowing the queue.
    const changes: Promise<void>[] = [];
    for (let seq = 1; seq <= 150; seq++) {
      changes.push(service.changed(adapter, seq));
    }
    assert.equal(adapter.disconnected, undefined);

    // User pause bypasses queue cap.
    const paused = service.run('pause_access', { graphId: id, paused: true }, 'user');
    release();
    const [first, , pauseResult] = await Promise.all([queued[0], Promise.all(changes), paused]);
    assert.equal(first.revision, 1);
    assert.equal(pauseResult.paused, true);
    await Promise.all(queued);
    assert.equal((await run('get_graph')).paused, true);
  });
  it('enforces launch waiter bounds when headless startup is in flight', async () => {
    service.detach(adapter);
    let releaseLaunch!: () => void;
    service.startHeadless = async (target) => {
      await new Promise<void>((resolve) => {
        releaseLaunch = resolve;
      });
      await service.attach(new Mock(target, 'headless'));
    };
    const waiting = Array.from({ length: MAX_QUEUE_DEPTH }, () => run('validate_graph'));
    const overflow = await run('validate_graph');
    assert.equal(overflow.code, 'GRAPH_BUSY');
    releaseLaunch();
    const results = await Promise.all(waiting);
    assert.equal(
      results.every((r) => r.status === 'ok'),
      true,
    );
  });
  it('enforces stored-state caps and input integrity across import, create, batch, attach, and restore', async () => {
    const baseSpec = store.get(id).spec;

    // Import rejects oversized spec, invalid nativeState, and non-plain document without persisting.
    const countBefore = store.list().length;
    const hugeDoc = {
      schemaVersion: '1.0',
      apiVersion: API_VERSION,
      spec: {
        ...baseSpec,
        expressions: Array.from({ length: 240 }, (_, i) => ({
          id: `e_${i}`,
          type: 'expression',
          latex: 'x'.repeat(9_500),
        })),
      },
    };
    assert.equal((await service.run('import_graph', { document: hugeDoc })).code, 'INVALID_INPUT');
    const protoState = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
    const protoRes = await service.run('import_graph', {
      document: {
        schemaVersion: '1.0',
        apiVersion: API_VERSION,
        spec: baseSpec,
        nativeState: protoState,
        secret_extra: 'do_not_leak',
      },
    });
    assert.equal(protoRes.code, 'INVALID_INPUT');
    assert.ok(!String(protoRes.message).includes('secret_extra'));
    assert.ok(!String(protoRes.message).includes('polluted'));
    assert.equal(store.list().length, countBefore);

    // Valid opaque nativeState with undocumented Desmos fields imports cleanly intact.
    const opaqueState = { version: 11, expressions: { list: [{ id: '1', undocumentedField: 42 }] } };
    const imported = await service.run('import_graph', {
      document: {
        schemaVersion: '1.0',
        apiVersion: API_VERSION,
        spec: baseSpec,
        nativeState: opaqueState,
      },
    });
    assert.equal(imported.status, 'applied');
    assert.deepEqual(store.get(String(imported.graphId)).nativeState, opaqueState);

    // create_graph rejects non-plain spec and direct service validates fields.
    assert.equal((await service.run('create_graph', { spec: 'not-object' })).code, 'INVALID_INPUT');
    assert.equal((await run('save_snapshot', {})).code, 'INVALID_INPUT');
    assert.equal((await run('save_snapshot', { label: 'bad\nlabel' })).code, 'INVALID_INPUT');
    assert.equal(
      (await service.run('pause_access', { graphId: id, paused: 'false' }, 'user')).code,
      'INVALID_INPUT',
    );
    assert.equal(
      (
        await run('batch_mutate', {
          expectedRevision: 0,
          validationMode: 'bogus',
          operations: [{ op: 'set_expression', id: 'a', latex: 'a=1' }],
        })
      ).code,
      'INVALID_INPUT',
    );
    assert.equal(
      (
        await run('apply_operations', {
          expectedRevision: 0,
          idempotencyKey: 'bad\nkey',
          operations: [{ op: 'set_expression', id: 'a', latex: 'a=1' }],
        })
      ).code,
      'INVALID_INPUT',
    );
    assert.equal(
      (await run('delete_expressions', { expectedRevision: 0, expressionIds: {} })).code,
      'INVALID_INPUT',
    );

    // Oversized resulting GraphSpec is rejected before touching the calculator or revision.
    await run('batch_mutate', {
      expectedRevision: 0,
      operations: Array.from({ length: 120 }, (_, i) => ({
        op: 'upsert_expression',
        expression: { id: `big1_${i}`, type: 'expression', latex: 'a'.repeat(9_500) },
      })),
    });
    const beforeMutations = adapter.mutations;
    const beforeRevision = store.get(id).revision;
    const tooBig = await run('batch_mutate', {
      expectedRevision: beforeRevision,
      operations: Array.from({ length: 120 }, (_, i) => ({
        op: 'upsert_expression',
        expression: { id: `big2_${i}`, type: 'expression', latex: 'b'.repeat(9_500) },
      })),
    });
    assert.equal(tooBig.code, 'INVALID_INPUT');
    assert.equal(adapter.mutations, beforeMutations);
    assert.equal(store.get(id).revision, beforeRevision);

    // attach rejects __proto__-bearing recovery snapshot before saving it.
    service.detach(adapter);
    const badAttach = new Mock(id);
    badAttach.hello.recovery = { spec: store.get(id).spec, nativeState: protoState, analysis: {} };
    await assert.rejects(service.attach(badAttach), { code: 'INVALID_INPUT' });
    assert.equal(store.snapshots(id).length, 0);
  });
  it('avoids leaking graph data in unauthorized or malformed error diagnostics', async () => {
    await service.run('batch_mutate', {
      graphId: id,
      expectedRevision: 0,
      operations: [{ op: 'set_expression', id: 'secret_expr', latex: 'y=x' }],
    });
    await service.run('pause_access', { graphId: id, paused: true }, 'user');
    const denied = await write(1, 'a=9');
    assert.equal(denied.code, 'UNAUTHORIZED');
    assert.equal('title' in denied, false);
    assert.equal('diagnostics' in denied, false);
    assert.deepEqual(denied.expressionAnalysis, {});

    const badId = 'secret_graph_token_value_' + 'x'.repeat(LIMITS.maxIdLength);
    const missing = await service.run('get_graph', { graphId: badId });
    assert.equal(missing.code, 'INVALID_INPUT');
    assert.equal('graphId' in missing, false);
    assert.ok(!JSON.stringify(missing).includes('secret_graph_token_value'));
  });
  it('aligns parseTool batch, screenshot, control-char, alias-order, and error-redaction guards', () => {
    const expectInvalid = (fn: () => unknown) => {
      assert.throws(fn, (err: unknown) => err instanceof DomainError && err.code === 'INVALID_INPUT');
    };

    expectInvalid(() =>
      parseTool('upsert_expressions', {
        graphId: id,
        expectedRevision: 0,
        expressions: Array.from({ length: LIMITS.maxOperationsPerBatch + 1 }, (_, i) => ({
          id: `e_${i}`,
          type: 'expression',
          latex: 'y=x',
        })),
      }),
    );
    expectInvalid(() =>
      parseTool('delete_expressions', {
        graphId: id,
        expectedRevision: 0,
        expressionIds: Array.from({ length: LIMITS.maxOperationsPerBatch + 1 }, (_, i) => `e_${i}`),
      }),
    );
    expectInvalid(() =>
      parseTool('get_screenshot', {
        graphId: id,
        width: 4096,
        height: 4096,
        targetPixelRatio: 4,
      }),
    );
    expectInvalid(() =>
      parseTool('set_slider', {
        graphId: id,
        expectedRevision: 0,
        expressionId: 'a',
        value: 1,
        idempotencyKey: 'bad\u0007key',
      }),
    );
    expectInvalid(() => parseTool('save_graph', { graphId: id, label: 'bad\nlabel' }));
    expectInvalid(() =>
      parseTool('load_graph', { graphId: id, expectedRevision: 0, snapshotId: 'bad\tid' }),
    );

    // Identical aliases with different key ordering are accepted.
    assert.deepEqual(
      parseTool('set_viewport', {
        graphId: id,
        expectedRevision: 0,
        bounds: { left: -5, right: 5, bottom: -3, top: 3 },
        viewport: { top: 3, bottom: -3, right: 5, left: -5 },
      }),
      {
        graphId: id,
        expectedRevision: 0,
        bounds: { left: -5, right: 5, bottom: -3, top: 3 },
      },
    );

    // Circular alias payload does not crash with TypeError.
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expectInvalid(() =>
      parseTool('set_viewport', {
        graphId: id,
        expectedRevision: 0,
        bounds: cyclic,
        viewport: { left: -1, right: 1, bottom: -1, top: 1 },
      }),
    );

    // Unexpected getter error message is not leaked by parseTool.
    const poisoned: Record<string, unknown> = {};
    Object.defineProperty(poisoned, 'graphId', {
      enumerable: true,
      get() {
        throw new Error('INTERNAL_SECRET_MESSAGE');
      },
    });
    assert.throws(
      () => parseTool('get_graph', poisoned),
      (err: unknown) =>
        err instanceof DomainError &&
        err.code === 'INVALID_INPUT' &&
        !err.message.includes('INTERNAL_SECRET_MESSAGE'),
    );
  });
  it('tears down a dirty remote headless adapter on post-apply quota commit failure and replays the receipt', async () => {
    const remoteDir = mkdtempSync(join(tmpdir(), 'desmos-service-remote-'));
    const principal = {
      issuer: 'https://issuer.example',
      subject: 'alice',
      project: 'default',
      maxGraphs: 5,
      maxBytes: 1024 * 1024,
    };
    const frameBytes = (f: Frame) =>
      Buffer.byteLength(
        JSON.stringify({ spec: f.spec, nativeState: f.nativeState, analysis: f.analysis }),
        'utf8',
      );
    let rStore = new Store(remoteDir, principal);
    const probeService = new GraphService(rStore, 'https://mcp.example', { headlessOnly: true });
    const gid = String((await probeService.run('create_graph', { title: 'Tight' })).graphId);
    const initial = rStore.get(gid);
    const baseBytes = frameBytes(initial);
    // Enough room for initial revision + begin() headroom (with key+hash+actor),
    // but NOT enough room to commit the new revision carrying the 500-char expression.
    const opHeadroom =
      Buffer.byteLength('mcp', 'utf8') +
      Buffer.byteLength('quota-fail', 'utf8') +
      64 +
      TERMINAL_RECEIPT_RESERVE_BYTES;
    const tightMaxBytes = baseBytes + opHeadroom + 24;
    rStore.close();

    rStore = new Store(remoteDir, { ...principal, maxBytes: tightMaxBytes });
    const rService = new GraphService(rStore, 'https://mcp.example', { headlessOnly: true });
    const released: string[] = [];
    let launches = 0;
    const dirty = new Mock(gid, 'headless');
    dirty.request = async (c) => {
      if (c.method === 'apply') {
        dirty.mutations++;
        dirty.seq++;
        dirty.frame = { spec: c.spec, nativeState: { mock: true, dirty: true }, analysis: {} };
        return { kind: 'state', frame: dirty.frame, eventSequence: dirty.seq };
      }
      if (c.method === 'read') return { kind: 'state', frame: dirty.frame, eventSequence: dirty.seq };
      if ('spec' in c) dirty.frame = { spec: c.spec, nativeState: { mock: true }, analysis: {} };
      return { kind: 'state', frame: dirty.frame, eventSequence: dirty.seq };
    };
    rService.releaseGraph = async (target) => {
      released.push(target);
    };
    rService.startHeadless = async (target) => {
      launches++;
      const fresh = new Mock(target, 'headless');
      await rService.attach(fresh);
    };
    try {
      await rService.attach(dirty);
      const args = {
        graphId: gid,
        expectedRevision: 0,
        idempotencyKey: 'quota-fail',
        operations: [{ op: 'set_expression', id: 'big', latex: 'a=' + '1'.repeat(500) }],
      };
      const res = await rService.run('apply_operations', args);
      assert.equal(res.status, 'error');
      assert.equal(res.code, 'QUOTA_EXCEEDED');
      assert.equal(res.revision, 0);
      assert.notEqual(res.live, true);
      assert.ok(Buffer.byteLength(JSON.stringify(res), 'utf8') <= TERMINAL_RECEIPT_RESERVE_BYTES);
      assert.equal(dirty.mutations, 1);
      assert.equal(dirty.disconnected, 'Commit failed');
      assert.deepEqual(released, [gid]);
      assert.equal((await rService.run('get_graph', { graphId: gid })).live, false);
      assert.equal(rStore.get(gid).revision, 0);
      assert.deepEqual(rStore.get(gid).spec.expressions, []);

      // Dirty adapter can no longer flush its rejected edit as user or calculator.
      dirty.seq++;
      await rService.changed(dirty, dirty.seq);
      await rService.checkpointAll();
      assert.equal(rStore.get(gid).revision, 0);
      assert.deepEqual(rStore.get(gid).spec.expressions, []);
      assert.equal(rStore.history(gid).length, 1);

      // Replaying the key returns the bounded persisted receipt without relaunching headless.
      const replayed = await rService.run('apply_operations', args);
      assert.equal(replayed.replayed, true);
      assert.equal(replayed.status, 'error');
      assert.equal(replayed.code, 'QUOTA_EXCEEDED');
      assert.equal(replayed.revision, 0);
      assert.equal(launches, 0);
      assert.equal(
        (
          await rService.run('apply_operations', {
            ...args,
            operations: [{ op: 'set_expression', id: 'big', latex: 'a=9' }],
          })
        ).code,
        'IDEMPOTENCY_CONFLICT',
      );

      // A subsequent live read relaunches a fresh adapter hydrated from unchanged revision 0.
      const evaluated = await rService.run('validate_graph', { graphId: gid });
      assert.equal(evaluated.status, 'ok');
      assert.equal(launches, 1);
      assert.equal(rStore.get(gid).revision, 0);
      assert.deepEqual(rStore.get(gid).spec.expressions, []);

      const db = new DatabaseSync(join(remoteDir, 'remote.sqlite'), { readOnly: true });
      try {
        const used = Number(
          db
            .prepare(
              `SELECT
                (SELECT COALESCE(SUM(bytes), 0) FROM revisions WHERE project_id=?) +
                (SELECT COALESCE(SUM(bytes), 0) FROM operations WHERE project_id=?) +
                (SELECT COALESCE(SUM(bytes), 0) FROM snapshots WHERE project_id=?) AS total`,
            )
            .get(rStore.workspaceId, rStore.workspaceId, rStore.workspaceId)!.total,
        );
        assert.ok(used <= tightMaxBytes);
      } finally {
        db.close();
      }
    } finally {
      rStore.close();
      rmSync(remoteDir, { recursive: true, force: true });
    }
  });
  it('tears down uncertain or dirty adapters even when Store.finish fails on quota or DB errors', async () => {
    service.detach(adapter);
    const released: string[] = [];
    const remoteService = new GraphService(store, 'https://mcp.example', { headlessOnly: true });
    remoteService.releaseGraph = async (target) => {
      released.push(target);
    };
    const origFinish = store.finish.bind(store);
    const origCommit = store.commit.bind(store);
    try {
      // Subcase A: BRIDGE_TIMEOUT + finish throwing QUOTA_EXCEEDED.
      const a1 = new Mock(id, 'headless');
      a1.lose = true;
      await remoteService.attach(a1);
      store.finish = () => {
        throw new Fault('QUOTA_EXCEEDED', 'No room');
      };
      const r1 = await remoteService.run('apply_operations', {
        graphId: id,
        expectedRevision: 0,
        idempotencyKey: 'uncertain-quota',
        operations: [{ op: 'set_expression', id: 'a', latex: 'a=1' }],
      });
      assert.equal(r1.code, 'EXECUTION_UNCERTAIN');
      assert.equal(r1.live, false);
      assert.equal(a1.disconnected, 'Execution uncertain');
      assert.deepEqual(released, [id]);
      assert.equal((await remoteService.run('get_graph', { graphId: id })).live, false);
      assert.equal(
        (
          await remoteService.run('apply_operations', {
            graphId: id,
            expectedRevision: 0,
            idempotencyKey: 'uncertain-quota',
            operations: [{ op: 'set_expression', id: 'a', latex: 'a=1' }],
          })
        ).code,
        'EXECUTION_UNCERTAIN',
      );

      // Subcase B: BRIDGE_TIMEOUT + finish throwing raw DB error.
      released.length = 0;
      const a2 = new Mock(id, 'headless');
      a2.lose = true;
      await remoteService.attach(a2);
      store.finish = () => {
        throw new Error('SQLITE_FULL: disk full');
      };
      const r2 = await remoteService.run('apply_operations', {
        graphId: id,
        expectedRevision: 0,
        idempotencyKey: 'uncertain-db',
        operations: [{ op: 'set_expression', id: 'a', latex: 'a=2' }],
      });
      assert.equal(r2.code, 'EXECUTION_UNCERTAIN');
      assert.equal(r2.live, false);
      assert.equal(a2.disconnected, 'Execution uncertain');
      assert.deepEqual(released, [id]);

      // Subcase C: apply succeeded, commit threw QUOTA_EXCEEDED, and finish threw raw DB error.
      released.length = 0;
      const a3 = new Mock(id, 'headless');
      await remoteService.attach(a3);
      store.commit = () => {
        throw new Fault('QUOTA_EXCEEDED', 'Workspace storage byte budget exceeded');
      };
      const r3 = await remoteService.run('apply_operations', {
        graphId: id,
        expectedRevision: 0,
        idempotencyKey: 'commit-and-finish-fail',
        operations: [{ op: 'set_expression', id: 'a', latex: 'a=3' }],
      });
      assert.equal(r3.code, 'QUOTA_EXCEEDED');
      assert.equal(r3.revision, 0);
      assert.equal(r3.live, false);
      assert.equal(a3.disconnected, 'Commit failed');
      assert.deepEqual(released, [id]);
      assert.equal(store.get(id).revision, 0);

      // Subcase D: strict rollback + finish throwing raw DB error tears down and reports uncertain.
      released.length = 0;
      store.commit = origCommit;
      const a4 = new Mock(id, 'headless');
      await remoteService.attach(a4);
      const r4 = await remoteService.run('apply_operations', {
        graphId: id,
        expectedRevision: 0,
        idempotencyKey: 'rollback-finish-fail',
        operations: [{ op: 'set_expression', id: 'bad', latex: 'x=' }],
      });
      assert.equal(r4.code, 'EXECUTION_UNCERTAIN');
      assert.equal(r4.live, false);
      assert.equal(a4.disconnected, 'Execution uncertain');
      assert.deepEqual(released, [id]);
      assert.equal(store.get(id).revision, 0);
    } finally {
      store.finish = origFinish;
      store.commit = origCommit;
    }

    // Local mode also detaches and disconnects a dirty web-app adapter on commit failure.
    const localDirty = new Mock(id, 'web-app');
    await service.attach(localDirty);
    const localOrigCommit = store.commit.bind(store);
    try {
      store.commit = () => {
        throw new Fault('PERSISTENCE_ERROR', 'Simulated commit failure');
      };
      const localRes = await write(0, 'a=99', 'local-commit-fail');
      assert.equal(localRes.code, 'PERSISTENCE_ERROR');
      assert.equal(localRes.live, false);
      assert.equal(localDirty.disconnected, 'Commit failed');
      assert.equal((await run('get_graph')).live, false);
    } finally {
      store.commit = localOrigCommit;
    }
    localDirty.seq++;
    await service.changed(localDirty, localDirty.seq);
    assert.equal(store.get(id).revision, 0);
  });
  it('persists a bounded compact rollback receipt when full diagnostics exceed remote quota', async () => {
    const remoteDir = mkdtempSync(join(tmpdir(), 'desmos-service-rollback-'));
    const principal = {
      issuer: 'https://issuer.example',
      subject: 'bob',
      project: 'default',
      maxGraphs: 5,
      maxBytes: 1024 * 1024,
    };
    let rStore = new Store(remoteDir, principal);
    const setup = new GraphService(rStore, 'https://mcp.example', { headlessOnly: true });
    const gid = String((await setup.run('create_graph', { title: 'Rollback quota' })).graphId);
    const baseBytes = Buffer.byteLength(
      JSON.stringify({
        spec: rStore.get(gid).spec,
        nativeState: rStore.get(gid).nativeState,
        analysis: rStore.get(gid).analysis,
      }),
      'utf8',
    );
    const key = 'big-rollback';
    const hydratedFrameBytes = Buffer.byteLength(
      JSON.stringify({
        spec: rStore.get(gid).spec,
        nativeState: { mock: true },
        analysis: rStore.get(gid).analysis,
      }),
      'utf8',
    );
    assert.ok(hydratedFrameBytes >= baseBytes);
    const maxBytes =
      hydratedFrameBytes +
      Buffer.byteLength('mcp', 'utf8') +
      Buffer.byteLength(key, 'utf8') +
      64 +
      TERMINAL_RECEIPT_RESERVE_BYTES;
    rStore.close();

    rStore = new Store(remoteDir, { ...principal, maxBytes });
    const rService = new GraphService(rStore, 'https://mcp.example', { headlessOnly: true });
    const adapterRemote = new Mock(gid, 'headless');
    adapterRemote.request = async (c) => {
      if (c.method === 'apply') {
        return {
          kind: 'state',
          eventSequence: adapterRemote.seq,
          frame: adapterRemote.frame,
          rejected: { bad: { isError: true, errorMessage: 'E'.repeat(2000) } },
        };
      }
      if ('spec' in c) adapterRemote.frame = { spec: c.spec, nativeState: { mock: true }, analysis: {} };
      return { kind: 'state', frame: adapterRemote.frame, eventSequence: adapterRemote.seq };
    };
    try {
      await rService.attach(adapterRemote);
      const args = {
        graphId: gid,
        expectedRevision: 0,
        idempotencyKey: key,
        operations: [{ op: 'set_expression', id: 'bad', latex: 'x=' }],
      };
      const res = await rService.run('apply_operations', args);
      assert.equal(res.status, 'rolled_back');
      assert.equal(res.code, 'EXPRESSION_ERROR');
      assert.equal(res.graphId, gid);
      assert.equal(res.revision, 0);
      assert.match(String(res.message), /Diagnostics omitted/);
      assert.equal('rejectedAnalysis' in res, false);
      assert.equal('diagnostics' in res, false);
      assert.ok(Buffer.byteLength(JSON.stringify(res), 'utf8') <= TERMINAL_RECEIPT_RESERVE_BYTES);
      assert.equal(adapterRemote.disconnected, undefined);

      const replayed = await rService.run('apply_operations', args);
      assert.deepEqual(replayed, { ...res, replayed: true });
    } finally {
      rStore.close();
      rmSync(remoteDir, { recursive: true, force: true });
    }
  });
  it('labels remote incidental animation checkpoints as calculator while preserving local user actor', async () => {
    const notices: Notice[] = [];
    adapter.notify = (n) => {
      adapter.ack = n.eventSequence;
      notices.push(n);
    };
    adapter.frame.spec.expressions.push({ id: 't', type: 'expression', latex: 't=1' });
    adapter.seq++;
    await service.changed(adapter, adapter.seq);
    assert.equal(store.history(id)[0]?.actor, 'user');
    assert.equal(notices.at(-1)?.actor, 'user');

    service.detach(adapter);
    const remoteNotices: Notice[] = [];
    const remoteService = new GraphService(store, 'https://mcp.example', { headlessOnly: true });
    const headless = new Mock(id, 'headless');
    headless.notify = (n) => {
      headless.ack = n.eventSequence;
      remoteNotices.push(n);
    };
    await remoteService.attach(headless);
    headless.frame.spec.expressions[0] = { id: 't', type: 'expression', latex: 't=2' };
    headless.seq++;
    await remoteService.changed(headless, headless.seq);
    assert.equal(store.history(id)[0]?.actor, 'calculator');
    assert.equal(store.history(id)[0]?.action, 'edit');
    assert.equal(remoteNotices.at(-1)?.actor, 'calculator');
  });
});
