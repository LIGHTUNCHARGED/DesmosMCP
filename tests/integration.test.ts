import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { startDaemon } from '../src/daemon.js';
import { capabilities, Outgoing } from '../src/protocol.js';

test(
  'HTTP and WS reject unpaired, cross-origin, malformed and stale commands',
  { timeout: 12000 },
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'desmos-bridge-'));
    const daemon = await startDaemon({ directory, token: randomUUID(), port: 0, timeout: 400 });
    const { origin, service } = daemon;
    t.after(async () => {
      await daemon.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const { graphId } = await service.run('create_session', { title: 'Bridge test' });
    const post = (path: string, body: unknown, from = origin) =>
      fetch(origin + path, {
        method: 'POST',
        headers: { origin: from, 'X-Desmos-Workspace': '1', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    assert.equal((await post('/pair', { graphId }, 'http://invalid.local')).status, 403);
    assert.equal((await post('/rpc', { name: 'status', args: {} })).status, 403);
    assert.equal((await post('/api', { name: 'run_script', args: {} })).status, 400);
    assert.equal((await post('/api', { name: 'set_slider', args: { graphId } })).status, 400);
    const pair = async () => String((await (await post('/pair', { graphId })).json()).token);
    const open = (token: string, from = origin) =>
      new WebSocket(origin.replace('http:', 'ws:') + '/ws?session=' + graphId + '&token=' + token, {
        origin: from,
      });
    const token = await pair();
    await assert.rejects(once(open(token, 'http://invalid.local'), 'open'), /403/);
    await assert.rejects(once(open('not-a-token'), 'open'), /403/);
    const bad = open(await pair());
    await once(bad, 'open');
    bad.send('bad json');
    assert.equal((await once(bad, 'close'))[0], 4002);
    const s = open(token);
    await once(s, 'open');
    await assert.rejects(once(open(token), 'open'), /403/);
    const envelope = { protocolVersion: 1, sessionId: graphId, epoch: randomUUID() };
    s.send(
      JSON.stringify({
        ...envelope,
        type: 'adapter.hello',
        calculatorId: randomUUID(),
        kind: 'web-app',
        calculatorType: '2d',
        capabilities,
      }),
    );
    const next = async () => Outgoing.parse(JSON.parse((await once(s, 'message'))[0].toString()));
    const send = (requestId: string, result: unknown) =>
      s.send(JSON.stringify({ ...envelope, type: 'response', requestId, result }));
    const init = await next();
    assert(init.type === 'request' && init.params.method === 'hydrate');
    send(init.requestId, {
      kind: 'state',
      frame: { spec: init.params.spec, nativeState: {}, analysis: {} },
      eventSequence: 0,
    });
    assert.equal((await next()).type, 'graph.committed');
    const pending = service.run('batch_mutate', {
      graphId,
      expectedRevision: 0,
      operations: [{ op: 'set_expression', id: 'x', latex: 'x=1' }],
    });
    const read = await next();
    assert(read.type === 'request' && read.params.method === 'read');
    send(read.requestId, { kind: 'unchanged', eventSequence: 0 });
    const mutation = await next();
    assert(mutation.type === 'request' && mutation.params.method === 'apply');
    // An unrelated correlation ID cannot acknowledge a mutation.
    send(randomUUID(), { kind: 'unchanged', eventSequence: 0 });
    assert.equal((await pending).code, 'EXECUTION_UNCERTAIN');
    assert.equal((await service.run('get_graph', { graphId })).revision, 0);
    const stale = open(await pair());
    await once(stale, 'open');
    stale.send(
      JSON.stringify({
        ...envelope,
        type: 'adapter.hello',
        calculatorId: randomUUID(),
        kind: 'web-app',
        calculatorType: '2d',
        capabilities,
      }),
    );
    await once(stale, 'message');
    stale.send(JSON.stringify({ ...envelope, epoch: randomUUID(), type: 'event.heartbeat' }));
    assert.equal((await once(stale, 'close'))[0], 4002);

    const unusedToken = await pair();
    const deletion = { name: 'delete_graph', args: { graphId, expectedRevision: 0 } };
    assert.equal((await post('/api', deletion)).status, 400);
    const confirmed = { ...deletion, args: { ...deletion.args, confirm: true } };
    assert.equal((await post('/api', confirmed, 'http://invalid.local')).status, 403);
    assert.equal((await (await post('/api', confirmed)).json()).deleted, true);
    await assert.rejects(once(open(unusedToken), 'open'), /403/);
    assert.equal((await (await post('/pair', { graphId })).json()).code, 'GRAPH_NOT_FOUND');
  },
);
