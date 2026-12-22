import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { Frame } from '../src/protocol.js';
import { remoteAccount } from '../src/remote-account.js';
import { copyRemoteData } from '../src/remote-backup.js';
import { lockStorage } from '../src/remote.js';
import { Store, type StorePrincipal } from '../src/store.js';

const tempDirs: string[] = [];

function tempDir(prefix = 'desmos-account-test-'): string {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFrame(id: string, title: string, latex: string): Frame {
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

function principal(issuer: string, subject: string, project: string): StorePrincipal {
  return { issuer, subject, project, maxGraphs: 10, maxBytes: 1024 * 1024 };
}

function tryLink(target: string, path: string, dir: boolean): boolean {
  const types: ('file' | 'dir' | 'junction')[] = dir
    ? process.platform === 'win32'
      ? ['dir', 'junction']
      : ['dir']
    : ['file'];
  for (const type of types) {
    try {
      fs.symlinkSync(target, path, type);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EACCES') continue;
      throw err;
    }
  }
  return false;
}

function seedFixture(dir: string) {
  const pA1 = principal('https://issuer-secret.example', 'alice-secret-subject', 'alpha-project');
  const pA2 = principal('https://issuer-secret.example', 'alice-secret-subject', 'beta-project');
  const pB = principal('https://issuer-other.example', 'bob-subject', 'bob-project');

  const sA1 = new Store(dir, pA1);
  const sA2 = new Store(dir, pA2);
  const sB = new Store(dir, pB);

  const gA1 = sA1.create(makeFrame(randomUUID(), 'Alice Secret Title', 'y=x^2+7'), 'mcp');
  const opA1Done = { graphId: gA1.spec.id, actor: 'mcp', key: 'secret-op-key', hash: 'secret-hash-1' };
  sA1.begin(opA1Done);
  const gA1v1 = sA1.next(gA1, makeFrame(gA1.spec.id, 'Alice Secret v1', 'y=x^2+9'), 'batch_mutate');
  sA1.commit(gA1v1, 'mcp', 'batch_mutate', opA1Done, { status: 'applied', secretNote: 'sensitive' });
  const opA1Pending = {
    graphId: gA1.spec.id,
    actor: 'mcp',
    key: 'pending-op-key',
    hash: 'secret-hash-2',
  };
  sA1.begin(opA1Pending);
  const snapA1 = sA1.save(gA1v1, 'Alice Secret Snapshot');

  const gA2 = sA2.create(makeFrame(randomUUID(), 'Alice Beta Graph', 'y=sin(x)'), 'user');
  const snapA2 = sA2.save(gA2, 'Alice Beta Snapshot');

  const gB = sB.create(makeFrame(randomUUID(), 'Bob Keep Title', 'y=2x'), 'mcp');
  const opB = { graphId: gB.spec.id, actor: 'mcp', key: 'bob-key', hash: 'bob-hash' };
  sB.begin(opB);
  sB.finish(opB, { status: 'applied' });
  const snapB = sB.save(gB, 'Bob Keep Snapshot');

  const wsA1 = sA1.workspaceId;
  const wsA2 = sA2.workspaceId;
  const wsB = sB.workspaceId;

  sA1.close();
  sA2.close();
  sB.close();

  const tombA1 = randomUUID();
  const tombA1File = join(dir, 'remote-graphs', wsA1, `${tombA1}.desmos.json`);
  fs.writeFileSync(tombA1File, '{"tombstone":"alice-present"}\n', 'utf8');

  const tombA2Missing = randomUUID();
  const tombB = randomUUID();
  const tombBFile = join(dir, 'remote-graphs', wsB, `${tombB}.desmos.json`);
  fs.writeFileSync(tombBFile, '{"tombstone":"bob-keep"}\n', 'utf8');

  const db = new DatabaseSync(join(dir, 'remote.sqlite'));
  let aliceId = '';
  let bobId = '';
  try {
    aliceId = String(
      db.prepare('SELECT id FROM users WHERE subject = ?').get('alice-secret-subject')!.id,
    );
    bobId = String(db.prepare('SELECT id FROM users WHERE subject = ?').get('bob-subject')!.id);
    const ins = db.prepare(
      'INSERT INTO pending_snapshot_deletions(snapshotId, project_id, graphId) VALUES(?, ?, ?)',
    );
    ins.run(tombA1, wsA1, gA1.spec.id);
    ins.run(tombA2Missing, wsA2, gA2.spec.id);
    ins.run(tombB, wsB, gB.spec.id);
  } finally {
    db.close();
  }

  return {
    pA1,
    pA2,
    pB,
    aliceId,
    bobId,
    wsA1,
    wsA2,
    wsB,
    graphA1: gA1.spec.id,
    graphA2: gA2.spec.id,
    graphB: gB.spec.id,
    snapA1,
    snapA2,
    snapB,
    tombA1,
    tombA2Missing,
    tombB,
    snapA1File: join(dir, 'remote-graphs', wsA1, `${snapA1}.desmos.json`),
    snapA2File: join(dir, 'remote-graphs', wsA2, `${snapA2}.desmos.json`),
    snapBFile: join(dir, 'remote-graphs', wsB, `${snapB}.desmos.json`),
    tombA1File,
    tombBFile,
  };
}

function assertDbClean(dir: string) {
  const db = new DatabaseSync(join(dir, 'remote.sqlite'), { readOnly: true });
  try {
    db.exec('PRAGMA foreign_keys = ON');
    const ic = db.prepare('PRAGMA integrity_check').all();
    assert.equal(ic.length, 1);
    assert.equal(ic[0]?.integrity_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
}

function countUserRows(dir: string, ownerId: string) {
  const db = new DatabaseSync(join(dir, 'remote.sqlite'), { readOnly: true });
  try {
    const q = (sql: string) => Number(db.prepare(sql).get(ownerId)!.c);
    const byProject = 'project_id IN (SELECT id FROM projects WHERE owner_id = ?)';
    return {
      users: q('SELECT COUNT(*) AS c FROM users WHERE id = ?'),
      projects: q('SELECT COUNT(*) AS c FROM projects WHERE owner_id = ?'),
      graphs: q('SELECT COUNT(*) AS c FROM graphs WHERE owner_id = ?'),
      revisions: q(`SELECT COUNT(*) AS c FROM revisions WHERE ${byProject}`),
      operations: q(`SELECT COUNT(*) AS c FROM operations WHERE ${byProject}`),
      snapshots: q(`SELECT COUNT(*) AS c FROM snapshots WHERE ${byProject}`),
      tombstones: q(`SELECT COUNT(*) AS c FROM pending_snapshot_deletions WHERE ${byProject}`),
    };
  } finally {
    db.close();
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
  }
});

describe('remoteAccount offline operator removal', () => {
  it('refuses a backup as the operator target even with the original account confirmation', async () => {
    const dir = tempDir();
    const { aliceId } = seedFixture(dir);
    const original = remoteAccount(dir, aliceId);
    const copy = join(tempDir(), 'backup');
    await copyRemoteData(dir, copy);
    assert.throws(() => remoteAccount(copy, aliceId), /backup/);
    assert.throws(() => remoteAccount(copy, aliceId, original.confirmation), /backup/);
    assert.equal(countUserRows(copy, aliceId).graphs, 2);
  });
  it('plans dry run by default with counts, deterministic digest, and no sensitive data', () => {
    const dir = tempDir();
    const seeded = seedFixture(dir);

    const plan1 = remoteAccount(dir, seeded.aliceId);
    const plan2 = remoteAccount(dir, seeded.aliceId);

    assert.deepEqual(JSON.parse(JSON.stringify(plan1)), plan1);
    assert.deepEqual(plan1, plan2);
    assert.equal(plan1.status, 'planned');
    assert.equal(plan1.ownerId, seeded.aliceId);
    assert.deepEqual(plan1.counts, {
      projects: 2,
      graphs: 2,
      revisions: 3,
      operations: 2,
      snapshots: 2,
      pendingSnapshotDeletions: 2,
      snapshotFiles: 3,
    });
    assert.match(
      plan1.confirmation ?? '',
      new RegExp(`^delete-account:${seeded.aliceId}:[0-9a-f]{64}$`),
    );

    const serialized = JSON.stringify(plan1);
    for (const sensitive of [
      'issuer-secret.example',
      'alice-secret-subject',
      'alpha-project',
      'beta-project',
      'Alice Secret Title',
      'Alice Secret v1',
      'Alice Beta Graph',
      'Alice Secret Snapshot',
      'y=x^2+7',
      'secret-op-key',
      'secret-hash-1',
      'pending-op-key',
      'sensitive',
      seeded.graphA1,
      seeded.snapA1,
      seeded.wsA1,
      dir,
    ]) {
      assert.equal(serialized.includes(sensitive), false, `Unexpected leaked value: ${sensitive}`);
    }

    assert.equal(fs.existsSync(seeded.snapA1File), true);
    assert.equal(fs.existsSync(seeded.snapA2File), true);
    assert.equal(fs.existsSync(seeded.tombA1File), true);
    assert.deepEqual(countUserRows(dir, seeded.aliceId), {
      users: 1,
      projects: 2,
      graphs: 2,
      revisions: 3,
      operations: 2,
      snapshots: 2,
      tombstones: 2,
    });
  });

  it('rejects invalid and stale confirmations without altering data', () => {
    const dir = tempDir();
    const copy = join(tempDir(), 'copied');
    const seeded = seedFixture(dir);
    fs.cpSync(dir, copy, { recursive: true });

    const alicePlan = remoteAccount(dir, seeded.aliceId);
    const bobPlan = remoteAccount(dir, seeded.bobId);
    const aliceConfirm = alicePlan.confirmation!;

    const flipped = `${aliceConfirm.slice(0, -1)}${aliceConfirm.endsWith('0') ? '1' : '0'}`;
    for (const bad of [
      '',
      '   ',
      'delete-account:bad',
      bobPlan.confirmation!,
      flipped,
      `${aliceConfirm}\n`,
    ]) {
      assert.throws(() => remoteAccount(dir, seeded.aliceId, bad), /stale or invalid/i);
    }
    // Confirmation from one directory cannot be replayed against a copy.
    assert.throws(() => remoteAccount(copy, seeded.aliceId, aliceConfirm), /stale or invalid/i);

    // Unrelated user mutation does not invalidate Alice's confirmation.
    const sB = new Store(dir, seeded.pB);
    const gB = sB.get(seeded.graphB);
    sB.commit(sB.next(gB, makeFrame(gB.spec.id, 'Bob updated', 'y=3x'), 'edit'), 'mcp', 'edit');
    sB.close();
    assert.equal(remoteAccount(dir, seeded.aliceId).confirmation, aliceConfirm);

    // Mutating Alice's revision frame in place invalidates the digest even at identical length.
    const db = new DatabaseSync(join(dir, 'remote.sqlite'));
    try {
      const row = db
        .prepare('SELECT frame FROM revisions WHERE project_id = ? AND graphId = ? AND revision = 0')
        .get(seeded.wsA1, seeded.graphA1) as { frame: string };
      const mutated = row.frame.replace('y=x^2+7', 'y=x^2+8');
      assert.equal(mutated.length, row.frame.length);
      db.prepare(
        'UPDATE revisions SET frame = ? WHERE project_id = ? AND graphId = ? AND revision = 0',
      ).run(mutated, seeded.wsA1, seeded.graphA1);
    } finally {
      db.close();
    }
    assert.throws(() => remoteAccount(dir, seeded.aliceId, aliceConfirm), /stale or invalid/i);

    // Changing snapshot content on disk invalidates the confirmation digest.
    const afterFrame = remoteAccount(dir, seeded.aliceId).confirmation!;
    const snapText = fs.readFileSync(seeded.snapA1File, 'utf8');
    fs.writeFileSync(seeded.snapA1File, snapText.replace('y=x^2+9', 'y=x^2+5'), 'utf8');
    assert.throws(() => remoteAccount(dir, seeded.aliceId, afterFrame), /stale or invalid/i);

    // Adding a project, graph revision, operation, or snapshot invalidates the confirmation digest.
    const afterSnapFile = remoteAccount(dir, seeded.aliceId).confirmation!;
    const sA3 = new Store(
      dir,
      principal('https://issuer-secret.example', 'alice-secret-subject', 'gamma'),
    );
    sA3.close();
    assert.throws(() => remoteAccount(dir, seeded.aliceId, afterSnapFile), /stale or invalid/i);

    const afterProject = remoteAccount(dir, seeded.aliceId).confirmation!;
    const sA1 = new Store(dir, seeded.pA1);
    const gA1 = sA1.get(seeded.graphA1);
    sA1.commit(sA1.next(gA1, makeFrame(gA1.spec.id, 'Alice v2', 'y=x^2+3'), 'edit'), 'mcp', 'edit');
    sA1.close();
    assert.throws(() => remoteAccount(dir, seeded.aliceId, afterProject), /stale or invalid/i);

    const afterRev = remoteAccount(dir, seeded.aliceId).confirmation!;
    const sA1Op = new Store(dir, seeded.pA1);
    sA1Op.begin({ graphId: seeded.graphA1, actor: 'mcp', key: 'new-retry-key', hash: 'h-new' });
    sA1Op.close();
    assert.throws(() => remoteAccount(dir, seeded.aliceId, afterRev), /stale or invalid/i);

    const afterOp = remoteAccount(dir, seeded.aliceId).confirmation!;
    const sA1Snap = new Store(dir, seeded.pA1);
    sA1Snap.save(sA1Snap.get(seeded.graphA1), 'new-snap');
    sA1Snap.close();
    assert.throws(() => remoteAccount(dir, seeded.aliceId, afterOp), /stale or invalid/i);

    assert.equal(countUserRows(dir, seeded.aliceId).projects, 3);
    assert.equal(fs.existsSync(seeded.snapA1File), true);
  });

  it('deletes only the confirmed account and preserves other users, local data, and exports', async () => {
    const dir = tempDir();
    const localDir = tempDir();
    const exportDir = tempDir();
    const bakDir = join(tempDir(), 'backup');
    const seeded = seedFixture(dir);

    const localStore = new Store(localDir);
    const localGraph = localStore.create(makeFrame(randomUUID(), 'Local Keep', 'y=x'), 'mcp');
    const localSnap = localStore.save(localGraph, 'local-keep-snap');
    localStore.close();

    const exportFile = join(exportDir, 'alice-downloaded-export.desmos.json');
    fs.copyFileSync(seeded.snapA1File, exportFile);
    const exportContent = fs.readFileSync(exportFile, 'utf8');

    const plan = remoteAccount(dir, seeded.aliceId);
    const deleted = remoteAccount(dir, seeded.aliceId, plan.confirmation);

    assert.deepEqual(JSON.parse(JSON.stringify(deleted)), deleted);
    assert.equal(deleted.status, 'deleted');
    assert.equal(deleted.ownerId, seeded.aliceId);
    assert.equal(deleted.deletedFiles, 3);
    assert.equal(deleted.missingFiles, 1);
    assert.equal(deleted.failedFiles, 0);
    assert.equal(deleted.remainingTombstones, 0);
    assert.equal(deleted.remainingDirs, 0);
    assert.equal(deleted.untrackedFiles, 0);
    assert.equal(deleted.cleanupPending, false);

    assert.deepEqual(countUserRows(dir, seeded.aliceId), {
      users: 0,
      projects: 0,
      graphs: 0,
      revisions: 0,
      operations: 0,
      snapshots: 0,
      tombstones: 0,
    });
    assert.equal(fs.existsSync(join(dir, 'remote-graphs', seeded.wsA1)), false);
    assert.equal(fs.existsSync(join(dir, 'remote-graphs', seeded.wsA2)), false);
    assert.equal(fs.existsSync(seeded.snapA1File), false);
    assert.equal(fs.existsSync(seeded.snapA2File), false);
    assert.equal(fs.existsSync(seeded.tombA1File), false);

    // Other user remains intact and usable.
    assert.deepEqual(countUserRows(dir, seeded.bobId), {
      users: 1,
      projects: 1,
      graphs: 1,
      revisions: 1,
      operations: 1,
      snapshots: 1,
      tombstones: 1,
    });
    assert.equal(fs.existsSync(seeded.snapBFile), true);
    assert.equal(fs.existsSync(seeded.tombBFile), true);

    // Re-running after deletion fails cleanly.
    assert.throws(() => remoteAccount(dir, seeded.aliceId), /Account not found/);

    // Local workspace and downloaded export remain untouched.
    const reopenedLocal = new Store(localDir);
    try {
      assert.equal(reopenedLocal.get(localGraph.spec.id).spec.title, 'Local Keep');
      assert.equal(reopenedLocal.load(localSnap).spec.id, localGraph.spec.id);
    } finally {
      reopenedLocal.close();
    }
    assert.equal(fs.readFileSync(exportFile, 'utf8'), exportContent);

    assertDbClean(dir);
    await copyRemoteData(dir, bakDir);
    assert.equal(fs.existsSync(join(bakDir, 'backup-manifest.json')), true);
  });

  it('removes a zero-project user and handles absent remote-graphs directory', () => {
    const dir = tempDir();
    const seeded = seedFixture(dir);
    const emptyUserId = randomUUID();
    const db = new DatabaseSync(join(dir, 'remote.sqlite'));
    try {
      db.prepare('INSERT INTO users(id, issuer, subject, created) VALUES(?, ?, ?, ?)').run(
        emptyUserId,
        'https://issuer-empty.example',
        'empty-user',
        new Date().toISOString(),
      );
    } finally {
      db.close();
    }

    const emptyPlan = remoteAccount(dir, emptyUserId);
    assert.deepEqual(emptyPlan.counts, {
      projects: 0,
      graphs: 0,
      revisions: 0,
      operations: 0,
      snapshots: 0,
      pendingSnapshotDeletions: 0,
      snapshotFiles: 0,
    });
    const emptyDel = remoteAccount(dir, emptyUserId, emptyPlan.confirmation);
    assert.equal(emptyDel.status, 'deleted');
    assert.equal(countUserRows(dir, emptyUserId).users, 0);

    // Remove remote-graphs entirely and verify Alice can still be removed cleanly.
    fs.rmSync(join(dir, 'remote-graphs'), { recursive: true, force: true });
    const planNoDir = remoteAccount(dir, seeded.aliceId);
    assert.equal(planNoDir.counts.snapshotFiles, 0);
    const delNoDir = remoteAccount(dir, seeded.aliceId, planNoDir.confirmation);
    assert.equal(delNoDir.status, 'deleted');
    assert.equal(delNoDir.deletedFiles, 0);
    assert.equal(delNoDir.missingFiles, 4);
    assert.equal(countUserRows(dir, seeded.aliceId).users, 0);
    assert.equal(countUserRows(dir, seeded.bobId).users, 1);
  });

  it('refuses missing, local, locked, invalid-UUID, and corrupt-schema workspaces', () => {
    const missing = join(tempDir(), 'does-not-exist');
    assert.throws(() => remoteAccount(missing, randomUUID()), /Missing/);
    assert.equal(fs.existsSync(missing), false);

    const empty = tempDir();
    assert.throws(() => remoteAccount(empty, randomUUID()), /Missing/);
    assert.equal(fs.existsSync(join(empty, 'remote.sqlite')), false);
    assert.equal(fs.existsSync(join(empty, 'remote-owner.sqlite')), false);

    assert.throws(() => remoteAccount('', randomUUID()), /Invalid storage directory/);
    assert.throws(() => remoteAccount('bad\0path', randomUUID()), /Invalid storage directory/);

    const dir = tempDir();
    const seeded = seedFixture(dir);
    assert.throws(() => remoteAccount(dir, 'not-a-uuid'), /Invalid ownerId/);
    assert.throws(() => remoteAccount(dir, seeded.aliceId.toUpperCase()), /Invalid ownerId/);
    assert.throws(() => remoteAccount(dir, '../escape'), /Invalid ownerId/);
    assert.throws(() => remoteAccount(dir, randomUUID()), /Account not found/);

    // Live storage owner lock blocks both dry run and confirmation.
    const lock = lockStorage(dir);
    try {
      assert.throws(() => remoteAccount(dir, seeded.aliceId), /already in use/);
    } finally {
      lock.close();
    }

    // Local workspace markers are refused without creating remote-owner.sqlite.
    for (const marker of ['graphs.sqlite', 'owner.sqlite', 'graphs.sqlite-wal']) {
      const localMixed = tempDir();
      seedFixture(localMixed);
      fs.writeFileSync(join(localMixed, marker), 'local', 'utf8');
      assert.throws(() => remoteAccount(localMixed, seeded.aliceId), /dedicated remote/);
      assert.equal(fs.existsSync(join(localMixed, 'remote-owner.sqlite')), false);
    }

    // Schema version mismatch and missing table are refused.
    for (const version of [0, 2, 99]) {
      const badVer = tempDir();
      const db = new DatabaseSync(join(badVer, 'remote.sqlite'));
      db.exec(`PRAGMA user_version = ${version}`);
      db.close();
      assert.throws(() => remoteAccount(badVer, randomUUID()), /schema v1/i);
    }

    const missingTable = tempDir();
    seedFixture(missingTable);
    const dbMissing = new DatabaseSync(join(missingTable, 'remote.sqlite'));
    dbMissing.exec('DROP TABLE pending_snapshot_deletions');
    dbMissing.close();
    assert.throws(() => remoteAccount(missingTable, seeded.aliceId), /schema v1/i);

    // Broken ownership is refused.
    const badOwner = tempDir();
    const badSeeded = seedFixture(badOwner);
    const dbOwner = new DatabaseSync(join(badOwner, 'remote.sqlite'));
    dbOwner.exec('PRAGMA foreign_keys = OFF');
    dbOwner.prepare('UPDATE graphs SET owner_id = ? WHERE id = ?').run(randomUUID(), badSeeded.graphA1);
    dbOwner.close();
    assert.throws(() => remoteAccount(badOwner, badSeeded.aliceId), /ownership/i);

    // Missing revision link is refused.
    const badRev = tempDir();
    const badRevSeeded = seedFixture(badRev);
    const dbRev = new DatabaseSync(join(badRev, 'remote.sqlite'));
    dbRev.exec('PRAGMA foreign_keys = OFF');
    dbRev
      .prepare('DELETE FROM revisions WHERE project_id = ? AND graphId = ? AND revision = 1')
      .run(badRevSeeded.wsA1, badRevSeeded.graphA1);
    dbRev.close();
    assert.throws(() => remoteAccount(badRev, badRevSeeded.aliceId), /ownership/i);
  });

  it('refuses symlinks and unsafe path types with zero outside effects', (t) => {
    const outside = tempDir();
    const sentinelFile = join(outside, 'outside-sentinel.json');
    fs.writeFileSync(sentinelFile, '{"keep":"outside"}\n', 'utf8');

    const dir = tempDir();
    const seeded = seedFixture(dir);

    // Workspace directory symlink/junction.
    const dirLink = join(tempDir(), 'ws-link');
    if (tryLink(dir, dirLink, true)) {
      assert.throws(() => remoteAccount(dirLink, seeded.aliceId), /Unsafe/);
    } else {
      t.diagnostic('Directory symlink/junction creation not permitted');
    }

    // remote-graphs replaced with a regular file.
    const graphsAsFile = tempDir();
    const seededFile = seedFixture(graphsAsFile);
    fs.rmSync(join(graphsAsFile, 'remote-graphs'), { recursive: true, force: true });
    fs.writeFileSync(join(graphsAsFile, 'remote-graphs'), 'not a dir', 'utf8');
    assert.throws(() => remoteAccount(graphsAsFile, seededFile.aliceId), /Unsafe/);

    // remote.sqlite-wal replaced with a directory.
    const walAsDir = tempDir();
    const seededWal = seedFixture(walAsDir);
    fs.rmSync(join(walAsDir, 'remote.sqlite-wal'), { force: true });
    fs.mkdirSync(join(walAsDir, 'remote.sqlite-wal'));
    assert.throws(() => remoteAccount(walAsDir, seededWal.aliceId), /Unsafe/);

    // Project snapshot directory symlink/junction pointing outside.
    const projLinkDir = tempDir();
    const seededProj = seedFixture(projLinkDir);
    const projPath = join(projLinkDir, 'remote-graphs', seededProj.wsA1);
    fs.rmSync(projPath, { recursive: true, force: true });
    if (tryLink(outside, projPath, true)) {
      assert.throws(() => remoteAccount(projLinkDir, seededProj.aliceId), /Unsafe/);
      assert.equal(fs.readFileSync(sentinelFile, 'utf8'), '{"keep":"outside"}\n');
    }

    // Snapshot path replaced by a directory (always testable without symlink privileges).
    const snapAsDir = tempDir();
    const seededSnapDir = seedFixture(snapAsDir);
    fs.rmSync(seededSnapDir.snapA1File);
    fs.mkdirSync(seededSnapDir.snapA1File);
    assert.throws(() => remoteAccount(snapAsDir, seededSnapDir.aliceId), /Unsafe/);

    // Snapshot path symlinked to an outside sentinel file (when OS allows file symlinks).
    const snapLinkDir = tempDir();
    const seededSnapLink = seedFixture(snapLinkDir);
    fs.rmSync(seededSnapLink.snapA1File);
    if (tryLink(sentinelFile, seededSnapLink.snapA1File, false)) {
      assert.throws(() => remoteAccount(snapLinkDir, seededSnapLink.aliceId), /Unsafe/);
      assert.equal(fs.readFileSync(sentinelFile, 'utf8'), '{"keep":"outside"}\n');
    }
  });

  it('guards against DB failure before deleting any rows or files', () => {
    const dir = tempDir();
    const seeded = seedFixture(dir);
    const plan = remoteAccount(dir, seeded.aliceId);

    const db = new DatabaseSync(join(dir, 'remote.sqlite'));
    try {
      db.exec(`
        CREATE TRIGGER block_user_delete BEFORE DELETE ON users
        BEGIN
          SELECT RAISE(ABORT, 'simulated delete failure');
        END;
      `);
    } finally {
      db.close();
    }

    assert.throws(
      () => remoteAccount(dir, seeded.aliceId, plan.confirmation),
      /simulated delete failure/,
    );
    assert.deepEqual(countUserRows(dir, seeded.aliceId), {
      users: 1,
      projects: 2,
      graphs: 2,
      revisions: 3,
      operations: 2,
      snapshots: 2,
      tombstones: 2,
    });
    assert.equal(fs.existsSync(seeded.snapA1File), true);
    assert.equal(fs.existsSync(seeded.snapA2File), true);
    assert.equal(fs.existsSync(seeded.tombA1File), true);
    assertDbClean(dir);
  });

  it('guards partial file deletion failure, preserves tombstones for retry, and keeps untracked files', async () => {
    const dir = tempDir();
    const seeded = seedFixture(dir);
    const plan = remoteAccount(dir, seeded.aliceId);

    // Plant an untracked file in Alice's second project dir; it must never be recursively deleted.
    const untrackedPath = join(dir, 'remote-graphs', seeded.wsA2, 'operator-note.tmp');
    fs.writeFileSync(untrackedPath, 'keep me', 'utf8');

    const cjsFs = createRequire(import.meta.url)('node:fs') as typeof fs;
    const origUnlink = cjsFs.unlinkSync;
    let injected = false;
    let partial;
    cjsFs.unlinkSync = (path: fs.PathLike) => {
      if (!injected && String(path) === seeded.tombA1File) {
        injected = true;
        const err = new Error('simulated busy file') as NodeJS.ErrnoException;
        err.code = 'EBUSY';
        throw err;
      }
      return origUnlink(path);
    };
    syncBuiltinESMExports();
    try {
      partial = remoteAccount(dir, seeded.aliceId, plan.confirmation);
    } finally {
      cjsFs.unlinkSync = origUnlink;
      syncBuiltinESMExports();
    }
    assert.equal(injected, true);
    assert.deepEqual(JSON.parse(JSON.stringify(partial)), partial);
    assert.equal(partial.status, 'partial');
    assert.equal(partial.cleanupPending, true);
    assert.equal(partial.deletedFiles, 2);
    assert.equal(partial.missingFiles, 1);
    assert.equal(partial.failedFiles, 1);
    assert.equal(partial.remainingTombstones, 1);
    assert.equal(partial.remainingDirs, 2);
    assert.equal(partial.untrackedFiles, 1);

    // Graphs, revisions, ops, and snapshots are removed, while tombstone/projects/user remain FK-valid.
    assert.deepEqual(countUserRows(dir, seeded.aliceId), {
      users: 1,
      projects: 2,
      graphs: 0,
      revisions: 0,
      operations: 0,
      snapshots: 0,
      tombstones: 1,
    });
    assert.equal(fs.existsSync(seeded.snapA1File), false);
    assert.equal(fs.existsSync(seeded.snapA2File), false);
    assert.equal(fs.existsSync(seeded.tombA1File), true);
    assert.equal(fs.readFileSync(untrackedPath, 'utf8'), 'keep me');
    assert.equal(fs.existsSync(seeded.snapBFile), true);
    assert.equal(countUserRows(dir, seeded.bobId).users, 1);
    assertDbClean(dir);

    // Old confirmation is stale after partial deletion; a fresh plan enables clean retry.
    assert.throws(() => remoteAccount(dir, seeded.aliceId, plan.confirmation), /stale or invalid/i);
    const retryPlan = remoteAccount(dir, seeded.aliceId);
    assert.deepEqual(retryPlan.counts, {
      projects: 2,
      graphs: 0,
      revisions: 0,
      operations: 0,
      snapshots: 0,
      pendingSnapshotDeletions: 1,
      snapshotFiles: 1,
    });

    const retryResult = remoteAccount(dir, seeded.aliceId, retryPlan.confirmation);
    assert.equal(retryResult.status, 'partial');
    assert.equal(retryResult.deletedFiles, 1);
    assert.equal(retryResult.missingFiles, 0);
    assert.equal(retryResult.failedFiles, 0);
    assert.equal(retryResult.remainingTombstones, 0);
    assert.equal(retryResult.remainingDirs, 1);
    assert.equal(retryResult.untrackedFiles, 1);
    assert.equal(retryResult.cleanupPending, true);

    assert.equal(countUserRows(dir, seeded.aliceId).users, 0);
    assert.equal(fs.existsSync(seeded.tombA1File), false);
    assert.equal(fs.existsSync(join(dir, 'remote-graphs', seeded.wsA1)), false);
    assert.equal(fs.readFileSync(untrackedPath, 'utf8'), 'keep me');
    assert.equal(countUserRows(dir, seeded.bobId).users, 1);
    assertDbClean(dir);

    const bakDir = join(tempDir(), 'backup-after-partial');
    await copyRemoteData(dir, bakDir);
    assert.equal(fs.existsSync(join(bakDir, 'backup-manifest.json')), true);
  });
});
