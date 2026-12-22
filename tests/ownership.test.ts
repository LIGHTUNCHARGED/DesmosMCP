import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { z } from 'zod/v4';
import { Frame } from '../src/protocol.js';
import { portable, Store, StorePrincipal, TERMINAL_RECEIPT_RESERVE_BYTES } from '../src/store.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'desmos-ownership-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFrame(id: string = randomUUID(), title = 'Test graph', latex = 'a=1'): Frame {
  return {
    spec: {
      schemaVersion: '1.0',
      id,
      title,
      calculatorType: '2d',
      expressions: [{ id: 'a', type: 'expression', latex }],
      viewport: { left: -10, right: 10, bottom: -10, top: 10 },
      settings: { showGrid: true },
    },
    nativeState: { version: 11, expressions: { list: [] } },
    analysis: {},
  };
}

function makePrincipal(overrides: Partial<StorePrincipal> = {}): StorePrincipal {
  return {
    issuer: 'https://issuer-a.example',
    subject: 'user-a',
    project: 'default',
    maxGraphs: 10,
    maxBytes: 1024 * 1024,
    ...overrides,
  };
}

function tryDirLink(target: string, path: string): boolean {
  const types: ('dir' | 'junction')[] = process.platform === 'win32' ? ['dir', 'junction'] : ['dir'];
  for (const type of types) {
    try {
      symlinkSync(target, path, type);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EACCES') continue;
      throw err;
    }
  }
  return false;
}

function snapshotBytes(graph: Parameters<typeof portable>[0]): number {
  return Buffer.byteLength(JSON.stringify(portable(graph), null, 2) + '\n', 'utf8');
}

function frameBytes(frame: Frame): number {
  return Buffer.byteLength(
    JSON.stringify({
      spec: frame.spec,
      nativeState: frame.nativeState,
      analysis: frame.analysis,
    }),
    'utf8',
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
  }
});

describe('Store remote ownership and isolation', () => {
  it('separates remote.sqlite from local graphs.sqlite with durable random workspace IDs', () => {
    const dir = makeTempDir();
    const local = new Store(dir);
    assert.equal(local.workspaceId, 'local');
    const localGraph = local.create(makeFrame(randomUUID(), 'Local'), 'mcp');
    const localSnap = local.save(localGraph, 'local-snap');
    local.close();

    const pA1 = makePrincipal({ subject: 'alice', project: 'default' });
    const pA2 = makePrincipal({ subject: 'alice', project: 'sandbox' });
    const pB1 = makePrincipal({ subject: 'bob', project: 'default' });
    const pAltIssuer = makePrincipal({
      issuer: 'https://issuer-b.example',
      subject: 'alice',
      project: 'default',
    });

    const sA1 = new Store(dir, pA1);
    const sA2 = new Store(dir, pA2);
    const sB1 = new Store(dir, pB1);
    const sAlt = new Store(dir, pAltIssuer);
    const sA1Dup = new Store(dir, pA1);

    try {
      const ids = [sA1.workspaceId, sA2.workspaceId, sB1.workspaceId, sAlt.workspaceId];
      for (const id of ids) assert.equal(z.uuid().safeParse(id).success, true);
      assert.equal(new Set(ids).size, 4);
      assert.equal(sA1Dup.workspaceId, sA1.workspaceId);

      assert.equal(existsSync(join(dir, 'graphs.sqlite')), true);
      assert.equal(existsSync(join(dir, 'remote.sqlite')), true);
      assert.equal(existsSync(join(dir, 'graphs', localSnap + '.desmos.json')), true);
      assert.deepEqual(sA1.list(), []);

      const remoteGraph = sA1.create(makeFrame(randomUUID(), 'Remote A1'), 'mcp');
      const remoteSnap = sA1.save(remoteGraph, 'remote-snap');
      assert.equal(
        existsSync(join(dir, 'remote-graphs', sA1.workspaceId, remoteSnap + '.desmos.json')),
        true,
      );
      assert.equal(existsSync(join(dir, 'graphs', remoteSnap + '.desmos.json')), false);

      const localReopened = new Store(dir);
      try {
        assert.deepEqual(
          localReopened.list().map((g) => g.graphId),
          [localGraph.spec.id],
        );
        assert.throws(() => localReopened.load(remoteSnap), { code: 'INVALID_INPUT' });
      } finally {
        localReopened.close();
      }
    } finally {
      sA1Dup.close();
      sAlt.close();
      sB1.close();
      sA2.close();
      sA1.close();
    }

    const reopened = new Store(dir, pA1);
    try {
      assert.equal(reopened.workspaceId, sA1.workspaceId);
      assert.equal(reopened.list().length, 1);
    } finally {
      reopened.close();
    }
  });

  it('rejects malformed principals without falling back to the local database', () => {
    const dir = makeTempDir();
    const invalid: unknown[] = [
      null,
      makePrincipal({ issuer: '' }),
      makePrincipal({ issuer: '   ' }),
      makePrincipal({ subject: 'bad\nuser' }),
      makePrincipal({ project: '' }),
      makePrincipal({ maxGraphs: -1 }),
      makePrincipal({ maxGraphs: 1.5 }),
      makePrincipal({ maxBytes: -10 }),
      makePrincipal({ maxBytes: Number.NaN }),
    ];
    for (const candidate of invalid) {
      assert.throws(() => new Store(dir, candidate as StorePrincipal), {
        code: 'INVALID_INPUT',
      });
    }
    assert.equal(existsSync(join(dir, 'graphs.sqlite')), false);
    assert.equal(existsSync(join(dir, 'remote.sqlite')), false);
  });

  it('enforces users, projects, and non-null owner/project foreign keys in remote.sqlite', () => {
    const dir = makeTempDir();
    const sA = new Store(dir, makePrincipal({ subject: 'alice', project: 'p1' }));
    const sB = new Store(dir, makePrincipal({ subject: 'bob', project: 'p1' }));
    const gA = sA.create(makeFrame(randomUUID(), 'Alice graph'), 'mcp');
    const wsA = sA.workspaceId;
    const wsB = sB.workspaceId;
    sA.close();
    sB.close();

    const db = new DatabaseSync(join(dir, 'remote.sqlite'));
    try {
      db.exec('PRAGMA foreign_keys = ON');
      assert.equal(Number(db.prepare('PRAGMA user_version').get()!.user_version), 1);

      const userRow = db
        .prepare('SELECT id FROM users WHERE issuer=? AND subject=?')
        .get('https://issuer-a.example', 'alice') as { id: string };
      const bobRow = db
        .prepare('SELECT id FROM users WHERE issuer=? AND subject=?')
        .get('https://issuer-a.example', 'bob') as { id: string };
      assert.equal(z.uuid().safeParse(userRow.id).success, true);

      const graphRow = db
        .prepare('SELECT owner_id, project_id FROM graphs WHERE id=?')
        .get(gA.spec.id) as { owner_id: string; project_id: string };
      assert.equal(graphRow.owner_id, userRow.id);
      assert.equal(graphRow.project_id, wsA);

      const insertGraph = db.prepare(
        "INSERT INTO graphs(id,owner_id,project_id,title,revision,created,updated,undo,redo,paused) VALUES(?,?,?,?,0,'t','t','[]','[]',0)",
      );
      // NULL owner_id rejected.
      assert.throws(() => insertGraph.run(randomUUID(), null, wsA, 'bad'));
      // Unknown owner_id rejected.
      assert.throws(() => insertGraph.run(randomUUID(), randomUUID(), wsA, 'bad'));
      // Unknown project_id rejected.
      assert.throws(() => insertGraph.run(randomUUID(), userRow.id, randomUUID(), 'bad'));
      // Mismatched (project_id, owner_id) rejected.
      assert.throws(() => insertGraph.run(randomUUID(), bobRow.id, wsA, 'bad'));
      assert.throws(() => insertGraph.run(randomUUID(), userRow.id, wsB, 'bad'));
    } finally {
      db.close();
    }
  });

  it('rejects cross-user and cross-project access with nondisclosing errors across all Store methods', () => {
    const dir = makeTempDir();
    const sA1 = new Store(dir, makePrincipal({ subject: 'alice', project: 'p1' }));
    const sA2 = new Store(dir, makePrincipal({ subject: 'alice', project: 'p2' }));
    const sB1 = new Store(dir, makePrincipal({ subject: 'bob', project: 'p1' }));

    try {
      const gA = sA1.create(makeFrame(randomUUID(), 'Secret A'), 'mcp');
      const idA = gA.spec.id;
      const opA = { graphId: idA, actor: 'mcp', key: 'k1', hash: 'h1' };
      sA1.begin(opA);
      const nextA = sA1.next(gA, makeFrame(idA, 'Secret A v1', 'a=2'), 'set_slider');
      sA1.commit(nextA, 'mcp', 'set_slider', opA, { status: 'applied', revision: 1 });
      const snapA = sA1.save(nextA, 'snap-a');

      const missingId = randomUUID();
      const missingSnap = randomUUID();

      for (const other of [sA2, sB1]) {
        assert.deepEqual(other.list(), []);

        // Verify foreign graph ID and nonexistent UUID produce identical nondisclosing errors.
        for (const targetId of [idA, missingId]) {
          assert.throws(() => other.get(targetId), {
            code: 'GRAPH_NOT_FOUND',
            message: 'Unknown graphId',
          });
          assert.throws(() => other.at(targetId, 0), {
            code: 'GRAPH_NOT_FOUND',
            message: 'Unknown graphId',
          });
          assert.throws(() => other.at(targetId, 999), {
            code: 'GRAPH_NOT_FOUND',
            message: 'Unknown graphId',
          });
          assert.throws(() => other.history(targetId), {
            code: 'GRAPH_NOT_FOUND',
            message: 'Unknown graphId',
          });
          assert.throws(() => other.pause(targetId, true), {
            code: 'GRAPH_NOT_FOUND',
            message: 'Unknown graphId',
          });
          assert.throws(() => other.checkpoint({ ...nextA, spec: { ...nextA.spec, id: targetId } }), {
            code: 'GRAPH_NOT_FOUND',
            message: 'Unknown graphId',
          });
          assert.throws(
            () =>
              other.commit(
                other.next(
                  { ...nextA, spec: { ...nextA.spec, id: targetId } },
                  makeFrame(targetId, 'Hijack'),
                  'edit',
                ),
                'mcp',
                'edit',
              ),
            { code: 'GRAPH_NOT_FOUND', message: 'Unknown graphId' },
          );
          assert.throws(() => other.replay({ graphId: targetId, actor: 'mcp', key: 'k1', hash: 'h1' }), {
            code: 'GRAPH_NOT_FOUND',
            message: 'Unknown graphId',
          });
          assert.throws(() => other.begin({ graphId: targetId, actor: 'mcp', key: 'k2', hash: 'h2' }), {
            code: 'GRAPH_NOT_FOUND',
            message: 'Unknown graphId',
          });
          assert.throws(
            () => other.finish({ graphId: targetId, actor: 'mcp', key: 'k1', hash: 'h1' }, { ok: true }),
            { code: 'GRAPH_NOT_FOUND', message: 'Unknown graphId' },
          );
          assert.throws(() => other.snapshots(targetId), {
            code: 'GRAPH_NOT_FOUND',
            message: 'Unknown graphId',
          });
          assert.throws(() => other.save({ ...nextA, spec: { ...nextA.spec, id: targetId } }, 'leak'), {
            code: 'GRAPH_NOT_FOUND',
            message: 'Unknown graphId',
          });
          assert.throws(() => other.deleteGraph(targetId, 1), {
            code: 'GRAPH_NOT_FOUND',
            message: 'Unknown graphId',
          });
          assert.throws(() => other.deleteGraph(targetId, 999), {
            code: 'GRAPH_NOT_FOUND',
            message: 'Unknown graphId',
          });
        }

        for (const targetSnap of [snapA, missingSnap]) {
          assert.throws(() => other.load(targetSnap), {
            code: 'INVALID_INPUT',
            message: 'Unknown snapshot',
          });
        }
      }

      // Alice's graph remains intact and unpaused.
      const stillThere = sA1.get(idA);
      assert.equal(stillThere.revision, 1);
      assert.equal(stillThere.paused, false);
      assert.equal(sA1.history(idA).length, 2);
      assert.equal(sA1.snapshots(idA).length, 1);
      assert.deepEqual(sA1.replay(opA), { status: 'applied', revision: 1 });

      // Same graphId created independently in two workspaces does not collide or leak.
      const sharedId = randomUUID();
      const gSharedA = sA1.create(makeFrame(sharedId, 'Alice shared'), 'mcp');
      const gSharedB = sB1.create(makeFrame(sharedId, 'Bob shared'), 'mcp');
      sA1.pause(sharedId, true);
      const opSharedA = { graphId: sharedId, actor: 'mcp', key: 'same', hash: 'hash-a' };
      const opSharedB = { graphId: sharedId, actor: 'mcp', key: 'same', hash: 'hash-b' };
      sA1.begin(opSharedA);
      sA1.finish(opSharedA, { owner: 'A' });
      assert.equal(sB1.replay(opSharedB), undefined);
      sB1.begin(opSharedB);
      sB1.finish(opSharedB, { owner: 'B' });
      assert.equal(sA1.get(sharedId).spec.title, 'Alice shared');
      assert.equal(sB1.get(sharedId).spec.title, 'Bob shared');
      assert.equal(sA1.get(sharedId).paused, true);
      assert.equal(sB1.get(sharedId).paused, false);
      assert.deepEqual(sA1.replay(opSharedA), { owner: 'A' });
      assert.deepEqual(sB1.replay(opSharedB), { owner: 'B' });

      // Mismatched operation.graphId rejected in commit.
      assert.throws(
        () =>
          sA1.commit(sA1.next(gSharedA, makeFrame(sharedId, 'bad'), 'edit'), 'mcp', 'edit', opA, {
            bad: true,
          }),
        { code: 'INVALID_INPUT' },
      );
      assert.equal(sA1.get(sharedId).revision, 0);
      assert.deepEqual(sB1.deleteGraph(gSharedB.spec.id, 0), { cleanupPending: false });
      assert.equal(sA1.get(sharedId).spec.title, 'Alice shared');
    } finally {
      sB1.close();
      sA2.close();
      sA1.close();
    }
  });

  it('allows snapshot loading between graphs only within the same project and scopes paths', (t) => {
    const dir = makeTempDir();
    const outsideDir = makeTempDir();
    const sA1 = new Store(dir, makePrincipal({ subject: 'alice', project: 'p1' }));
    const sA2 = new Store(dir, makePrincipal({ subject: 'alice', project: 'p2' }));
    const sB1 = new Store(dir, makePrincipal({ subject: 'bob', project: 'p1' }));

    try {
      const g1 = sA1.create(makeFrame(randomUUID(), 'Source', 'a=5'), 'mcp');
      const g2 = sA1.create(makeFrame(randomUUID(), 'Target', 'b=9'), 'mcp');
      const snapId = sA1.save(g1, 'cross-graph-same-project');

      const srcPath = join(dir, 'remote-graphs', sA1.workspaceId, snapId + '.desmos.json');
      assert.equal(existsSync(srcPath), true);

      // Same project can load snapshot and apply it to another graph.
      const loaded = sA1.load(snapId);
      assert.equal(loaded.spec.id, g1.spec.id);
      const restored = sA1.next(
        g2,
        { ...loaded, spec: { ...loaded.spec, id: g2.spec.id } },
        'load_graph',
      );
      sA1.commit(restored, 'mcp', 'load_graph');
      assert.equal(sA1.get(g2.spec.id).spec.title, 'Source');

      // Other project of same user and other user cannot load the snapshot.
      assert.throws(() => sA2.load(snapId), { code: 'INVALID_INPUT', message: 'Unknown snapshot' });
      assert.throws(() => sB1.load(snapId), { code: 'INVALID_INPUT', message: 'Unknown snapshot' });

      // Copying the file into workspace B's directory without a DB row still fails load.
      const forgedPath = join(dir, 'remote-graphs', sB1.workspaceId, snapId + '.desmos.json');
      copyFileSync(srcPath, forgedPath);
      assert.throws(() => sB1.load(snapId), { code: 'INVALID_INPUT', message: 'Unknown snapshot' });

      // Symlinking workspace A's snapshot directory blocks only workspace A.
      const wsADir = join(dir, 'remote-graphs', sA1.workspaceId);
      const backupDir = join(dir, 'ws-a-backup');
      renameSync(wsADir, backupDir);
      if (tryDirLink(outsideDir, wsADir)) {
        assert.throws(() => sA1.load(snapId), { code: 'PERSISTENCE_ERROR' });
        assert.throws(() => sA1.save(g1, 'blocked'), { code: 'PERSISTENCE_ERROR' });
        assert.deepEqual(readdirSync(outsideDir), []);

        const gB = sB1.create(makeFrame(randomUUID(), 'Bob unaffected'), 'mcp');
        const snapB = sB1.save(gB, 'ok');
        assert.equal(sB1.load(snapB).spec.id, gB.spec.id);
        rmSync(wsADir, { recursive: true, force: true });
        renameSync(backupDir, wsADir);
      } else {
        renameSync(backupDir, wsADir);
        t.diagnostic('Directory symlink/junction creation not permitted in this environment');
      }
    } finally {
      sB1.close();
      sA2.close();
      sA1.close();
    }
  });

  it('scopes startup recovery of unresolved operations and tombstones to each workspace', () => {
    const dir = makeTempDir();
    const pA1 = makePrincipal({ subject: 'alice', project: 'p1' });
    const pA2 = makePrincipal({ subject: 'alice', project: 'p2' });
    const pB1 = makePrincipal({ subject: 'bob', project: 'p1' });

    const sA1 = new Store(dir, pA1);
    const sA2 = new Store(dir, pA2);
    const sB1 = new Store(dir, pB1);
    const wsA1 = sA1.workspaceId;
    const wsB1 = sB1.workspaceId;

    const gA1 = sA1.create(makeFrame(randomUUID(), 'A1'), 'mcp');
    const gA2 = sA2.create(makeFrame(randomUUID(), 'A2'), 'mcp');
    const gB1 = sB1.create(makeFrame(randomUUID(), 'B1'), 'mcp');

    const opA1 = { graphId: gA1.spec.id, actor: 'mcp', key: 'pending-a', hash: 'ha' };
    const opB1 = { graphId: gB1.spec.id, actor: 'mcp', key: 'pending-b', hash: 'hb' };
    sA1.begin(opA1);
    sB1.begin(opB1);

    const tombstoneA = randomUUID();
    const tombstoneFileA = join(dir, 'remote-graphs', wsA1, tombstoneA + '.desmos.json');
    writeFileSync(tombstoneFileA, '{}', 'utf8');
    const tombstoneB = randomUUID();
    const tombstoneFileB = join(dir, 'remote-graphs', wsB1, tombstoneB + '.desmos.json');
    writeFileSync(tombstoneFileB, '{}', 'utf8');

    const db = new DatabaseSync(join(dir, 'remote.sqlite'));
    try {
      db.prepare(
        'INSERT INTO pending_snapshot_deletions(snapshotId,project_id,graphId) VALUES(?,?,?)',
      ).run(tombstoneA, wsA1, gA1.spec.id);
      db.prepare(
        'INSERT INTO pending_snapshot_deletions(snapshotId,project_id,graphId) VALUES(?,?,?)',
      ).run(tombstoneB, wsB1, gB1.spec.id);
    } finally {
      db.close();
    }

    sA1.close();
    sA2.close();
    sB1.close();

    // Restarting workspace A2 must not touch A1 or B1 unresolved ops or tombstones.
    const sA2Reopened = new Store(dir, pA2);
    try {
      assert.equal(sA2Reopened.get(gA2.spec.id).spec.title, 'A2');
      assert.equal(existsSync(tombstoneFileA), true);
      assert.equal(existsSync(tombstoneFileB), true);
      const aux = new DatabaseSync(join(dir, 'remote.sqlite'));
      try {
        assert.equal(
          aux
            .prepare('SELECT result FROM operations WHERE project_id=? AND key=?')
            .get(wsA1, 'pending-a')!.result,
          null,
        );
        assert.equal(
          aux
            .prepare('SELECT result FROM operations WHERE project_id=? AND key=?')
            .get(wsB1, 'pending-b')!.result,
          null,
        );
        assert.equal(
          aux
            .prepare('SELECT COUNT(*) AS c FROM pending_snapshot_deletions WHERE snapshotId IN (?,?)')
            .get(tombstoneA, tombstoneB)!.c,
          2,
        );
      } finally {
        aux.close();
      }
    } finally {
      sA2Reopened.close();
    }

    // Restarting workspace A1 recovers only A1 and leaves B1 untouched.
    const sA1Reopened = new Store(dir, pA1);
    try {
      assert.equal(sA1Reopened.replay(opA1)?.code, 'EXECUTION_UNCERTAIN');
      assert.equal(existsSync(tombstoneFileA), false);
      assert.equal(existsSync(tombstoneFileB), true);
      const aux = new DatabaseSync(join(dir, 'remote.sqlite'));
      try {
        assert.equal(
          aux
            .prepare('SELECT result FROM operations WHERE project_id=? AND key=?')
            .get(wsB1, 'pending-b')!.result,
          null,
        );
        const aRow = aux
          .prepare('SELECT result, bytes FROM operations WHERE project_id=? AND key=?')
          .get(wsA1, 'pending-a') as { result: string; bytes: number };
        assert.equal(aRow.bytes, Buffer.byteLength('mcp' + 'pending-a' + 'ha' + aRow.result, 'utf8'));
      } finally {
        aux.close();
      }
    } finally {
      sA1Reopened.close();
    }

    // Restarting workspace B1 now recovers B1.
    const sB1Reopened = new Store(dir, pB1);
    try {
      assert.equal(sB1Reopened.replay(opB1)?.code, 'EXECUTION_UNCERTAIN');
      assert.equal(existsSync(tombstoneFileB), false);
    } finally {
      sB1Reopened.close();
    }
  });

  it('persists state across restarts with simultaneous tenant connections', async () => {
    const dir = makeTempDir();
    const pA1 = makePrincipal({ subject: 'alice', project: 'p1' });
    const pA2 = makePrincipal({ subject: 'alice', project: 'p2' });
    const pB1 = makePrincipal({ subject: 'bob', project: 'p1' });

    const sA1a = new Store(dir, pA1);
    const sA1b = new Store(dir, pA1);
    const sA2 = new Store(dir, pA2);
    const sB1 = new Store(dir, pB1);

    let gA1Id = '';
    let gA2Id = '';
    let gB1Id = '';
    let snapA1Id = '';
    const opA1 = { graphId: '', actor: 'mcp', key: 'op-a1', hash: 'h-a1' };

    try {
      await Promise.all([
        Promise.resolve().then(() => {
          const g = sA1a.create(makeFrame(randomUUID(), 'A1'), 'mcp');
          gA1Id = g.spec.id;
          opA1.graphId = gA1Id;
          sA1a.begin(opA1);
          const next = sA1a.next(g, makeFrame(gA1Id, 'A1 v1', 'a=3'), 'edit');
          sA1a.commit(next, 'mcp', 'edit', opA1, { status: 'applied', revision: 1 });
        }),
        Promise.resolve().then(() => {
          const g = sA2.create(makeFrame(randomUUID(), 'A2'), 'mcp');
          gA2Id = g.spec.id;
          sA2.pause(gA2Id, true);
        }),
        Promise.resolve().then(() => {
          const g = sB1.create(makeFrame(randomUUID(), 'B1'), 'mcp');
          gB1Id = g.spec.id;
          sB1.save(g, 'b1-snap');
        }),
      ]);

      // Second simultaneous connection to the same workspace immediately sees committed writes.
      const seenByDup = sA1b.get(gA1Id);
      assert.equal(seenByDup.revision, 1);
      assert.equal(seenByDup.spec.title, 'A1 v1');
      snapA1Id = sA1b.save(seenByDup, 'saved-by-second-conn');
      assert.deepEqual(
        sA1a.snapshots(gA1Id).map((s) => s.snapshotId),
        [snapA1Id],
      );
    } finally {
      sB1.close();
      sA2.close();
      sA1b.close();
      sA1a.close();
    }

    const rA1 = new Store(dir, pA1);
    const rA2 = new Store(dir, pA2);
    const rB1 = new Store(dir, pB1);
    try {
      assert.equal(rA1.get(gA1Id).revision, 1);
      assert.deepEqual(rA1.get(gA1Id).undo, [0]);
      assert.deepEqual(rA1.replay(opA1), { status: 'applied', revision: 1 });
      assert.equal(rA1.load(snapA1Id).spec.title, 'A1 v1');
      assert.equal(rA2.get(gA2Id).paused, true);
      assert.equal(rB1.snapshots(gB1Id).length, 1);
    } finally {
      rB1.close();
      rA2.close();
      rA1.close();
    }
  });

  it('enforces maxGraphs and storage byte budget per workspace without partial writes', () => {
    const dir = makeTempDir();
    const zeroStore = new Store(dir, makePrincipal({ subject: 'zero', maxGraphs: 0, maxBytes: 1024 }));
    try {
      assert.throws(() => zeroStore.create(makeFrame(), 'mcp'), { code: 'QUOTA_EXCEEDED' });
      assert.deepEqual(zeroStore.list(), []);
    } finally {
      zeroStore.close();
    }

    const base = makeFrame(randomUUID(), 'G1', 'a=1');
    const baseBytes = frameBytes(base);
    const sLimited = new Store(
      dir,
      makePrincipal({ subject: 'alice', project: 'quota', maxGraphs: 2, maxBytes: baseBytes * 2 + 120 }),
    );
    const sOther = new Store(
      dir,
      makePrincipal({ subject: 'bob', project: 'quota', maxGraphs: 1, maxBytes: baseBytes * 2 }),
    );
    try {
      // maxGraphs enforcement and per-workspace isolation.
      const g1 = sLimited.create(base, 'mcp');
      const g2 = sLimited.create(makeFrame(randomUUID(), 'G2', 'a=2'), 'mcp');
      assert.throws(() => sLimited.create(makeFrame(randomUUID(), 'G3', 'a=3'), 'mcp'), {
        code: 'QUOTA_EXCEEDED',
      });
      assert.equal(sLimited.list().length, 2);

      // Bob is unaffected by Alice's quota exhaustion.
      const b1 = sOther.create(makeFrame(randomUUID(), 'B1', 'a=4'), 'mcp');
      assert.equal(sOther.get(b1.spec.id).spec.title, 'B1');

      // Deleting one graph frees a slot.
      sLimited.deleteGraph(g2.spec.id, 0);
      assert.equal(sLimited.list().length, 1);

      // Byte budget enforcement on create, commit, checkpoint, begin, finish, and save.
      const oversizedFrame = makeFrame(randomUUID(), 'Big', 'a=' + '1'.repeat(baseBytes + 500));
      assert.throws(() => sLimited.create(oversizedFrame, 'mcp'), { code: 'QUOTA_EXCEEDED' });
      assert.equal(sLimited.list().length, 1);

      const bigNext = sLimited.next(
        g1,
        makeFrame(g1.spec.id, 'G1', 'a=' + '2'.repeat(baseBytes + 500)),
        'edit',
      );
      assert.throws(() => sLimited.commit(bigNext, 'mcp', 'edit'), { code: 'QUOTA_EXCEEDED' });
      assert.equal(sLimited.get(g1.spec.id).revision, 0);

      assert.throws(
        () =>
          sLimited.checkpoint({ ...g1, spec: { ...g1.spec, description: 'd'.repeat(baseBytes + 500) } }),
        { code: 'QUOTA_EXCEEDED' },
      );
      assert.equal(sLimited.get(g1.spec.id).spec.description, undefined);

      const bigOp = {
        graphId: g1.spec.id,
        actor: 'mcp',
        key: 'k'.repeat(200),
        hash: 'h'.repeat(baseBytes + 500),
      };
      assert.throws(() => sLimited.begin(bigOp), { code: 'QUOTA_EXCEEDED' });
      assert.equal(sLimited.replay(bigOp), undefined);

      const smallOp = { graphId: g1.spec.id, actor: 'mcp', key: 'ok', hash: 'h' };
      sLimited.begin(smallOp);
      assert.throws(() => sLimited.finish(smallOp, { blob: 'x'.repeat(baseBytes + 500) }), {
        code: 'QUOTA_EXCEEDED',
      });
      assert.throws(() => sLimited.replay(smallOp), { code: 'EXECUTION_UNCERTAIN' });

      const expectedSnapBytes = snapshotBytes(g1);
      assert.ok(expectedSnapBytes > baseBytes + 120);
      assert.throws(() => sLimited.save(g1, 'too-big'), { code: 'QUOTA_EXCEEDED' });
      assert.deepEqual(sLimited.snapshots(g1.spec.id), []);
      assert.deepEqual(readdirSync(join(dir, 'remote-graphs', sLimited.workspaceId)), []);

      // Commit rejects when combined revision + operation result delta exceeds budget.
      const commitNext = sLimited.next(g1, makeFrame(g1.spec.id, 'G1', 'a=2'), 'edit');
      assert.throws(
        () => sLimited.commit(commitNext, 'mcp', 'edit', smallOp, { blob: 'y'.repeat(200) }),
        { code: 'QUOTA_EXCEEDED' },
      );
      assert.equal(sLimited.get(g1.spec.id).revision, 0);
      assert.throws(() => sLimited.replay(smallOp), { code: 'EXECUTION_UNCERTAIN' });
    } finally {
      sOther.close();
      sLimited.close();
    }

    // Deleting a graph reclaims snapshot bytes so a replacement snapshot fits.
    const snapQuota = snapshotBytes({
      ...base,
      revision: 0,
      createdAt: new Date().toISOString(),
      undo: [],
      redo: [],
      paused: false,
    });
    const sSnapReclaim = new Store(
      dir,
      makePrincipal({ subject: 'dave', project: 'snap', maxGraphs: 2, maxBytes: baseBytes + snapQuota }),
    );
    try {
      const d1 = sSnapReclaim.create(base, 'mcp');
      sSnapReclaim.save(d1, 'first');
      assert.throws(() => sSnapReclaim.save(d1, 'second'), { code: 'QUOTA_EXCEEDED' });
      assert.deepEqual(sSnapReclaim.deleteGraph(d1.spec.id, 0), { cleanupPending: false });
      const d2 = sSnapReclaim.create(base, 'mcp');
      const d2Snap = sSnapReclaim.save(d2, 'after-delete');
      assert.equal(sSnapReclaim.load(d2Snap).spec.id, d2.spec.id);
    } finally {
      sSnapReclaim.close();
    }

    // Deleting a graph reclaims bytes; lowering maxBytes still permits reads and deleteGraph.
    const lowered = new Store(
      dir,
      makePrincipal({ subject: 'alice', project: 'quota', maxGraphs: 2, maxBytes: 10 }),
    );
    try {
      const [item] = lowered.list();
      assert.equal(lowered.get(item.graphId).spec.title, 'G1');
      assert.deepEqual(lowered.deleteGraph(item.graphId, 0), { cleanupPending: false });
      assert.deepEqual(lowered.list(), []);
    } finally {
      lowered.close();
    }

    // Revision pruning credits freed bytes so steady-state edits past MAX_HISTORY stay within budget.
    const pruneBase = makeFrame(randomUUID(), 'Prune', 'a=1');
    const pruneBudget = frameBytes(pruneBase) * 105;
    const sPrune = new Store(
      dir,
      makePrincipal({ subject: 'carol', project: 'prune', maxGraphs: 1, maxBytes: pruneBudget }),
    );
    try {
      let g = sPrune.create(pruneBase, 'mcp');
      for (let i = 0; i < 120; i++) {
        g = sPrune.next(g, makeFrame(g.spec.id, 'Prune', `a=${(i % 9) + 1}`), 'edit');
        sPrune.commit(g, 'mcp', 'edit');
      }
      assert.equal(g.revision, 120);
      assert.equal(sPrune.history(g.spec.id).length, 101);
    } finally {
      sPrune.close();
    }
  });

  it('rejects unsupported remote schema version and non-regular remote paths', () => {
    const versionDir = makeTempDir();
    const db = new DatabaseSync(join(versionDir, 'remote.sqlite'));
    db.exec('PRAGMA user_version = 99');
    db.close();
    assert.throws(() => new Store(versionDir, makePrincipal()), { code: 'PERSISTENCE_ERROR' });
    rmSync(join(versionDir, 'remote.sqlite'));

    const walDir = makeTempDir();
    mkdirSync(join(walDir, 'remote.sqlite-wal'));
    assert.throws(() => new Store(walDir, makePrincipal()), { code: 'PERSISTENCE_ERROR' });

    const rootDir = makeTempDir();
    writeFileSync(join(rootDir, 'remote-graphs'), 'not a dir', 'utf8');
    assert.throws(() => new Store(rootDir, makePrincipal()), { code: 'PERSISTENCE_ERROR' });
    assert.equal(existsSync(join(rootDir, 'remote.sqlite')), false);
  });

  it('reserves terminal error receipt headroom on remote begin and compacts oversized terminal receipts', () => {
    const dir = makeTempDir();
    const base = makeFrame(randomUUID(), 'Headroom', 'a=1');
    const baseBytes = frameBytes(base);
    const op = { graphId: base.spec.id, actor: 'mcp', key: 'k1', hash: 'h'.repeat(64) };
    const opBaseBytes = Buffer.byteLength(op.actor + op.key + op.hash, 'utf8');
    const exactBudget = baseBytes + opBaseBytes + TERMINAL_RECEIPT_RESERVE_BYTES;
    const shortBudget = exactBudget - 1;

    const tooTight = new Store(
      dir,
      makePrincipal({ subject: 'tight', project: 'p1', maxGraphs: 2, maxBytes: shortBudget }),
    );
    try {
      tooTight.create(base, 'mcp');
      assert.throws(() => tooTight.begin(op), { code: 'QUOTA_EXCEEDED' });
      assert.equal(tooTight.replay(op), undefined);
    } finally {
      tooTight.close();
    }

    const s = new Store(
      dir,
      makePrincipal({ subject: 'exact', project: 'p1', maxGraphs: 2, maxBytes: exactBudget }),
    );
    try {
      const g = s.create(base, 'mcp');
      s.begin(op);

      // Reserved bytes are counted in SQLite so another write cannot steal them.
      assert.throws(() => s.begin({ graphId: g.spec.id, actor: 'mcp', key: 'k2', hash: 'h' }), {
        code: 'QUOTA_EXCEEDED',
      });
      const db = new DatabaseSync(join(dir, 'remote.sqlite'), { readOnly: true });
      try {
        const pending = db
          .prepare('SELECT result, bytes FROM operations WHERE project_id=? AND key=?')
          .get(s.workspaceId, op.key) as { result: string | null; bytes: number };
        assert.equal(pending.result, null);
        assert.equal(pending.bytes, opBaseBytes + TERMINAL_RECEIPT_RESERVE_BYTES);
      } finally {
        db.close();
      }

      // Oversized terminal error receipt compacts within reserved headroom and shrinks bytes.
      const bigError = {
        graphId: g.spec.id,
        revision: 0,
        status: 'error',
        code: 'QUOTA_EXCEEDED',
        message: '💥'.repeat(200),
        extra: 'x'.repeat(2000),
      };
      const stored = s.finish(op, bigError);
      assert.equal(stored.status, 'error');
      assert.equal(stored.code, 'QUOTA_EXCEEDED');
      assert.equal(stored.graphId, g.spec.id);
      assert.equal(stored.revision, 0);
      assert.equal('extra' in stored, false);
      const storedJson = JSON.stringify(stored);
      const storedBytes = Buffer.byteLength(storedJson, 'utf8');
      assert.ok(storedBytes <= TERMINAL_RECEIPT_RESERVE_BYTES);
      // Ensure binary truncation did not produce a lone UTF-16 surrogate.
      assert.equal(storedJson, Buffer.from(storedJson, 'utf8').toString('utf8'));
      const msg = String(stored.message);
      let hasLoneSurrogate = false;
      for (let i = 0; i < msg.length; i++) {
        const c = msg.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = msg.charCodeAt(i + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) hasLoneSurrogate = true;
          else i++;
        } else if (c >= 0xdc00 && c <= 0xdfff) {
          hasLoneSurrogate = true;
        }
      }
      assert.equal(hasLoneSurrogate, false);
      assert.deepEqual(s.replay(op), stored);

      const aux = new DatabaseSync(join(dir, 'remote.sqlite'), { readOnly: true });
      try {
        const row = aux
          .prepare('SELECT result, bytes FROM operations WHERE project_id=? AND key=?')
          .get(s.workspaceId, op.key) as { result: string; bytes: number };
        assert.equal(row.bytes, opBaseBytes + storedBytes);
      } finally {
        aux.close();
      }
    } finally {
      s.close();
    }

    // At 100% quota utilization (after another write consumes all remaining headroom),
    // compact rollback receipt still fits via the pending op's reserved headroom.
    const fullDir = makeTempDir();
    const fillOp = { graphId: base.spec.id, actor: 'mcp', key: 'fill-k', hash: 'h'.repeat(64) };
    const fillOpBaseBytes = Buffer.byteLength(fillOp.actor + fillOp.key + fillOp.hash, 'utf8');
    const fillerFrame = makeFrame(randomUUID(), 'Filler', 'b=' + '1'.repeat(600));
    const sFull = new Store(
      fullDir,
      makePrincipal({
        subject: 'full',
        project: 'p1',
        maxGraphs: 2,
        maxBytes: baseBytes + fillOpBaseBytes + TERMINAL_RECEIPT_RESERVE_BYTES + frameBytes(fillerFrame),
      }),
    );
    try {
      const gFull = sFull.create(base, 'mcp');
      sFull.begin(fillOp);
      sFull.create(fillerFrame, 'mcp');
      const storedRollback = sFull.finish(fillOp, {
        graphId: gFull.spec.id,
        revision: 0,
        status: 'rolled_back',
        code: 'EXPRESSION_ERROR',
        message: 'New expression errors. Restored the prior graph.',
        diagnostics: [{ id: 'bad', message: 'e'.repeat(1000) }],
      });
      assert.equal(storedRollback.status, 'rolled_back');
      assert.equal(storedRollback.code, 'EXPRESSION_ERROR');
      assert.ok(
        Buffer.byteLength(JSON.stringify(storedRollback), 'utf8') <= TERMINAL_RECEIPT_RESERVE_BYTES,
      );
      assert.deepEqual(sFull.replay(fillOp), storedRollback);
    } finally {
      sFull.close();
    }

    // Even if maxBytes is lowered to 1 across restart, startup recovery shrinks the reserved row.
    const loweredDir = makeTempDir();
    const sBefore = new Store(
      loweredDir,
      makePrincipal({ subject: 'lower', project: 'p1', maxGraphs: 2, maxBytes: 100_000 }),
    );
    const gLower = sBefore.create(base, 'mcp');
    const opLower = { graphId: gLower.spec.id, actor: 'mcp', key: 'lower-k', hash: 'h'.repeat(64) };
    sBefore.begin(opLower);
    sBefore.close();

    const sAfter = new Store(
      loweredDir,
      makePrincipal({ subject: 'lower', project: 'p1', maxGraphs: 2, maxBytes: 1 }),
    );
    try {
      const recovered = sAfter.replay(opLower);
      assert.equal(recovered?.code, 'EXECUTION_UNCERTAIN');
      assert.ok(Buffer.byteLength(JSON.stringify(recovered), 'utf8') <= TERMINAL_RECEIPT_RESERVE_BYTES);
    } finally {
      sAfter.close();
    }

    // Pathological unreserved pending row never exceeds maxBytes (no unbounded writes).
    const unreservedDir = makeTempDir();
    const sUnreserved = new Store(
      unreservedDir,
      makePrincipal({ subject: 'legacy', project: 'p1', maxGraphs: 2, maxBytes: baseBytes + 10 }),
    );
    try {
      const gU = sUnreserved.create(base, 'mcp');
      const opU = { graphId: gU.spec.id, actor: 'mcp', key: 'k', hash: 'h' };
      const db = new DatabaseSync(join(unreservedDir, 'remote.sqlite'));
      try {
        db.prepare(
          'INSERT INTO operations(project_id,graphId,actor,key,hash,result,bytes) VALUES(?,?,?,?,?,NULL,?)',
        ).run(sUnreserved.workspaceId, opU.graphId, opU.actor, opU.key, opU.hash, 5);
      } finally {
        db.close();
      }
      assert.throws(
        () =>
          sUnreserved.finish(opU, {
            status: 'error',
            code: 'QUOTA_EXCEEDED',
            message: 'Too big without reserve',
          }),
        { code: 'QUOTA_EXCEEDED' },
      );
      assert.throws(() => sUnreserved.replay(opU), { code: 'EXECUTION_UNCERTAIN' });
    } finally {
      sUnreserved.close();
    }

    // Pathological graphId/code still yields a valid bounded compact receipt.
    const pathDir = makeTempDir();
    const pathBase = makeFrame('"' + '\\'.repeat(100) + '"', 'Path', 'a=1');
    const pathOp = { graphId: pathBase.spec.id, actor: 'mcp', key: 'p', hash: 'h' };
    const sPath = new Store(
      pathDir,
      makePrincipal({
        subject: 'path',
        project: 'p1',
        maxGraphs: 2,
        maxBytes:
          frameBytes(pathBase) +
          Buffer.byteLength('mcpp' + 'h', 'utf8') +
          TERMINAL_RECEIPT_RESERVE_BYTES,
      }),
    );
    try {
      sPath.create(pathBase, 'mcp');
      sPath.begin(pathOp);
      const compactPath = sPath.finish(pathOp, {
        graphId: pathBase.spec.id,
        revision: 0,
        status: 'error',
        code: '\u0000'.repeat(60),
        message: 'x'.repeat(500),
      });
      assert.equal(compactPath.status, 'error');
      assert.equal(compactPath.code, 'PERSISTENCE_ERROR');
      assert.ok(
        Buffer.byteLength(JSON.stringify(compactPath), 'utf8') <= TERMINAL_RECEIPT_RESERVE_BYTES,
      );
    } finally {
      sPath.close();
    }
  });

  it('bounds synchronous SQLITE_BUSY retries well below multi-minute stalls', () => {
    const dir = makeTempDir();
    const s = new Store(dir, makePrincipal({ subject: 'busy', project: 'p1' }));
    const locker = new DatabaseSync(join(dir, 'remote.sqlite'));
    try {
      locker.exec('BEGIN IMMEDIATE');
      const start = performance.now();
      assert.throws(() => s.create(makeFrame(randomUUID(), 'Blocked'), 'mcp'), /locked|busy/i);
      const elapsedMs = performance.now() - start;
      assert.ok(elapsedMs < 5_000, `Expected bounded busy retry, took ${elapsedMs.toFixed(0)}ms`);
      locker.exec('ROLLBACK');

      const created = s.create(makeFrame(randomUUID(), 'Unblocked'), 'mcp');
      assert.equal(created.spec.title, 'Unblocked');
    } finally {
      try {
        locker.exec('ROLLBACK');
      } catch {
        /* Already rolled back. */
      }
      locker.close();
      s.close();
    }
  });
});
