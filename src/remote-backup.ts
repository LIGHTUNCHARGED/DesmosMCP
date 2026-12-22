import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { z } from 'zod/v4';
import { lockStorage } from './remote.js';

const { O_CREAT, O_EXCL, O_RDONLY, O_WRONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
const DB = 'remote.sqlite';
const SAVES = 'remote-graphs';
const MANIFEST = 'backup-manifest.json';
const MAX = 16 << 20;
const SIDECARS = [`${DB}-wal`, `${DB}-shm`, `${DB}-journal`];
const TABLES = 'users projects graphs revisions operations snapshots pending_snapshot_deletions';
const Manifest = z.strictObject({
  version: z.literal(1),
  schemaVersion: z.literal(1),
  createdAt: z.iso.datetime(),
  database: z.strictObject({
    file: z.literal(DB),
    bytes: z.int().nonnegative(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  snapshots: z.array(
    z.strictObject({
      path: z.string().min(1).max(256),
      snapshotId: z.uuid(),
      projectId: z.uuid(),
      graphId: z.string().min(1).max(256),
      bytes: z.int().nonnegative().max(MAX),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
    }),
  ),
});
type Row = { snapshotId: string; projectId: string; graphId: string; bytes: number };
const relSnap = (p: string, s: string) => `${SAVES}/${p}/${s}.desmos.json`;
const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
const lstat = (p: string) => fs.lstatSync(p, { bigint: true, throwIfNoEntry: false });
const sig = (r: Row[]) =>
  r
    .map((x) => `${x.projectId}/${x.snapshotId}/${x.graphId}/${x.bytes}`)
    .sort()
    .join();
const inDir = (a: string, b: string) => {
  const r = relative(norm(a), norm(b));
  return !r || (!r.startsWith('..') && !isAbsolute(r));
};
const shut = (...xs: ({ close(): void } | undefined)[]) =>
  xs.forEach((x) => {
    try {
      x?.close();
    } catch {}
  });
const check = (p: string, dir: boolean, req: boolean, label: string) => {
  const st = lstat(p);
  if (!st && req) throw new Error(`Missing ${label}`);
  if (st && (st.isSymbolicLink() || (dir ? !st.isDirectory() : !st.isFile())))
    throw new Error(`Unsafe ${label}`);
  return st;
};
const syncFd = (fd: number) => {
  try {
    fs.fsyncSync(fd);
  } catch (e) {
    if (!['EINVAL', 'ENOTSUP'].includes(String((e as NodeJS.ErrnoException).code))) throw e;
  }
};
function xfer(src: string, max: number, label: string, dst?: string, out?: Buffer[]) {
  const pre = check(src, false, true, label)!;
  const inFd = fs.openSync(src, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  let outFd: number | undefined;
  try {
    const st = fs.fstatSync(inFd, { bigint: true });
    if (
      !st.isFile() ||
      (st.ino && pre.ino && (st.dev !== pre.dev || st.ino !== pre.ino)) ||
      st.size > BigInt(max)
    )
      throw new Error(`Unsafe ${label}`);
    if (dst) outFd = fs.openSync(dst, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0o600);
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(65536);
    let bytes = 0;
    for (let n: number; (n = fs.readSync(inFd, buf, 0, Math.min(65536, max + 1 - bytes), null));) {
      if ((bytes += n) > max) throw new Error(`${label} too large`);
      const s = buf.subarray(0, n);
      hash.update(s);
      if (outFd !== undefined) fs.writeSync(outFd, s);
      out?.push(Buffer.from(s));
    }
    if (outFd !== undefined) syncFd(outFd);
    return { bytes, sha256: hash.digest('hex') };
  } finally {
    if (outFd !== undefined) fs.closeSync(outFd);
    fs.closeSync(inFd);
  }
}
function verifyDb(db: DatabaseSync): Row[] {
  db.exec('PRAGMA foreign_keys = ON');
  const q = (s: string) => db.prepare(s).all();
  const names = new Set(
    q("SELECT name FROM sqlite_master WHERE type='table'").map((r) => String(r.name)),
  );
  const ic = q('PRAGMA integrity_check');
  const uv = db.prepare('PRAGMA user_version').get()?.user_version;
  if (
    Number(uv) !== 1 ||
    TABLES.split(' ').some((t) => !names.has(t)) ||
    ic[0]?.integrity_check !== 'ok' ||
    ic.length !== 1
  )
    throw new Error('Database integrity check failed');
  const own =
    'SELECT 1 FROM graphs g LEFT JOIN projects p ON p.id=g.project_id AND p.owner_id=g.owner_id LEFT JOIN users u ON u.id=g.owner_id WHERE p.id IS NULL OR u.id IS NULL LIMIT 1';
  const rev =
    'SELECT 1 FROM graphs g WHERE NOT EXISTS (SELECT 1 FROM revisions r WHERE r.project_id=g.project_id AND r.graphId=g.id AND r.revision=g.revision) LIMIT 1';
  if (q('PRAGMA foreign_key_check').length || q(own).length || q(rev).length)
    throw new Error('Database ownership check failed');
  for (const r of q('SELECT id FROM users UNION ALL SELECT id FROM projects')) z.uuid().parse(r.id);
  return q('SELECT snapshotId, project_id, graphId, bytes FROM snapshots').map((r) => ({
    snapshotId: z.uuid().parse(r.snapshotId),
    projectId: z.uuid().parse(r.project_id),
    graphId: z.string().min(1).max(256).parse(r.graphId),
    bytes: z.int().nonnegative().max(MAX).parse(Number(r.bytes)),
  }));
}
export async function copyRemoteData(source: string, destination: string): Promise<void> {
  if (!source || !destination || `${source}${destination}`.includes('\0'))
    throw new Error('Invalid path');
  const [src, dst] = [resolve(source), resolve(destination)];
  check(src, true, true, 'source directory');
  const dstStat = lstat(dst);
  if (dstStat && (dstStat.isSymbolicLink() || !dstStat.isDirectory()))
    throw new Error('Destination must be a new or empty directory');
  const tail: string[] = [];
  let cur = dst;
  for (; !lstat(cur) && dirname(cur) !== cur; cur = dirname(cur))
    tail.unshift(relative(dirname(cur), cur));
  const [sr, dr] = [fs.realpathSync(src), join(fs.realpathSync(cur), ...tail)];
  if (inDir(sr, dr) || inDir(dr, sr) || norm(dr) === norm(resolve(homedir())))
    throw new Error('Destination must be a separate dedicated directory');
  if (dstStat && fs.readdirSync(dst).length)
    throw new Error('Destination must be a new or empty directory');
  const srcDbPath = join(src, DB);
  check(srcDbPath, false, true, DB);
  const sidecar = SIDECARS.filter((f) => check(join(src, f), false, false, f)).length > 0;
  check(join(src, SAVES), true, false, SAVES);
  const restoring = Boolean(check(join(src, MANIFEST), false, false, MANIFEST));
  if (restoring && sidecar) throw new Error('Backup must not contain SQLite sidecar files');
  const lock = lockStorage(src);
  let [entered, srcDb, dstDb]: [boolean, DatabaseSync?, DatabaseSync?] = [false];
  try {
    let manifest: z.infer<typeof Manifest> | undefined;
    if (restoring) {
      const raw: Buffer[] = [];
      xfer(join(src, MANIFEST), MAX, MANIFEST, undefined, raw);
      manifest = Manifest.parse(JSON.parse(Buffer.concat(raw).toString('utf8')));
      const seen = new Set<string>();
      for (const e of manifest.snapshots) {
        if (e.path !== relSnap(e.projectId, e.snapshotId) || seen.has(e.snapshotId))
          throw new Error('Invalid manifest entry');
        seen.add(e.snapshotId);
      }
      const h = xfer(srcDbPath, Number.MAX_SAFE_INTEGER, DB);
      if (h.bytes !== manifest.database.bytes || h.sha256 !== manifest.database.sha256)
        throw new Error('Backup checksum mismatch');
    }
    srcDb = new DatabaseSync(srcDbPath, { readOnly: restoring });
    const rows = verifyDb(srcDb);
    if (manifest && sig(rows) !== sig(manifest.snapshots)) throw new Error('Backup manifest mismatch');
    entered = true;
    if (!dstStat) fs.mkdirSync(dst, { recursive: true, mode: 0o700 });
    check(dst, true, true, 'destination directory');
    const dstDbPath = join(dst, DB);
    await backup(srcDb, dstDbPath);
    fs.chmodSync(dstDbPath, 0o600);
    check(dstDbPath, false, true, `destination ${DB}`);
    const byId = new Map(manifest?.snapshots.map((e) => [e.snapshotId, e]));
    const snaps: z.infer<typeof Manifest>['snapshots'] = [];
    if (rows.length) check(join(src, SAVES), true, true, SAVES);
    for (const r of rows) {
      const [sDir, dDir] = [join(src, SAVES, r.projectId), join(dst, SAVES, r.projectId)];
      check(sDir, true, true, `snapshot directory ${r.projectId}`);
      fs.mkdirSync(dDir, { recursive: true, mode: 0o700 });
      const file = `${r.snapshotId}.desmos.json`;
      const res = xfer(join(sDir, file), MAX, r.snapshotId, join(dDir, file));
      const exp = byId.get(r.snapshotId);
      if (res.bytes !== r.bytes || (exp && (res.bytes !== exp.bytes || res.sha256 !== exp.sha256)))
        throw new Error(`Snapshot verification failed: ${r.snapshotId}`);
      snaps.push({ ...r, path: relSnap(r.projectId, r.snapshotId), sha256: res.sha256 });
    }
    dstDb = new DatabaseSync(dstDbPath);
    if (!restoring) dstDb.exec('PRAGMA journal_mode = DELETE');
    if (sig(verifyDb(dstDb)) !== sig(rows)) throw new Error('Destination check failed');
    dstDb.close();
    dstDb = undefined;
    if (!restoring) {
      const database = { file: DB, ...xfer(dstDbPath, Number.MAX_SAFE_INTEGER, DB) };
      snaps.sort((a, b) => a.path.localeCompare(b.path));
      const fd = fs.openSync(join(dst, MANIFEST), O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0o600);
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({
            version: 1,
            schemaVersion: 1,
            createdAt: new Date().toISOString(),
            database,
            snapshots: snaps,
          }) + '\n',
        );
        syncFd(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch (err) {
    shut(dstDb);
    if (entered)
      (dstStat ? [DB, ...SIDECARS, SAVES, MANIFEST].map((f) => join(dst, f)) : [dst]).forEach((p) => {
        try {
          fs.rmSync(p, { recursive: true, force: true });
        } catch {}
      });
    throw err;
  } finally {
    shut(dstDb, srcDb, lock);
  }
}
