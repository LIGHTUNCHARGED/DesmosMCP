import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { Frame } from '../src/protocol.js';
import { Store } from '../src/store.js';

const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const tempDirs: string[] = [];

function makeTempDir(prefix = 'desmos-store-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFrame(id: string = randomUUID(), title = 'Test graph'): Frame {
  return {
    spec: {
      schemaVersion: '1.0',
      id,
      title,
      calculatorType: '2d',
      expressions: [{ id: 'a', type: 'expression', latex: 'a=1' }],
      viewport: { left: -10, right: 10, bottom: -10, top: 10 },
      settings: { showGrid: true },
    },
    nativeState: { version: 11, expressions: { list: [] } },
    analysis: {},
  };
}

function trySymlink(target: string, path: string, type: 'file' | 'dir' | 'junction'): boolean {
  try {
    symlinkSync(target, path, type);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES') return false;
    throw err;
  }
}

function tryDirLink(target: string, path: string): boolean {
  return (
    trySymlink(target, path, 'dir') ||
    (process.platform === 'win32' && trySymlink(target, path, 'junction'))
  );
}

function dbVersion(dir: string): number {
  const db = new DatabaseSync(join(dir, 'graphs.sqlite'));
  try {
    return Number(db.prepare('PRAGMA user_version').get()!.user_version);
  } finally {
    db.close();
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
  }
});

describe('Store defensive persistence', () => {
  it('creates a v2 workspace with private modes without changing existing directory modes', () => {
    const parent = makeTempDir();
    const freshDir = join(parent, 'fresh');
    const fresh = new Store(freshDir);
    const graph = fresh.create(makeFrame(), 'mcp');
    const snapshotId = fresh.save(graph, 'Initial');
    fresh.close();

    assert.equal(dbVersion(freshDir), 2);
    if (process.platform !== 'win32') {
      assert.equal(statSync(freshDir).mode & 0o077, 0);
      assert.equal(statSync(join(freshDir, 'graphs')).mode & 0o077, 0);
      assert.equal(statSync(join(freshDir, 'graphs.sqlite')).mode & 0o077, 0);
      assert.equal(statSync(join(freshDir, 'graphs', snapshotId + '.desmos.json')).mode & 0o077, 0);
    }

    const existingDir = join(parent, 'existing');
    mkdirSync(existingDir, { mode: 0o755 });
    const modeBefore = statSync(existingDir).mode & 0o777;
    const existing = new Store(existingDir);
    const existingGraph = existing.create(makeFrame(), 'user');
    const savedId = existing.save(existingGraph, 'Valid');
    existing.close();

    assert.equal(statSync(existingDir).mode & 0o777, modeBefore);
    assert.equal(dbVersion(existingDir), 2);
    if (process.platform !== 'win32') {
      assert.equal(statSync(join(existingDir, 'graphs.sqlite')).mode & 0o077, 0);
      assert.equal(statSync(join(existingDir, 'graphs', savedId + '.desmos.json')).mode & 0o077, 0);
      chmodSync(existingDir, 0o750);
      const reopened = new Store(existingDir);
      assert.equal(reopened.load(savedId).spec.id, existingGraph.spec.id);
      reopened.close();
      assert.equal(statSync(existingDir).mode & 0o777, 0o750);
    } else {
      const reopened = new Store(existingDir);
      assert.equal(reopened.load(savedId).spec.id, existingGraph.spec.id);
      reopened.close();
    }
  });

  it('rejects non-regular and symlinked managed database and graphs paths', (t) => {
    const dbAsDir = makeTempDir();
    mkdirSync(join(dbAsDir, 'graphs.sqlite'));
    assert.throws(() => new Store(dbAsDir), { code: 'PERSISTENCE_ERROR' });

    const graphsAsFile = makeTempDir();
    writeFileSync(join(graphsAsFile, 'graphs'), 'not a directory', 'utf8');
    assert.throws(() => new Store(graphsAsFile), { code: 'PERSISTENCE_ERROR' });
    assert.equal(existsSync(join(graphsAsFile, 'graphs.sqlite')), false);

    const graphsAsLink = makeTempDir();
    const outsideDir = makeTempDir();
    if (tryDirLink(outsideDir, join(graphsAsLink, 'graphs'))) {
      assert.throws(() => new Store(graphsAsLink), { code: 'PERSISTENCE_ERROR' });
      assert.equal(existsSync(join(graphsAsLink, 'graphs.sqlite')), false);
      assert.deepEqual(readdirSync(outsideDir), []);
    } else {
      t.diagnostic('Directory symlink/junction creation not permitted in this environment');
    }

    const graphsAsDanglingLink = makeTempDir();
    const missingGraphsDir = join(outsideDir, 'missing-graphs');
    if (tryDirLink(missingGraphsDir, join(graphsAsDanglingLink, 'graphs'))) {
      assert.throws(() => new Store(graphsAsDanglingLink), { code: 'PERSISTENCE_ERROR' });
      assert.equal(existsSync(join(graphsAsDanglingLink, 'graphs.sqlite')), false);
      assert.equal(existsSync(missingGraphsDir), false);
    } else {
      t.diagnostic('Directory symlink/junction creation not permitted in this environment');
    }

    const dbAsDirLink = makeTempDir();
    const dbLinkTargetDir = makeTempDir();
    if (tryDirLink(dbLinkTargetDir, join(dbAsDirLink, 'graphs.sqlite'))) {
      assert.throws(() => new Store(dbAsDirLink), { code: 'PERSISTENCE_ERROR' });
      assert.deepEqual(readdirSync(dbLinkTargetDir), []);
    }

    const dbAsDanglingDirLink = makeTempDir();
    const missingDbDir = join(outsideDir, 'missing-db-dir');
    if (tryDirLink(missingDbDir, join(dbAsDanglingDirLink, 'graphs.sqlite'))) {
      assert.throws(() => new Store(dbAsDanglingDirLink), { code: 'PERSISTENCE_ERROR' });
      assert.equal(existsSync(missingDbDir), false);
    }

    const dbAsLink = makeTempDir();
    const realDbPath = join(outsideDir, 'real.sqlite');
    const realDb = new DatabaseSync(realDbPath);
    realDb.close();
    if (trySymlink(realDbPath, join(dbAsLink, 'graphs.sqlite'), 'file')) {
      assert.throws(() => new Store(dbAsLink), { code: 'PERSISTENCE_ERROR' });
    } else {
      t.diagnostic('File symlink creation not permitted in this environment');
    }

    const dbAsDangling = makeTempDir();
    const missingDbPath = join(outsideDir, 'missing.sqlite');
    const danglingDbPath = join(dbAsDangling, 'graphs.sqlite');
    if (trySymlink(missingDbPath, danglingDbPath, 'file')) {
      assert.throws(() => new Store(dbAsDangling), { code: 'PERSISTENCE_ERROR' });
      assert.equal(existsSync(missingDbPath), false);
      assert.equal(lstatSync(danglingDbPath).isSymbolicLink(), true);
    }
  });

  it('closes the database handle when opening an unsupported schema version', () => {
    const dir = makeTempDir();
    const db = new DatabaseSync(join(dir, 'graphs.sqlite'));
    db.exec('PRAGMA user_version = 3');
    db.close();
    assert.throws(() => new Store(dir), { code: 'PERSISTENCE_ERROR' });
    // Removal confirms the handle was closed (Windows locks open files).
    rmSync(join(dir, 'graphs.sqlite'));
    assert.equal(existsSync(join(dir, 'graphs.sqlite')), false);
  });

  it('rejects oversized, non-regular, and symlinked snapshot files on load', (t) => {
    const dir = makeTempDir();
    const outsideDir = makeTempDir();
    const store = new Store(dir);
    try {
      const graph = store.create(makeFrame(), 'mcp');
      const id = store.save(graph, 'Baseline');
      const snapshotPath = join(dir, 'graphs', id + '.desmos.json');
      const validCopy = join(outsideDir, id + '.desmos.json');
      writeFileSync(validCopy, readFileSync(snapshotPath));

      assert.equal(store.load(id).spec.id, graph.spec.id);
      assert.throws(() => store.load('not-a-uuid'), { code: 'INVALID_INPUT' });
      assert.throws(() => store.load(randomUUID()), { code: 'INVALID_INPUT' });

      // Oversized snapshot file (sparse file avoids writing 16 MiB to disk).
      truncateSync(snapshotPath, MAX_SNAPSHOT_BYTES + 1);
      assert.throws(() => store.load(id), { code: 'PERSISTENCE_ERROR' });

      // Non-regular snapshot entry (directory).
      rmSync(snapshotPath, { force: true });
      mkdirSync(snapshotPath);
      assert.throws(() => store.load(id), { code: 'PERSISTENCE_ERROR' });
      rmSync(snapshotPath, { recursive: true, force: true });

      // Symlinked snapshot file.
      if (trySymlink(validCopy, snapshotPath, 'file')) {
        assert.throws(() => store.load(id), { code: 'PERSISTENCE_ERROR' });
        rmSync(snapshotPath, { force: true });
      } else {
        t.diagnostic('File symlink creation not permitted in this environment');
      }

      // Missing snapshot file.
      assert.throws(() => store.load(id), { code: 'PERSISTENCE_ERROR' });

      // Graphs directory replaced with a symlink/junction after Store opened.
      renameSync(join(dir, 'graphs'), join(dir, 'graphs.bak'));
      if (tryDirLink(outsideDir, join(dir, 'graphs'))) {
        assert.throws(() => store.load(id), { code: 'PERSISTENCE_ERROR' });
        assert.throws(() => store.save(graph, 'Blocked'), { code: 'PERSISTENCE_ERROR' });
        assert.deepEqual(readdirSync(outsideDir), [id + '.desmos.json']);
        assert.deepEqual(store.deleteGraph(graph.spec.id, graph.revision), { cleanupPending: true });
        assert.equal(existsSync(validCopy), true);
      } else {
        renameSync(join(dir, 'graphs.bak'), join(dir, 'graphs'));
        t.diagnostic('Directory symlink/junction creation not permitted in this environment');
      }
    } finally {
      store.close();
    }
  });

  it('does not orphan snapshot files when database insertion or size checks fail', () => {
    const dir = makeTempDir();
    const store = new Store(dir);
    try {
      const graph = store.create(makeFrame(), 'mcp');
      const savesDir = join(dir, 'graphs');

      // Foreign key failure for unknown graphId.
      assert.throws(() =>
        store.save({ ...graph, spec: { ...graph.spec, id: randomUUID() } }, 'Missing graph'),
      );
      assert.deepEqual(readdirSync(savesDir), []);

      // Oversized snapshot rejected before writing or inserting.
      const huge = { ...graph, nativeState: { blob: 'x'.repeat(MAX_SNAPSHOT_BYTES) } };
      assert.throws(() => store.save(huge, 'Too large'), { code: 'PERSISTENCE_ERROR' });
      assert.deepEqual(readdirSync(savesDir), []);
      assert.deepEqual(store.snapshots(graph.spec.id), []);

      // DB insert failure on an otherwise valid graph via SQLite trigger.
      const aux = new DatabaseSync(join(dir, 'graphs.sqlite'));
      try {
        aux.exec(
          "CREATE TRIGGER fail_snapshot_insert BEFORE INSERT ON snapshots BEGIN SELECT RAISE(ABORT, 'forced insert failure'); END;",
        );
      } finally {
        aux.close();
      }
      assert.throws(() => store.save(graph, 'Trigger failure'), /forced insert failure/);
      assert.deepEqual(readdirSync(savesDir), []);
      assert.deepEqual(store.snapshots(graph.spec.id), []);
    } finally {
      store.close();
    }
  });
});
