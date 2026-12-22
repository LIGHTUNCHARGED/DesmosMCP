import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { Frame } from '../src/protocol.js';
import { copyRemoteData } from '../src/remote-backup.js';
import { lockStorage } from '../src/remote.js';
import { Store, type StorePrincipal } from '../src/store.js';

const tempDirs: string[] = [];
function tempDir(prefix = 'desmos-backup-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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
function principal(issuer: string, subject: string, project = 'default'): StorePrincipal {
  return { issuer, subject, project, maxGraphs: 10, maxBytes: 1024 * 1024 };
}
function tryLink(target: string, path: string, dir: boolean) {
  const types: ('file' | 'dir' | 'junction')[] = dir
    ? process.platform === 'win32'
      ? ['dir', 'junction']
      : ['dir']
    : ['file'];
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
function seedTwoPrincipals(dir: string) {
  const pA = principal('https://issuer-a.example', 'alice');
  const pB = principal('https://issuer-b.example', 'bob');
  const sA = new Store(dir, pA);
  const sB = new Store(dir, pB);
  const gA0 = sA.create(makeFrame(randomUUID(), 'Alice parabola', 'y=x^2'), 'mcp');
  const gA1 = sA.next(gA0, makeFrame(gA0.spec.id, 'Alice shifted', 'y=x^2+1'), 'batch_mutate');
  sA.commit(gA1, 'mcp', 'batch_mutate');
  const snapA = sA.save(gA1, 'alice-v1');
  const gB0 = sB.create(makeFrame(randomUUID(), 'Bob line', 'y=2x'), 'mcp');
  const snapB = sB.save(gB0, 'bob-v0');
  const ids = {
    pA,
    pB,
    wsA: sA.workspaceId,
    wsB: sB.workspaceId,
    graphA: gA1.spec.id,
    graphB: gB0.spec.id,
    snapA,
    snapB,
  };
  sA.close();
  sB.close();
  return ids;
}
function sha256(path: string) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
});

describe('remote backup and restore', () => {
  it('backs up and restores two principals with verified snapshots and excludes non-managed files', async () => {
    const src = tempDir();
    const bak = join(tempDir(), 'backup');
    const restored = join(tempDir(), 'restored');
    const bak2 = tempDir();
    const seeded = seedTwoPrincipals(src);

    // Plant excluded temp, local stdio and secret files alongside managed data.
    mkdirSync(join(src, 'graphs'), { recursive: true });
    writeFileSync(join(src, 'daemon.json'), '{"token":"secret"}');
    writeFileSync(join(src, '.env'), 'DESMOS_OAUTH_CLIENT_SECRET=secret');
    writeFileSync(join(src, 'secret.key'), 'private');
    writeFileSync(join(src, 'scratch.tmp'), 'temp');
    writeFileSync(join(src, 'graphs', 'local.desmos.json'), '{}');
    writeFileSync(join(src, 'remote-graphs', 'orphan.tmp'), 'ignored');

    await copyRemoteData(src, bak);

    assert.deepEqual(readdirSync(bak).sort(), [
      'backup-manifest.json',
      'remote-graphs',
      'remote.sqlite',
    ]);
    for (const excluded of ['remote-owner.sqlite', 'daemon.json', '.env', 'secret.key', 'scratch.tmp']) {
      assert.equal(existsSync(join(bak, excluded)), false);
    }
    assert.equal(existsSync(join(bak, 'graphs')), false);
    assert.equal(existsSync(join(bak, 'remote-graphs', 'orphan.tmp')), false);
    assert.equal(existsSync(join(bak, 'remote.sqlite-wal')), false);

    const manifest = JSON.parse(readFileSync(join(bak, 'backup-manifest.json'), 'utf8'));
    assert.equal(manifest.version, 1);
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.database.file, 'remote.sqlite');
    assert.equal(manifest.database.sha256, sha256(join(bak, 'remote.sqlite')));
    assert.equal(manifest.snapshots.length, 2);
    for (const entry of manifest.snapshots) {
      assert.equal(entry.sha256, sha256(join(bak, entry.path)));
    }

    const bakDb = new DatabaseSync(join(bak, 'remote.sqlite'), { readOnly: true });
    assert.equal(bakDb.prepare('PRAGMA journal_mode').get()?.journal_mode, 'delete');
    bakDb.close();

    await copyRemoteData(bak, restored);
    assert.deepEqual(readdirSync(restored).sort(), ['remote-graphs', 'remote.sqlite']);

    const rA = new Store(restored, seeded.pA);
    const rB = new Store(restored, seeded.pB);
    try {
      assert.equal(rA.workspaceId, seeded.wsA);
      assert.equal(rB.workspaceId, seeded.wsB);
      assert.equal(rA.list().length, 1);
      assert.equal(rB.list().length, 1);
      assert.equal(rA.get(seeded.graphA).revision, 1);
      assert.equal(rA.get(seeded.graphA).spec.title, 'Alice shifted');
      assert.equal(rB.get(seeded.graphB).spec.title, 'Bob line');
      const snapExprA = rA.load(seeded.snapA).spec.expressions[0];
      const snapExprB = rB.load(seeded.snapB).spec.expressions[0];
      assert.equal(snapExprA?.type === 'expression' ? snapExprA.latex : undefined, 'y=x^2+1');
      assert.equal(snapExprB?.type === 'expression' ? snapExprB.latex : undefined, 'y=2x');
      assert.throws(() => rA.get(seeded.graphB), /Unknown graphId/);
      assert.throws(() => rB.get(seeded.graphA), /Unknown graphId/);
      assert.throws(() => rA.load(seeded.snapB), /Unknown snapshot/);
      assert.throws(() => rB.load(seeded.snapA), /Unknown snapshot/);
      // Restore should leave no stale manifest so future mutations and backups work cleanly.
      rA.save(rA.get(seeded.graphA), 'alice-post-restore');
    } finally {
      rA.close();
      rB.close();
    }

    await copyRemoteData(restored, bak2);
    const manifest2 = JSON.parse(readFileSync(join(bak2, 'backup-manifest.json'), 'utf8'));
    assert.equal(manifest2.snapshots.length, 3);
  });

  it('rejects backup when source is locked by a live running owner', async () => {
    const src = tempDir();
    const dst = join(tempDir(), 'blocked');
    seedTwoPrincipals(src);

    const lock = lockStorage(src);
    try {
      await assert.rejects(() => copyRemoteData(src, dst), /already in use/);
      assert.equal(existsSync(dst), false);
    } finally {
      lock.close();
    }

    await copyRemoteData(src, dst);
    assert.equal(existsSync(join(dst, 'remote.sqlite')), true);
  });

  it('refuses to clobber existing data, overlap paths, or copy local stdio storage', async () => {
    const src = tempDir();
    seedTwoPrincipals(src);

    const nonEmpty = tempDir();
    const sentinel = join(nonEmpty, 'keep.txt');
    writeFileSync(sentinel, 'preserve');
    await assert.rejects(() => copyRemoteData(src, nonEmpty), /new or empty/);
    assert.equal(readFileSync(sentinel, 'utf8'), 'preserve');

    const fileDst = join(tempDir(), 'existing-file');
    writeFileSync(fileDst, 'data');
    await assert.rejects(() => copyRemoteData(src, fileDst), /new or empty/);
    assert.equal(readFileSync(fileDst, 'utf8'), 'data');

    await assert.rejects(() => copyRemoteData(src, src), /separate dedicated/);
    await assert.rejects(() => copyRemoteData(src, join(src, 'nested')), /separate dedicated/);

    const mixed = tempDir();
    seedTwoPrincipals(mixed);
    writeFileSync(join(mixed, 'graphs.sqlite'), 'local');
    await assert.rejects(() => copyRemoteData(mixed, join(tempDir(), 'out')), /dedicated remote/);

    await assert.rejects(() => copyRemoteData(join(tempDir(), 'missing'), join(tempDir(), 'out')));
    await assert.rejects(() => copyRemoteData(tempDir(), join(tempDir(), 'out')), /Missing/);
    await assert.rejects(() => copyRemoteData('', join(tempDir(), 'out')), /Invalid/);
  });

  it('rejects tampered backups, missing snapshots, sidecars, and broken ownership', async () => {
    const src = tempDir();
    const bak = join(tempDir(), 'bak');
    const seeded = seedTwoPrincipals(src);
    await copyRemoteData(src, bak);

    // Tamper with snapshot content.
    const snapBad = join(tempDir(), 'snap-bad');
    await copyRemoteData(src, snapBad);
    const snapFile = join(snapBad, 'remote-graphs', seeded.wsA, `${seeded.snapA}.desmos.json`);
    const original = readFileSync(snapFile, 'utf8');
    writeFileSync(snapFile, original.replace('Alice shifted', 'Tampered name'));
    const failedDst = join(tempDir(), 'failed-restore');
    await assert.rejects(() => copyRemoteData(snapBad, failedDst), /verification failed/);
    assert.equal(existsSync(failedDst), false);

    // Missing snapshot file leaves an existing empty destination clean.
    const snapMissing = join(tempDir(), 'snap-missing');
    await copyRemoteData(src, snapMissing);
    rmSync(join(snapMissing, 'remote-graphs', seeded.wsB, `${seeded.snapB}.desmos.json`));
    const emptyDst = tempDir();
    await assert.rejects(() => copyRemoteData(snapMissing, emptyDst), /Missing/);
    assert.deepEqual(readdirSync(emptyDst), []);

    // Stray WAL sidecar in backup is rejected.
    const withWal = join(tempDir(), 'with-wal');
    await copyRemoteData(src, withWal);
    writeFileSync(join(withWal, 'remote.sqlite-wal'), 'wal');
    await assert.rejects(() => copyRemoteData(withWal, join(tempDir(), 'out')), /sidecar/);

    // Tampered manifest hash is rejected.
    const badManifest = join(tempDir(), 'bad-manifest');
    await copyRemoteData(src, badManifest);
    const mPath = join(badManifest, 'backup-manifest.json');
    const parsed = JSON.parse(readFileSync(mPath, 'utf8'));
    parsed.database.sha256 = '0'.repeat(64);
    writeFileSync(mPath, JSON.stringify(parsed));
    await assert.rejects(() => copyRemoteData(badManifest, join(tempDir(), 'out')), /checksum mismatch/);

    // Broken DB ownership is rejected.
    const badOwner = tempDir();
    const badSeeded = seedTwoPrincipals(badOwner);
    const db = new DatabaseSync(join(badOwner, 'remote.sqlite'));
    db.exec('PRAGMA foreign_keys = OFF');
    db.prepare('UPDATE graphs SET owner_id = ? WHERE id = ?').run(randomUUID(), badSeeded.graphA);
    db.close();
    await assert.rejects(
      () => copyRemoteData(badOwner, join(tempDir(), 'out')),
      /foreign key|ownership/,
    );
  });

  it('rejects symbolic links on managed source and destination paths', async () => {
    const src = tempDir();
    const bak = join(tempDir(), 'bak');
    const seeded = seedTwoPrincipals(src);
    await copyRemoteData(src, bak);

    const srcLink = join(tempDir(), 'src-link');
    if (tryLink(src, srcLink, true)) {
      await assert.rejects(() => copyRemoteData(srcLink, join(tempDir(), 'out')), /Unsafe/);
    }
    const dstLink = join(tempDir(), 'dst-link');
    if (tryLink(tempDir(), dstLink, true)) {
      await assert.rejects(() => copyRemoteData(src, dstLink), /new or empty/);
    }
    const externalSaves = join(src, 'remote-graphs');
    const other = tempDir();
    seedTwoPrincipals(other);
    rmSync(join(other, 'remote-graphs'), { recursive: true, force: true });
    if (tryLink(externalSaves, join(other, 'remote-graphs'), true)) {
      await assert.rejects(() => copyRemoteData(other, join(tempDir(), 'out')), /Unsafe/);
    }

    // File symlink check (may be skipped on restricted Windows hosts).
    const fileLinkSrc = join(tempDir(), 'file-link');
    await copyRemoteData(src, fileLinkSrc);
    const target = join(tempDir(), 'real.json');
    const snapPath = join(fileLinkSrc, 'remote-graphs', seeded.wsA, `${seeded.snapA}.desmos.json`);
    writeFileSync(target, readFileSync(snapPath));
    rmSync(snapPath);
    if (tryLink(target, snapPath, false)) {
      await assert.rejects(() => copyRemoteData(fileLinkSrc, join(tempDir(), 'out')), /Unsafe/);
    }
  });
});
