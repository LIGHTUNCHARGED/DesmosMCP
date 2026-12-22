import { createHash, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod/v4';
import { lockStorage } from './remote.js';

const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
const DB = 'remote.sqlite';
const LOCK = 'remote-owner.sqlite';
const SAVES = 'remote-graphs';
const DB_SIDECARS = [`${DB}-wal`, `${DB}-shm`, `${DB}-journal`];
const LOCK_SIDECARS = [`${LOCK}-wal`, `${LOCK}-shm`, `${LOCK}-journal`];
const LOCAL_MARKERS = [
  'graphs.sqlite',
  'graphs.sqlite-wal',
  'graphs.sqlite-shm',
  'graphs.sqlite-journal',
  'owner.sqlite',
  'owner.sqlite-wal',
  'owner.sqlite-shm',
  'owner.sqlite-journal',
];
const TABLES = [
  'users',
  'projects',
  'graphs',
  'revisions',
  'operations',
  'snapshots',
  'pending_snapshot_deletions',
];
const CONFIRM_PREFIX = 'delete-account:';
const UUID_SCHEMA = z.uuid().refine((value) => value === value.toLowerCase());

export interface AccountCounts {
  projects: number;
  graphs: number;
  revisions: number;
  operations: number;
  snapshots: number;
  pendingSnapshotDeletions: number;
  snapshotFiles: number;
}

export interface RemoteAccountResult {
  status: 'planned' | 'deleted' | 'partial';
  ownerId: string;
  counts: AccountCounts;
  confirmation?: string;
  deletedFiles?: number;
  missingFiles?: number;
  failedFiles?: number;
  remainingTombstones?: number;
  remainingDirs?: number;
  untrackedFiles?: number;
  cleanupPending?: boolean;
  note: string;
}

type FileTarget = {
  projectId: string;
  snapshotId: string;
  file: string;
  relPath: string;
};

const norm = (path: string) => (process.platform === 'win32' ? path.toLowerCase() : path);
const errno = (err: unknown) => (err as NodeJS.ErrnoException).code;
const safely = (fn: () => void) => {
  try {
    fn();
  } catch {
    /* Preserve primary outcome or error. */
  }
};
const strictlyInDir = (parent: string, child: string) => {
  const rel = relative(norm(parent), norm(child));
  return rel.length > 0 && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
};
const lstat = (path: string, label: string) => {
  try {
    return fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
  } catch (err) {
    if (errno(err) === 'ELOOP') throw new Error(`Unsafe ${label}`);
    throw err;
  }
};
const checkPath = (path: string, dir: boolean, required: boolean, label: string) => {
  const st = lstat(path, label);
  if (!st) {
    if (required) throw new Error(`Missing ${label}`);
    return undefined;
  }
  if (st.isSymbolicLink() || (dir ? !st.isDirectory() : !st.isFile()))
    throw new Error(`Unsafe ${label}`);
  return st;
};
const sha256Text = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
function hashFile(path: string, label: string): { size: string; sha256: string } | undefined {
  const pre = checkPath(path, false, false, label);
  if (!pre) return undefined;
  let fd: number;
  try {
    fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    if (errno(err) === 'ENOENT') return undefined;
    if (errno(err) === 'ELOOP') throw new Error(`Unsafe ${label}`);
    throw new Error(`Cannot read ${label}`);
  }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile() || (st.ino && pre.ino && (st.dev !== pre.dev || st.ino !== pre.ino)))
      throw new Error(`Unsafe ${label}`);
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(65536);
    let total = 0n;
    for (let n: number; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) {
      total += BigInt(n);
      hash.update(buf.subarray(0, n));
    }
    return { size: total.toString(), sha256: hash.digest('hex') };
  } finally {
    fs.closeSync(fd);
  }
}
function safeEqual(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}
function validateDirectory(directory: string): string {
  if (typeof directory !== 'string' || !directory || directory.includes('\0'))
    throw new Error('Invalid storage directory');
  const dir = resolve(directory);
  checkPath(dir, true, true, 'remote storage directory');
  const realDir = fs.realpathSync(dir);
  if (norm(realDir) === norm(resolve(homedir()))) throw new Error('Use dedicated remote storage');
  if (lstat(join(dir, 'backup-manifest.json'), 'backup manifest'))
    throw new Error('Refusing to change a remote backup. Use the active data directory offline.');
  if (LOCAL_MARKERS.some((name) => lstat(join(dir, name), name) !== undefined))
    throw new Error('Use dedicated remote storage');
  checkPath(join(dir, DB), false, true, DB);
  for (const name of DB_SIDECARS) checkPath(join(dir, name), false, false, name);
  checkPath(join(dir, LOCK), false, false, LOCK);
  for (const name of LOCK_SIDECARS) checkPath(join(dir, name), false, false, name);
  const savesPath = join(dir, SAVES);
  if (checkPath(savesPath, true, false, SAVES) && !strictlyInDir(realDir, fs.realpathSync(savesPath)))
    throw new Error(`Unsafe ${SAVES}`);
  return realDir;
}
function verifySchema(db: DatabaseSync) {
  const uv = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  const names = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row.name)),
  );
  if (uv !== 1 || TABLES.some((name) => !names.has(name)))
    throw new Error('Unsupported or invalid remote schema v1 database');
  const ic = db.prepare('PRAGMA integrity_check').all();
  if (ic.length !== 1 || ic[0]?.integrity_check !== 'ok')
    throw new Error('Database integrity check failed');
  const own =
    'SELECT 1 FROM graphs g LEFT JOIN projects p ON p.id=g.project_id AND p.owner_id=g.owner_id LEFT JOIN users u ON u.id=g.owner_id WHERE p.id IS NULL OR u.id IS NULL LIMIT 1';
  const rev =
    'SELECT 1 FROM graphs g WHERE NOT EXISTS (SELECT 1 FROM revisions r WHERE r.project_id=g.project_id AND r.graphId=g.id AND r.revision=g.revision) LIMIT 1';
  if (
    db.prepare('PRAGMA foreign_key_check').all().length ||
    db.prepare(own).all().length ||
    db.prepare(rev).all().length
  )
    throw new Error('Database ownership check failed');
  for (const row of db.prepare('SELECT id FROM users UNION ALL SELECT id FROM projects').all())
    if (!UUID_SCHEMA.safeParse(row.id).success) throw new Error('Invalid stored account identifier');
}
function parseUuid(value: unknown, label: string): string {
  const parsed = UUID_SCHEMA.safeParse(value);
  if (!parsed.success) throw new Error(`Invalid ${label}`);
  return parsed.data;
}
function deleteGraphData(db: DatabaseSync, ownerId: string) {
  const byOwnerProject = 'project_id IN (SELECT id FROM projects WHERE owner_id = ?)';
  db.prepare(`DELETE FROM snapshots WHERE ${byOwnerProject}`).run(ownerId);
  db.prepare(`DELETE FROM operations WHERE ${byOwnerProject}`).run(ownerId);
  db.prepare(`DELETE FROM revisions WHERE ${byOwnerProject}`).run(ownerId);
  db.prepare('DELETE FROM graphs WHERE owner_id = ?').run(ownerId);
}
function deleteIdentity(db: DatabaseSync, ownerId: string) {
  db.prepare('DELETE FROM projects WHERE owner_id = ?').run(ownerId);
  db.prepare('DELETE FROM users WHERE id = ?').run(ownerId);
}
function collectPlan(db: DatabaseSync, dir: string, realDir: string, ownerId: string) {
  const userRow = db.prepare('SELECT id, issuer, subject, created FROM users WHERE id = ?').get(ownerId);
  if (!userRow) throw new Error('Account not found');

  const digest = createHash('sha256');
  const feed = (tag: string, values: (string | number | boolean | null)[]) =>
    digest.update(JSON.stringify([tag, ...values]) + '\n');

  feed('v', [
    1,
    norm(realDir),
    ownerId,
    String(userRow.issuer),
    String(userRow.subject),
    String(userRow.created),
  ]);

  const counts: AccountCounts = {
    projects: 0,
    graphs: 0,
    revisions: 0,
    operations: 0,
    snapshots: 0,
    pendingSnapshotDeletions: 0,
    snapshotFiles: 0,
  };
  const projectIds: string[] = [];
  for (const row of db
    .prepare('SELECT id, name, created FROM projects WHERE owner_id = ? ORDER BY id')
    .iterate(ownerId)) {
    const projectId = parseUuid(row.id, 'project ID');
    projectIds.push(projectId);
    counts.projects++;
    feed('p', [projectId, String(row.name), String(row.created)]);
  }
  for (const row of db
    .prepare(
      'SELECT project_id, id, title, revision, created, updated, undo, redo, paused FROM graphs WHERE owner_id = ? ORDER BY project_id, id',
    )
    .iterate(ownerId)) {
    counts.graphs++;
    feed('g', [
      parseUuid(row.project_id, 'project ID'),
      String(row.id),
      String(row.title),
      Number(row.revision),
      String(row.created),
      String(row.updated),
      String(row.undo),
      String(row.redo),
      Number(row.paused),
    ]);
  }
  for (const row of db
    .prepare(
      'SELECT r.project_id, r.graphId, r.revision, r.at, r.actor, r.action, r.frame, r.bytes FROM revisions r JOIN projects p ON p.id = r.project_id WHERE p.owner_id = ? ORDER BY r.project_id, r.graphId, r.revision',
    )
    .iterate(ownerId)) {
    counts.revisions++;
    feed('r', [
      String(row.project_id),
      String(row.graphId),
      Number(row.revision),
      String(row.at),
      String(row.actor),
      String(row.action),
      Number(row.bytes),
      sha256Text(String(row.frame)),
    ]);
  }
  for (const row of db
    .prepare(
      'SELECT o.project_id, o.graphId, o.actor, o.key, o.hash, o.result, o.bytes FROM operations o JOIN projects p ON p.id = o.project_id WHERE p.owner_id = ? ORDER BY o.project_id, o.graphId, o.actor, o.key',
    )
    .iterate(ownerId)) {
    counts.operations++;
    feed('o', [
      String(row.project_id),
      String(row.graphId),
      String(row.actor),
      String(row.key),
      String(row.hash),
      Number(row.bytes),
      row.result === null ? null : sha256Text(String(row.result)),
    ]);
  }

  const targetMap = new Map<string, FileTarget>();
  const addTarget = (projectIdRaw: unknown, snapshotIdRaw: unknown) => {
    const projectId = parseUuid(projectIdRaw, 'project ID');
    const snapshotId = parseUuid(snapshotIdRaw, 'snapshot ID');
    const file = `${snapshotId}.desmos.json`;
    const relPath = `${SAVES}/${projectId}/${file}`;
    if (!targetMap.has(relPath)) targetMap.set(relPath, { projectId, snapshotId, file, relPath });
  };

  for (const row of db
    .prepare(
      'SELECT s.project_id, s.snapshotId, s.graphId, s.label, s.at, s.revision, s.bytes FROM snapshots s JOIN projects p ON p.id = s.project_id WHERE p.owner_id = ? ORDER BY s.project_id, s.snapshotId',
    )
    .iterate(ownerId)) {
    counts.snapshots++;
    addTarget(row.project_id, row.snapshotId);
    feed('s', [
      String(row.project_id),
      String(row.snapshotId),
      String(row.graphId),
      String(row.label),
      String(row.at),
      Number(row.revision),
      Number(row.bytes),
    ]);
  }
  for (const row of db
    .prepare(
      'SELECT d.project_id, d.snapshotId, d.graphId FROM pending_snapshot_deletions d JOIN projects p ON p.id = d.project_id WHERE p.owner_id = ? ORDER BY d.project_id, d.snapshotId',
    )
    .iterate(ownerId)) {
    counts.pendingSnapshotDeletions++;
    addTarget(row.project_id, row.snapshotId);
    feed('d', [String(row.project_id), String(row.snapshotId), String(row.graphId)]);
  }

  const savesPath = join(dir, SAVES);
  const savesExists = Boolean(checkPath(savesPath, true, false, SAVES));
  const realSaves = savesExists ? fs.realpathSync(savesPath) : '';
  if (savesExists && !strictlyInDir(realDir, realSaves)) throw new Error(`Unsafe ${SAVES}`);

  const checkedProjectDirs = new Set<string>();
  if (savesExists) {
    for (const projectId of projectIds) {
      const pDir = join(savesPath, projectId);
      if (checkPath(pDir, true, false, 'project snapshot directory')) {
        if (!strictlyInDir(realSaves, fs.realpathSync(pDir)))
          throw new Error('Unsafe project snapshot directory');
        checkedProjectDirs.add(projectId);
      }
    }
  }

  const files = [...targetMap.values()].sort((a, b) =>
    a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0,
  );
  for (const target of files) {
    const info =
      savesExists && checkedProjectDirs.has(target.projectId)
        ? hashFile(join(savesPath, target.projectId, target.file), 'snapshot file')
        : undefined;
    if (info) counts.snapshotFiles++;
    feed('f', [
      target.projectId,
      target.snapshotId,
      Boolean(info),
      info?.size ?? null,
      info?.sha256 ?? null,
    ]);
  }

  return {
    counts,
    projectIds,
    files,
    confirmation: `${CONFIRM_PREFIX}${ownerId}:${digest.digest('hex')}`,
  };
}

export function remoteAccount(
  directory: string,
  ownerId: string,
  confirmation?: string,
): RemoteAccountResult {
  const validOwner = parseUuid(ownerId, 'ownerId');
  if (confirmation !== undefined && (typeof confirmation !== 'string' || !confirmation))
    throw new Error('Confirmation is stale or invalid');
  const dryRun = confirmation === undefined;
  validateDirectory(directory);
  const dir = resolve(directory);

  const lock = lockStorage(dir);
  let db: DatabaseSync | undefined;
  let inTx = false;
  try {
    const realDir = validateDirectory(dir);
    db = new DatabaseSync(join(dir, DB), { readOnly: dryRun });
    db.exec('PRAGMA busy_timeout = 250');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(dryRun ? 'BEGIN' : 'BEGIN IMMEDIATE');
    inTx = true;
    verifySchema(db);
    const plan = collectPlan(db, dir, realDir, validOwner);

    if (dryRun) {
      db.exec('ROLLBACK');
      inTx = false;
      return {
        status: 'planned',
        ownerId: validOwner,
        counts: plan.counts,
        confirmation: plan.confirmation,
        note: 'Dry run only. No database rows or files were deleted. Local workspaces, downloaded exports, and independent backups are unaffected. Revoke grants and sessions separately before confirming removal.',
      };
    }

    if (!safeEqual(confirmation, plan.confirmation)) throw new Error('Confirmation is stale or invalid');

    // Verify full deletion (including unexpected FKs or triggers) before mutating files or rows.
    db.exec('SAVEPOINT preflight_owner_delete');
    db.prepare(
      'DELETE FROM pending_snapshot_deletions WHERE project_id IN (SELECT id FROM projects WHERE owner_id = ?)',
    ).run(validOwner);
    deleteGraphData(db, validOwner);
    deleteIdentity(db, validOwner);
    db.exec('ROLLBACK TO preflight_owner_delete');
    db.exec('RELEASE preflight_owner_delete');

    // Phase 1: keep snapshot tombstones until each managed file is safely removed.
    db.prepare(
      `INSERT OR IGNORE INTO pending_snapshot_deletions(snapshotId, project_id, graphId)
       SELECT s.snapshotId, s.project_id, s.graphId
       FROM snapshots s
       JOIN projects p ON p.id = s.project_id
       WHERE p.owner_id = ?`,
    ).run(validOwner);
    deleteGraphData(db, validOwner);
    db.exec('COMMIT');
    inTx = false;

    // Phase 2: remove managed snapshot and tombstone files without following links.
    const savesPath = join(dir, SAVES);
    let savesExists = false;
    let savesSafe = false;
    let realSaves = '';
    try {
      const savesStat = checkPath(savesPath, true, false, SAVES);
      if (savesStat) {
        savesExists = true;
        realSaves = fs.realpathSync(savesPath);
        savesSafe = strictlyInDir(realDir, realSaves);
      }
    } catch {
      savesExists = true;
      savesSafe = false;
    }
    const dropTombstone = db.prepare(
      'DELETE FROM pending_snapshot_deletions WHERE project_id = ? AND snapshotId = ?',
    );
    let deletedFiles = 0;
    let missingFiles = 0;
    let failedFiles = 0;
    const failedProjects = new Set<string>();

    for (const target of plan.files) {
      if (!savesExists) {
        missingFiles++;
        dropTombstone.run(target.projectId, target.snapshotId);
        continue;
      }
      if (!savesSafe) {
        failedFiles++;
        failedProjects.add(target.projectId);
        continue;
      }
      const pDir = join(savesPath, target.projectId);
      let pExists = false;
      let pSafe = false;
      try {
        const pStat = checkPath(pDir, true, false, 'project snapshot directory');
        pExists = Boolean(pStat);
        pSafe = pExists && strictlyInDir(realSaves, fs.realpathSync(pDir));
      } catch {
        failedFiles++;
        failedProjects.add(target.projectId);
        continue;
      }
      if (!pExists) {
        missingFiles++;
        dropTombstone.run(target.projectId, target.snapshotId);
        continue;
      }
      if (!pSafe) {
        failedFiles++;
        failedProjects.add(target.projectId);
        continue;
      }
      const filePath = join(pDir, target.file);
      try {
        const fStat = checkPath(filePath, false, false, 'snapshot file');
        if (!fStat) {
          missingFiles++;
          dropTombstone.run(target.projectId, target.snapshotId);
          continue;
        }
        fs.unlinkSync(filePath);
        deletedFiles++;
        dropTombstone.run(target.projectId, target.snapshotId);
      } catch (err) {
        if (errno(err) === 'ENOENT') {
          missingFiles++;
          dropTombstone.run(target.projectId, target.snapshotId);
        } else {
          failedFiles++;
          failedProjects.add(target.projectId);
        }
      }
    }

    // Phase 3: remove empty project directories only (never recursively).
    let remainingDirs = 0;
    let untrackedFiles = 0;
    if (savesExists) {
      for (const projectId of plan.projectIds) {
        if (failedProjects.has(projectId) || !savesSafe) {
          remainingDirs++;
          continue;
        }
        const pDir = join(savesPath, projectId);
        try {
          const pStat = checkPath(pDir, true, false, 'project snapshot directory');
          if (!pStat) continue;
          if (!strictlyInDir(realSaves, fs.realpathSync(pDir))) {
            remainingDirs++;
            continue;
          }
          try {
            fs.rmdirSync(pDir);
          } catch (err) {
            const code = errno(err);
            if (code === 'ENOENT') continue;
            remainingDirs++;
            if (code === 'ENOTEMPTY' || code === 'EEXIST')
              safely(() => {
                untrackedFiles += fs.readdirSync(pDir).length;
              });
          }
        } catch {
          remainingDirs++;
        }
      }
    }

    const remainingTombstones = Number(
      db
        .prepare(
          'SELECT COUNT(*) AS c FROM pending_snapshot_deletions d JOIN projects p ON p.id = d.project_id WHERE p.owner_id = ?',
        )
        .get(validOwner)!.c,
    );
    if (remainingTombstones > 0) {
      return {
        status: 'partial',
        ownerId: validOwner,
        counts: plan.counts,
        deletedFiles,
        missingFiles,
        failedFiles,
        remainingTombstones,
        remainingDirs,
        untrackedFiles,
        cleanupPending: true,
        note: 'Account graphs and records were removed, but some snapshot files could not be deleted. Tombstones, projects, and user were kept for retry. Re-run remoteAccount after fixing file permissions or locks. Local workspaces, downloaded exports, and independent backups are unaffected.',
      };
    }

    db.exec('BEGIN IMMEDIATE');
    inTx = true;
    deleteIdentity(db, validOwner);
    db.exec('COMMIT');
    inTx = false;

    const partial = remainingDirs > 0;
    return {
      status: partial ? 'partial' : 'deleted',
      ownerId: validOwner,
      counts: plan.counts,
      deletedFiles,
      missingFiles,
      failedFiles,
      remainingTombstones: 0,
      remainingDirs,
      untrackedFiles,
      cleanupPending: partial,
      note: partial
        ? 'Account database records and managed snapshot files were deleted, but non-empty project directories remain for operator review. Local workspaces, downloaded exports, and independent backups are unaffected.'
        : 'Account database records and managed snapshot files were deleted. Local workspaces, downloaded exports, and independent backups are unaffected. Revoke grants and sessions separately.',
    };
  } catch (err) {
    if (db && inTx) safely(() => db!.exec('ROLLBACK'));
    throw err;
  } finally {
    safely(() => db?.close());
    safely(() => lock.close());
  }
}
