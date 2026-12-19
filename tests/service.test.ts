import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Adapter, capabilities, Command, Fault, Frame, Hello, Notice, Reply } from '../src/protocol.js';
import { GraphService } from '../src/service.js';
import { Store } from '../src/store.js';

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
  disconnect() {}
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
});
