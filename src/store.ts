import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { GraphSpec } from './domain.js';
import { API_VERSION, Fault, Frame } from './protocol.js';

export interface Graph extends Frame {
  revision: number;
  createdAt: string;
  undo: number[];
  redo: number[];
  paused: boolean;
}
export interface StorePrincipal {
  issuer: string;
  subject: string;
  project: string;
  maxGraphs: number;
  maxBytes: number;
}
export type Result = Record<string, unknown>;
type Op = { graphId: string; actor: string; key: string; hash: string };
const MAX_HISTORY = 100;
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const SQLITE_BUSY_TIMEOUT_MS = 250;
const SQLITE_RETRY_DELAY_MS = 10;
const SQLITE_MAX_RETRIES = 4;
const SQLITE_RETRY_BUDGET_MS = 1000;
export const TERMINAL_RECEIPT_RESERVE_BYTES = 320;
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const UNCERTAIN_RESULT = JSON.stringify({
  status: 'error',
  code: 'EXECUTION_UNCERTAIN',
  message: 'Daemon stopped during execution. Inspect the graph and recovery snapshots before retrying.',
});
const UNCERTAIN_RESULT_BYTES = Buffer.byteLength(UNCERTAIN_RESULT, 'utf8');
const WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const timestamp = () => new Date().toISOString();
const byteLength = (value: string) => Buffer.byteLength(value, 'utf8');
const opBytes = (op: Op, resultJson?: string) =>
  byteLength(op.actor) +
  byteLength(op.key) +
  byteLength(op.hash) +
  (resultJson === undefined ? 0 : byteLength(resultJson));
function isTerminalReceipt(result: Result): boolean {
  return result.status === 'error' || result.status === 'rolled_back';
}
function truncateToJsonBytes(
  base: Record<string, unknown>,
  message: string,
  maxBytes: number,
): { value: Result; json: string; bytes: number } | null {
  const emptyCandidate: Result = { ...base, message: '' };
  const emptyJson = JSON.stringify(emptyCandidate);
  const emptyBytes = byteLength(emptyJson);
  if (emptyBytes > maxBytes) return null;
  const fullCandidate: Result = { ...base, message };
  const fullJson = JSON.stringify(fullCandidate);
  const fullBytes = byteLength(fullJson);
  if (fullBytes <= maxBytes) return { value: fullCandidate, json: fullJson, bytes: fullBytes };
  let lo = 0;
  let hi = message.length;
  let best = '';
  let bestJson = emptyJson;
  let bestBytes = emptyBytes;
  while (lo <= hi) {
    let mid = (lo + hi) >> 1;
    if (mid > 0 && mid < message.length) {
      const code = message.charCodeAt(mid - 1);
      if (code >= 0xd800 && code <= 0xdbff) mid--;
    }
    const prefix = message.slice(0, mid);
    const candidate = JSON.stringify({ ...base, message: prefix });
    const size = byteLength(candidate);
    if (size <= maxBytes) {
      best = prefix;
      bestJson = candidate;
      bestBytes = size;
      if (mid === hi) break;
      lo = Math.max(mid + 1, lo + 1);
    } else {
      if (mid === 0) break;
      hi = mid - 1;
    }
  }
  return { value: { ...base, message: best }, json: bestJson, bytes: bestBytes };
}
function compactTerminalReceipt(
  result: Result,
  maxBytes = TERMINAL_RECEIPT_RESERVE_BYTES,
): { value: Result; json: string; bytes: number } {
  const status = result.status === 'rolled_back' ? 'rolled_back' : 'error';
  const code =
    typeof result.code === 'string' && result.code.length > 0
      ? result.code.slice(0, 60)
      : 'PERSISTENCE_ERROR';
  const rawMessage =
    typeof result.message === 'string'
      ? result.message
      : status === 'rolled_back'
        ? 'New expression errors. Restored the prior graph.'
        : 'Operation failed.';
  const message =
    status === 'rolled_back'
      ? `${rawMessage.slice(0, 120)} (Diagnostics omitted.)`
      : rawMessage.slice(0, 160);
  const fullMeta: Record<string, unknown> = {};
  if (typeof result.graphId === 'string') fullMeta.graphId = result.graphId;
  if (
    typeof result.revision === 'number' &&
    Number.isSafeInteger(result.revision) &&
    result.revision >= 0
  )
    fullMeta.revision = result.revision;
  fullMeta.status = status;
  fullMeta.code = code;

  const withMeta = truncateToJsonBytes(fullMeta, message, maxBytes);
  if (withMeta) return withMeta;
  const withoutMeta = truncateToJsonBytes({ status, code }, message, maxBytes);
  if (withoutMeta) return withoutMeta;
  const fallback: Result = { status, code: 'PERSISTENCE_ERROR', message: 'Operation failed.' };
  const fallbackJson = JSON.stringify(fallback);
  return { value: fallback, json: fallbackJson, bytes: byteLength(fallbackJson) };
}
const errno = (err: unknown) => (err as NodeJS.ErrnoException).code;
const safely = (fn: () => void) => {
  try {
    fn();
  } catch {
    /* Preserve primary error. */
  }
};
const principalField = (name: string, max: number) =>
  z
    .string()
    .min(1, `${name} must not be empty`)
    .max(max, `${name} is too long`)
    .refine((v) => v.trim().length > 0, `${name} must not be whitespace-only`)
    .refine((v) => !CONTROL_CHAR_RE.test(v), `${name} must not contain control characters`);
const PrincipalSchema = z.object({
  issuer: principalField('issuer', 2048),
  subject: principalField('subject', 1024),
  project: principalField('project', 256),
  maxGraphs: z.int().nonnegative().max(1_000_000),
  maxBytes: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
function parsePrincipal(raw: unknown): StorePrincipal {
  const parsed = PrincipalSchema.safeParse(raw);
  if (!parsed.success)
    throw new Fault('INVALID_INPUT', parsed.error.issues[0]?.message ?? 'Invalid store principal');
  return parsed.data;
}
function isSqliteBusy(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { errcode?: unknown; message?: unknown };
  return (
    e.errcode === 5 ||
    e.errcode === 6 ||
    (typeof e.message === 'string' && /database is (?:locked|busy)/i.test(e.message))
  );
}
function retryOnBusy<T>(fn: () => T): T {
  const deadline = performance.now() + SQLITE_RETRY_BUDGET_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (err) {
      const remaining = deadline - performance.now();
      if (!isSqliteBusy(err) || attempt >= SQLITE_MAX_RETRIES || remaining <= 0) throw err;
      Atomics.wait(WAIT_BUFFER, 0, 0, Math.min(SQLITE_RETRY_DELAY_MS, Math.ceil(remaining)));
    }
  }
}
function assertRegularStat(stat: { isSymbolicLink(): boolean; isFile(): boolean }, label: string) {
  if (stat.isSymbolicLink())
    throw new Fault('PERSISTENCE_ERROR', `${label} must not be a symbolic link`);
  if (!stat.isFile()) throw new Fault('PERSISTENCE_ERROR', `${label} must be a regular file`);
}
function assertOptionalRegularFile(path: string, label: string) {
  try {
    assertRegularStat(lstatSync(path), label);
  } catch (err) {
    if (err instanceof Fault) throw err;
    const code = errno(err);
    if (code === 'ELOOP') throw new Fault('PERSISTENCE_ERROR', `${label} must not be a symbolic link`);
    if (code !== 'ENOENT') throw err;
  }
}
function ensureDir(path: string, create: boolean, label: string) {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isDirectory())
      throw new Fault('PERSISTENCE_ERROR', `${label} must be a directory`);
  } catch (err) {
    if (err instanceof Fault) throw err;
    if (errno(err) === 'ELOOP')
      throw new Fault('PERSISTENCE_ERROR', `${label} must not be a symbolic link`);
    if (!create || errno(err) !== 'ENOENT') throw err;
    mkdirSync(path, { recursive: true, mode: 0o700 });
    ensureDir(path, false, label);
  }
}
function ensureRegularFile(path: string, mode: number, label: string) {
  try {
    assertRegularStat(lstatSync(path), label);
    return;
  } catch (err) {
    if (err instanceof Fault) throw err;
    const code = errno(err);
    if (code === 'ELOOP') throw new Fault('PERSISTENCE_ERROR', `${label} must not be a symbolic link`);
    if (code !== 'ENOENT') throw err;
  }
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | O_NOFOLLOW, mode);
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile()) throw new Fault('PERSISTENCE_ERROR', `${label} must be a regular file`);
    const current = lstatSync(path, { bigint: true });
    assertRegularStat(current, label);
    if (
      opened.ino !== 0n &&
      current.ino !== 0n &&
      (current.dev !== opened.dev || current.ino !== opened.ino)
    )
      throw new Fault('PERSISTENCE_ERROR', `${label} changed during creation`);
  } catch (err) {
    if (err instanceof Fault) throw err;
    const code = errno(err);
    if (code === 'ELOOP') throw new Fault('PERSISTENCE_ERROR', `${label} must not be a symbolic link`);
    if (code !== 'EEXIST') throw err;
    assertRegularStat(lstatSync(path), label);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
const Portable = z.object({
  schemaVersion: z.literal('1.0'),
  spec: GraphSpec,
  nativeState: Frame.shape.nativeState.optional(),
  apiVersion: z.string().optional(),
});
export function portable(g: Graph) {
  return {
    schemaVersion: '1.0',
    title: g.spec.title,
    description: g.spec.description,
    createdAt: g.createdAt,
    apiVersion: API_VERSION,
    spec: g.spec,
    nativeState: g.nativeState,
  };
}
export function unpack(value: unknown): Frame {
  const doc = Portable.parse(value);
  if (doc.nativeState && doc.apiVersion !== API_VERSION)
    throw new Fault(
      'INVALID_INPUT',
      'Native snapshot version mismatch. Import the semantic spec alone to rebuild.',
    );
  return { spec: doc.spec, nativeState: doc.nativeState ?? null, analysis: {} };
}
function frame(g: Frame) {
  return { spec: g.spec, nativeState: g.nativeState, analysis: g.analysis };
}

// Local mode uses graphs.sqlite in dir. When principal is provided, remote mode
// shares remote.sqlite in dir with workspace-scoped tables, quotas, and files.
// Checkpoints and idempotency results commit together so lost responses replay safely.
export class Store {
  readonly workspaceId: string;
  private db: DatabaseSync;
  private saves: string;
  private remoteSavesRoot: string | null;
  private remote: boolean;
  private ownerId: string | null;
  private projectId: string | null;
  private quota: { maxGraphs: number; maxBytes: number } | null;
  constructor(dir: string, principal?: StorePrincipal) {
    if (principal === undefined) {
      this.remote = false;
      this.ownerId = null;
      this.projectId = null;
      this.quota = null;
      this.workspaceId = 'local';
      this.remoteSavesRoot = null;
      this.saves = join(dir, 'graphs');
      this.ensureSavesDir(true);
      const dbPath = join(dir, 'graphs.sqlite');
      ensureRegularFile(dbPath, 0o600, 'Managed database path');
      this.db = new DatabaseSync(dbPath);
      try {
        this.db.exec('PRAGMA foreign_keys = ON');
        const version = this.db.prepare('PRAGMA user_version').get()!.user_version;
        if (version === 0)
          this.db.exec(`
  BEGIN;
  CREATE TABLE graphs(id TEXT PRIMARY KEY,title TEXT NOT NULL,revision INTEGER NOT NULL,created TEXT NOT NULL,updated TEXT NOT NULL,
    undo TEXT NOT NULL,redo TEXT NOT NULL,paused INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE revisions(graphId TEXT REFERENCES graphs(id),revision INTEGER,at TEXT,actor TEXT,action TEXT,frame TEXT NOT NULL, PRIMARY KEY(graphId,revision));
  CREATE TABLE operations(graphId TEXT REFERENCES graphs(id),actor TEXT,key TEXT,hash TEXT,result TEXT,PRIMARY KEY(graphId,actor,key));
  CREATE TABLE snapshots(snapshotId TEXT PRIMARY KEY,graphId TEXT REFERENCES graphs(id),label TEXT,at TEXT,revision INTEGER);
  PRAGMA user_version=1;
  COMMIT;`);
        if (version === 0 || version === 1) {
          this.db.exec(`
        BEGIN;
        CREATE TABLE pending_snapshot_deletions(snapshotId TEXT PRIMARY KEY, graphId TEXT NOT NULL);
        CREATE INDEX snapshots_by_graph ON snapshots(graphId);
        PRAGMA user_version=2;
        COMMIT;`);
        } else if (version !== 2) {
          throw new Fault('PERSISTENCE_ERROR', 'Unsupported database version');
        }
        this.cleanupSnapshots();
        this.db.prepare('UPDATE operations SET result=? WHERE result IS NULL').run(UNCERTAIN_RESULT);
      } catch (err) {
        this.db.close();
        throw err;
      }
      return;
    }

    const parsed = parsePrincipal(principal);
    this.remote = true;
    this.ownerId = null;
    this.projectId = null;
    this.workspaceId = '';
    this.quota = { maxGraphs: parsed.maxGraphs, maxBytes: parsed.maxBytes };
    this.remoteSavesRoot = join(dir, 'remote-graphs');
    this.saves = this.remoteSavesRoot;
    ensureDir(this.remoteSavesRoot, true, 'Managed remote graphs path');
    const dbPath = join(dir, 'remote.sqlite');
    ensureRegularFile(dbPath, 0o600, 'Managed database path');
    assertOptionalRegularFile(dbPath + '-wal', 'Managed database WAL path');
    assertOptionalRegularFile(dbPath + '-shm', 'Managed database SHM path');
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
      this.db.exec('PRAGMA foreign_keys = ON');
      retryOnBusy(() => this.db.exec('PRAGMA journal_mode = WAL'));
      this.transaction(() => {
        const version = Number(this.db.prepare('PRAGMA user_version').get()!.user_version);
        if (version === 0) {
          this.db.exec(`
  CREATE TABLE users(
    id TEXT PRIMARY KEY,
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    created TEXT NOT NULL,
    UNIQUE(issuer, subject)
  );
  CREATE TABLE projects(
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    created TEXT NOT NULL,
    UNIQUE(owner_id, name),
    UNIQUE(id, owner_id)
  );
  CREATE TABLE graphs(
    id TEXT NOT NULL,
    owner_id TEXT NOT NULL REFERENCES users(id),
    project_id TEXT NOT NULL REFERENCES projects(id),
    title TEXT NOT NULL,
    revision INTEGER NOT NULL,
    created TEXT NOT NULL,
    updated TEXT NOT NULL,
    undo TEXT NOT NULL,
    redo TEXT NOT NULL,
    paused INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(project_id, id),
    FOREIGN KEY(project_id, owner_id) REFERENCES projects(id, owner_id)
  );
  CREATE TABLE revisions(
    project_id TEXT NOT NULL,
    graphId TEXT NOT NULL,
    revision INTEGER NOT NULL,
    at TEXT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    frame TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    PRIMARY KEY(project_id, graphId, revision),
    FOREIGN KEY(project_id, graphId) REFERENCES graphs(project_id, id)
  );
  CREATE TABLE operations(
    project_id TEXT NOT NULL,
    graphId TEXT NOT NULL,
    actor TEXT NOT NULL,
    key TEXT NOT NULL,
    hash TEXT NOT NULL,
    result TEXT,
    bytes INTEGER NOT NULL,
    PRIMARY KEY(project_id, graphId, actor, key),
    FOREIGN KEY(project_id, graphId) REFERENCES graphs(project_id, id)
  );
  CREATE TABLE snapshots(
    snapshotId TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    graphId TEXT NOT NULL,
    label TEXT NOT NULL,
    at TEXT NOT NULL,
    revision INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    FOREIGN KEY(project_id, graphId) REFERENCES graphs(project_id, id)
  );
  CREATE TABLE pending_snapshot_deletions(
    snapshotId TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    graphId TEXT NOT NULL
  );
  CREATE INDEX graphs_by_project ON graphs(project_id, updated DESC);
  CREATE INDEX snapshots_by_project_graph ON snapshots(project_id, graphId);
  CREATE INDEX pending_deletions_by_project ON pending_snapshot_deletions(project_id, graphId);
  PRAGMA user_version=1;`);
        } else if (version !== 1) {
          throw new Fault('PERSISTENCE_ERROR', 'Unsupported database version');
        }
      });
      const resolved = this.resolveWorkspace(parsed.issuer, parsed.subject, parsed.project);
      this.ownerId = resolved.ownerId;
      this.projectId = resolved.workspaceId;
      this.workspaceId = resolved.workspaceId;
      this.saves = join(this.remoteSavesRoot, this.workspaceId);
      this.ensureSavesDir(true);
      this.cleanupSnapshots();
      this.db
        .prepare(
          'UPDATE operations SET result=?, bytes=length(CAST(actor AS BLOB))+length(CAST(key AS BLOB))+length(CAST(hash AS BLOB))+? WHERE project_id=? AND result IS NULL',
        )
        .run(UNCERTAIN_RESULT, UNCERTAIN_RESULT_BYTES, this.projectId);
    } catch (err) {
      this.db.close();
      throw err;
    }
  }
  private resolveWorkspace(issuer: string, subject: string, project: string) {
    let ownerId = '';
    let workspaceId = '';
    const now = timestamp();
    this.transaction(() => {
      this.db
        .prepare('INSERT OR IGNORE INTO users(id,issuer,subject,created) VALUES(?,?,?,?)')
        .run(randomUUID(), issuer, subject, now);
      const userRow = this.db
        .prepare('SELECT id FROM users WHERE issuer=? AND subject=?')
        .get(issuer, subject);
      const validOwner = z.uuid().safeParse(userRow?.id);
      if (!validOwner.success) throw new Fault('PERSISTENCE_ERROR', 'Invalid stored user ID');
      ownerId = validOwner.data;
      this.db
        .prepare('INSERT OR IGNORE INTO projects(id,owner_id,name,created) VALUES(?,?,?,?)')
        .run(randomUUID(), ownerId, project, now);
      const projectRow = this.db
        .prepare('SELECT id FROM projects WHERE owner_id=? AND name=?')
        .get(ownerId, project);
      const validProject = z.uuid().safeParse(projectRow?.id);
      if (!validProject.success) throw new Fault('PERSISTENCE_ERROR', 'Invalid stored workspace ID');
      workspaceId = validProject.data;
    });
    return { ownerId, workspaceId };
  }
  private ensureSavesDir(create = false) {
    if (this.remoteSavesRoot !== null)
      ensureDir(this.remoteSavesRoot, create, 'Managed remote graphs path');
    ensureDir(this.saves, create, this.remote ? 'Managed workspace graphs path' : 'Managed graphs path');
  }
  close() {
    this.db.close();
  }
  private transaction(run: () => void) {
    if (this.remote) retryOnBusy(() => this.db.exec('BEGIN IMMEDIATE'));
    else this.db.exec('BEGIN IMMEDIATE');
    try {
      run();
      this.db.exec('COMMIT');
    } catch (err) {
      safely(() => this.db.exec('ROLLBACK'));
      throw err;
    }
  }
  private assertOwnedGraph(id: string) {
    if (
      this.remote &&
      !this.db.prepare('SELECT 1 FROM graphs WHERE project_id=? AND id=?').get(this.projectId, id)
    )
      throw new Fault('GRAPH_NOT_FOUND', 'Unknown graphId');
  }
  private usedBytes(): number {
    const row = this.db
      .prepare(
        `SELECT
          (SELECT COALESCE(SUM(bytes), 0) FROM revisions WHERE project_id=?) +
          (SELECT COALESCE(SUM(bytes), 0) FROM operations WHERE project_id=?) +
          (SELECT COALESCE(SUM(bytes), 0) FROM snapshots WHERE project_id=?) AS total`,
      )
      .get(this.projectId, this.projectId, this.projectId);
    return Number(row!.total);
  }
  private assertByteBudget(additionalBytes: number) {
    if (!this.quota || additionalBytes <= 0) return;
    const used = this.usedBytes();
    if (additionalBytes > this.quota.maxBytes - used)
      throw new Fault('QUOTA_EXCEEDED', 'Workspace storage byte budget exceeded');
  }
  private assertGraphQuota() {
    if (!this.quota) return;
    const count = Number(
      this.db.prepare('SELECT COUNT(*) AS count FROM graphs WHERE project_id=?').get(this.projectId)!
        .count,
    );
    if (count >= this.quota.maxGraphs)
      throw new Fault('QUOTA_EXCEEDED', 'Workspace graph quota exceeded');
  }
  list() {
    const sql = this.remote
      ? 'SELECT id AS graphId,title,revision,updated AS updatedAt FROM graphs WHERE project_id=? ORDER BY updated DESC'
      : 'SELECT id AS graphId,title,revision,updated AS updatedAt FROM graphs ORDER BY updated DESC';
    const stmt = this.db.prepare(sql);
    return (this.remote ? stmt.all(this.projectId) : stmt.all()) as {
      graphId: string;
      title: string;
      revision: number;
      updatedAt: string;
    }[];
  }
  create(f: Frame, actor: string): Graph {
    const g = { ...f, revision: 0, createdAt: timestamp(), undo: [], redo: [], paused: false };
    const frameJson = JSON.stringify(frame(g));
    const frameBytes = this.remote ? byteLength(frameJson) : 0;
    this.transaction(() => {
      if (this.remote) {
        this.assertGraphQuota();
        this.assertByteBudget(frameBytes);
        this.db
          .prepare(
            "INSERT INTO graphs(id,owner_id,project_id,title,revision,created,updated,undo,redo,paused) VALUES(?,?,?,?,0,?,?,'[]','[]',0)",
          )
          .run(g.spec.id, this.ownerId, this.projectId, g.spec.title, g.createdAt, g.createdAt);
      } else {
        this.db
          .prepare("INSERT INTO graphs VALUES(?,?,0,?,?,'[]','[]',0)")
          .run(g.spec.id, g.spec.title, g.createdAt, g.createdAt);
      }
      this.insert(g, actor, 'create_graph', frameJson, frameBytes);
    });
    return g;
  }
  private insert(g: Graph, actor: string, action: string, frameJson: string, frameBytes: number) {
    if (this.remote) {
      this.db
        .prepare(
          'INSERT INTO revisions(project_id,graphId,revision,at,actor,action,frame,bytes) VALUES(?,?,?,?,?,?,?,?)',
        )
        .run(this.projectId, g.spec.id, g.revision, timestamp(), actor, action, frameJson, frameBytes);
    } else {
      this.db
        .prepare('INSERT INTO revisions VALUES (?,?,?,?,?,?)')
        .run(g.spec.id, g.revision, timestamp(), actor, action, frameJson);
    }
  }
  get(id: string): Graph {
    const row = this.remote
      ? this.db
          .prepare('SELECT revision,created,undo,redo,paused FROM graphs WHERE project_id=? AND id=?')
          .get(this.projectId, id)
      : this.db.prepare('SELECT revision,created,undo,redo,paused FROM graphs WHERE id=?').get(id);
    if (!row) throw new Fault('GRAPH_NOT_FOUND', 'Unknown graphId');
    const revision = Number(row.revision);
    return {
      ...this.at(id, revision),
      revision,
      createdAt: String(row.created),
      paused: Boolean(row.paused),
      undo: JSON.parse(String(row.undo)),
      redo: JSON.parse(String(row.redo)),
    };
  }
  at(id: string, revision: number): Frame {
    const row = this.remote
      ? this.db
          .prepare('SELECT frame FROM revisions WHERE project_id=? AND graphId=? AND revision=?')
          .get(this.projectId, id, revision)
      : this.db.prepare('SELECT frame FROM revisions WHERE graphId=? AND revision=?').get(id, revision);
    if (!row) {
      if (this.remote) this.assertOwnedGraph(id);
      throw new Fault('INVALID_INPUT', 'Revision is outside retained history');
    }
    return Frame.parse(JSON.parse(String(row.frame)));
  }
  history(id: string) {
    if (this.remote) {
      this.assertOwnedGraph(id);
      return this.db
        .prepare(
          'SELECT revision,at,actor,action FROM revisions WHERE project_id=? AND graphId=? ORDER BY revision DESC',
        )
        .all(this.projectId, id);
    }
    return this.db
      .prepare('SELECT revision,at,actor,action FROM revisions WHERE graphId=? ORDER BY revision DESC')
      .all(id);
  }
  pause(id: string, paused: boolean) {
    if (this.remote) {
      const updated = this.db
        .prepare('UPDATE graphs SET paused=? WHERE project_id=? AND id=?')
        .run(Number(paused), this.projectId, id);
      if (!updated.changes) throw new Fault('GRAPH_NOT_FOUND', 'Unknown graphId');
      return;
    }
    this.db.prepare('UPDATE graphs SET paused=? WHERE id=?').run(Number(paused), id);
  }
  // The database and filesystem cannot commit together. Record exactly which
  // files belong to the deleted graph before removing their snapshot rows.
  deleteGraph(id: string, expectedRevision: number) {
    this.transaction(() => {
      if (this.remote) {
        const existing = this.db
          .prepare('SELECT revision FROM graphs WHERE project_id=? AND id=?')
          .get(this.projectId, id);
        if (!existing) throw new Fault('GRAPH_NOT_FOUND', 'Unknown graphId');
        if (Number(existing.revision) !== expectedRevision)
          throw new Fault('REVISION_CONFLICT', 'Graph changed before deletion');
        this.db
          .prepare(
            `INSERT INTO pending_snapshot_deletions(snapshotId,project_id,graphId)
        SELECT snapshotId,project_id,graphId FROM snapshots WHERE project_id=? AND graphId=?`,
          )
          .run(this.projectId, id);
        this.db
          .prepare('DELETE FROM snapshots WHERE project_id=? AND graphId=?')
          .run(this.projectId, id);
        this.db
          .prepare('DELETE FROM operations WHERE project_id=? AND graphId=?')
          .run(this.projectId, id);
        this.db
          .prepare('DELETE FROM revisions WHERE project_id=? AND graphId=?')
          .run(this.projectId, id);
        const removed = this.db
          .prepare('DELETE FROM graphs WHERE project_id=? AND id=? AND revision=?')
          .run(this.projectId, id, expectedRevision);
        if (!removed.changes) throw new Fault('REVISION_CONFLICT', 'Graph changed before deletion');
        return;
      }
      this.db
        .prepare(
          `INSERT INTO pending_snapshot_deletions(snapshotId,graphId)
        SELECT snapshotId,graphId FROM snapshots WHERE graphId=?`,
        )
        .run(id);
      this.db.prepare('DELETE FROM snapshots WHERE graphId=?').run(id);
      this.db.prepare('DELETE FROM operations WHERE graphId=?').run(id);
      this.db.prepare('DELETE FROM revisions WHERE graphId=?').run(id);
      const removed = this.db
        .prepare('DELETE FROM graphs WHERE id=? AND revision=?')
        .run(id, expectedRevision);
      if (!removed.changes) throw new Fault('REVISION_CONFLICT', 'Graph changed before deletion');
    });
    try {
      return { cleanupPending: !this.cleanupSnapshots(id) };
    } catch {
      // The graph deletion is durable even if acknowledging cleanup fails.
      // The pending rows survive until the next startup.
      return { cleanupPending: true };
    }
  }
  private cleanupSnapshots(graphId?: string) {
    const pending = this.remote
      ? this.db
          .prepare(
            'SELECT snapshotId FROM pending_snapshot_deletions WHERE project_id=? AND (? IS NULL OR graphId=?)',
          )
          .all(this.projectId, graphId ?? null, graphId ?? null)
      : this.db
          .prepare('SELECT snapshotId FROM pending_snapshot_deletions WHERE ? IS NULL OR graphId=?')
          .all(graphId ?? null, graphId ?? null);
    if (!pending.length) return true;
    this.ensureSavesDir();
    const done = this.remote
      ? this.db.prepare('DELETE FROM pending_snapshot_deletions WHERE project_id=? AND snapshotId=?')
      : this.db.prepare('DELETE FROM pending_snapshot_deletions WHERE snapshotId=?');
    let complete = true;
    this.transaction(() => {
      for (const row of pending) {
        const id = z.uuid().safeParse(row.snapshotId);
        if (!id.success) {
          complete = false;
          continue;
        }
        try {
          unlinkSync(join(this.saves, id.data + '.desmos.json'));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            complete = false;
            continue;
          }
        }
        if (this.remote) done.run(this.projectId, id.data);
        else done.run(id.data);
      }
    });
    return complete;
  }
  checkpoint(g: Graph) {
    const frameJson = JSON.stringify(frame(g));
    if (!this.remote) {
      this.db
        .prepare('UPDATE revisions SET frame=? WHERE graphId=? AND revision=?')
        .run(frameJson, g.spec.id, g.revision);
      return;
    }
    const frameBytes = byteLength(frameJson);
    this.transaction(() => {
      const existing = this.db
        .prepare('SELECT bytes FROM revisions WHERE project_id=? AND graphId=? AND revision=?')
        .get(this.projectId, g.spec.id, g.revision);
      if (!existing) {
        this.assertOwnedGraph(g.spec.id);
        throw new Fault('INVALID_INPUT', 'Revision is outside retained history');
      }
      this.assertByteBudget(frameBytes - Number(existing.bytes));
      this.db
        .prepare('UPDATE revisions SET frame=?, bytes=? WHERE project_id=? AND graphId=? AND revision=?')
        .run(frameJson, frameBytes, this.projectId, g.spec.id, g.revision);
    });
  }
  next(g: Graph, f: Frame, action: string): Graph {
    const undo =
      action === 'undo_graph' ? g.undo.slice(0, -1) : [...g.undo, g.revision].slice(-MAX_HISTORY);
    const redo =
      action === 'undo_graph'
        ? [...g.redo, g.revision]
        : action === 'redo_graph'
          ? g.redo.slice(0, -1)
          : [];
    return { ...g, ...frame(f), revision: g.revision + 1, undo, redo };
  }
  commit(g: Graph, actor: string, action: string, operation?: Op, result?: Result) {
    const id = g.spec.id;
    const frameJson = JSON.stringify(frame(g));
    const frameBytes = this.remote ? byteLength(frameJson) : 0;
    const keepJson = JSON.stringify([...g.undo, ...g.redo]);
    const pruneBefore = g.revision - MAX_HISTORY;
    const hasOp = Boolean(operation && result);
    if (this.remote && hasOp && operation!.graphId !== id)
      throw new Fault('INVALID_INPUT', 'Operation graphId does not match committed graph');
    const resultJson = hasOp ? JSON.stringify(result) : undefined;
    const newOpBytes = this.remote && hasOp ? opBytes(operation!, resultJson) : 0;
    this.transaction(() => {
      if (this.remote) {
        const existing = this.db
          .prepare('SELECT revision FROM graphs WHERE project_id=? AND id=?')
          .get(this.projectId, id);
        if (!existing) throw new Fault('GRAPH_NOT_FOUND', 'Unknown graphId');
        if (Number(existing.revision) !== g.revision - 1)
          throw new Fault('REVISION_CONFLICT', 'Revision changed');
        const prunedBytes = Number(
          this.db
            .prepare(
              'SELECT COALESCE(SUM(bytes), 0) AS total FROM revisions WHERE project_id=? AND graphId=? AND revision<? AND revision NOT IN (SELECT value FROM json_each(?))',
            )
            .get(this.projectId, id, pruneBefore, keepJson)!.total,
        );
        let opDelta = 0;
        if (hasOp) {
          const opRow = this.db
            .prepare(
              'SELECT bytes FROM operations WHERE project_id=? AND graphId=? AND actor=? AND key=?',
            )
            .get(this.projectId, operation!.graphId, operation!.actor, operation!.key);
          if (opRow) opDelta = newOpBytes - Number(opRow.bytes);
        }
        this.assertByteBudget(frameBytes - prunedBytes + opDelta);
        this.insert(g, actor, action, frameJson, frameBytes);
        const updated = this.db
          .prepare(
            'UPDATE graphs SET title=?,revision=?,updated=?,undo=?,redo=? WHERE project_id=? AND id=? AND revision=?',
          )
          .run(
            g.spec.title,
            g.revision,
            timestamp(),
            JSON.stringify(g.undo),
            JSON.stringify(g.redo),
            this.projectId,
            id,
            g.revision - 1,
          );
        if (!updated.changes) throw new Fault('REVISION_CONFLICT', 'Revision changed');
        this.db
          .prepare(
            'DELETE FROM revisions WHERE project_id=? AND graphId=? AND revision<? AND revision NOT IN (SELECT value FROM json_each(?))',
          )
          .run(this.projectId, id, pruneBefore, keepJson);
        if (hasOp) this.updateOperation(operation!, resultJson!, newOpBytes);
        return;
      }
      this.insert(g, actor, action, frameJson, 0);
      const updated = this.db
        .prepare(
          'UPDATE graphs SET title=?,revision=?,updated=?,undo=?,redo=? WHERE id=? AND revision=?',
        )
        .run(
          g.spec.title,
          g.revision,
          timestamp(),
          JSON.stringify(g.undo),
          JSON.stringify(g.redo),
          id,
          g.revision - 1,
        );
      if (!updated.changes) throw new Fault('REVISION_CONFLICT', 'Revision changed');
      this.db
        .prepare(
          'DELETE FROM revisions WHERE graphId=? AND revision<? AND revision NOT IN (SELECT value FROM json_each(?))',
        )
        .run(id, pruneBefore, keepJson);
      if (hasOp) this.updateOperation(operation!, resultJson!, 0);
    });
  }
  private updateOperation(op: Op, resultJson: string, bytes: number) {
    if (this.remote) {
      this.db
        .prepare(
          'UPDATE operations SET result=?, bytes=? WHERE project_id=? AND graphId=? AND actor=? AND key=?',
        )
        .run(resultJson, bytes, this.projectId, op.graphId, op.actor, op.key);
    } else {
      this.db
        .prepare('UPDATE operations SET result=? WHERE graphId=? AND actor=? AND key=?')
        .run(resultJson, op.graphId, op.actor, op.key);
    }
  }
  replay(op: Op): Result | undefined {
    const r = this.remote
      ? this.db
          .prepare(
            'SELECT hash,result FROM operations WHERE project_id=? AND graphId=? AND actor=? AND key=?',
          )
          .get(this.projectId, op.graphId, op.actor, op.key)
      : this.db
          .prepare('SELECT hash,result FROM operations WHERE graphId=? AND actor=? AND key=?')
          .get(op.graphId, op.actor, op.key);
    if (!r) {
      if (this.remote) this.assertOwnedGraph(op.graphId);
      return;
    }
    if (r.hash !== op.hash)
      throw new Fault('IDEMPOTENCY_CONFLICT', 'This key belongs to another request');
    if (!r.result) throw new Fault('EXECUTION_UNCERTAIN', 'A prior operation is unresolved');
    return JSON.parse(String(r.result));
  }
  begin(op: Op) {
    if (!this.remote) {
      this.db
        .prepare('INSERT INTO operations VALUES(?,?,?,?,NULL)')
        .run(op.graphId, op.actor, op.key, op.hash);
      return;
    }
    const bytes = opBytes(op) + TERMINAL_RECEIPT_RESERVE_BYTES;
    this.transaction(() => {
      this.assertOwnedGraph(op.graphId);
      this.assertByteBudget(bytes);
      this.db
        .prepare(
          'INSERT INTO operations(project_id,graphId,actor,key,hash,result,bytes) VALUES(?,?,?,?,?,NULL,?)',
        )
        .run(this.projectId, op.graphId, op.actor, op.key, op.hash, bytes);
    });
  }
  finish(op: Op, result: Result): Result {
    const resultJson = JSON.stringify(result);
    if (!this.remote) {
      this.updateOperation(op, resultJson, 0);
      return result;
    }
    const bytes = opBytes(op, resultJson);
    let stored = result;
    this.transaction(() => {
      const existing = this.db
        .prepare('SELECT bytes FROM operations WHERE project_id=? AND graphId=? AND actor=? AND key=?')
        .get(this.projectId, op.graphId, op.actor, op.key);
      if (!existing) {
        this.assertOwnedGraph(op.graphId);
        return;
      }
      const existingBytes = Number(existing.bytes);
      const delta = bytes - existingBytes;
      if (this.quota && delta > 0 && delta > this.quota.maxBytes - this.usedBytes()) {
        if (!isTerminalReceipt(result)) {
          throw new Fault('QUOTA_EXCEEDED', 'Workspace storage byte budget exceeded');
        }
        const compact = compactTerminalReceipt(result);
        const compactBytes = opBytes(op, compact.json);
        this.assertByteBudget(compactBytes - existingBytes);
        this.updateOperation(op, compact.json, compactBytes);
        stored = compact.value;
        return;
      }
      this.updateOperation(op, resultJson, bytes);
    });
    return stored;
  }
  snapshots(id: string) {
    if (this.remote) {
      this.assertOwnedGraph(id);
      return this.db
        .prepare(
          'SELECT snapshotId,label,at,revision FROM snapshots WHERE project_id=? AND graphId=? ORDER BY at DESC',
        )
        .all(this.projectId, id);
    }
    return this.db
      .prepare('SELECT snapshotId,label,at,revision FROM snapshots WHERE graphId=? ORDER BY at DESC')
      .all(id);
  }
  save(g: Graph, label: string) {
    this.ensureSavesDir();
    const snapshotId = randomUUID();
    const filePath = join(this.saves, snapshotId + '.desmos.json');
    const data = JSON.stringify(portable(g), null, 2) + '\n';
    const dataBytes = byteLength(data);
    if (dataBytes > MAX_SNAPSHOT_BYTES)
      throw new Fault('PERSISTENCE_ERROR', 'Snapshot exceeds maximum allowed size');
    let fd: number | undefined;
    let created = false;
    try {
      this.transaction(() => {
        if (this.remote) {
          this.assertOwnedGraph(g.spec.id);
          this.assertByteBudget(dataBytes);
          this.db
            .prepare(
              'INSERT INTO snapshots(snapshotId,project_id,graphId,label,at,revision,bytes) VALUES(?,?,?,?,?,?,?)',
            )
            .run(snapshotId, this.projectId, g.spec.id, label, timestamp(), g.revision, dataBytes);
        } else {
          this.db
            .prepare('INSERT INTO snapshots VALUES(?,?,?,?,?)')
            .run(snapshotId, g.spec.id, label, timestamp(), g.revision);
        }
        fd = openSync(
          filePath,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | O_NOFOLLOW,
          0o600,
        );
        created = true;
        writeFileSync(fd, data, 'utf8');
        try {
          fsyncSync(fd);
        } catch (err) {
          if (errno(err) !== 'EINVAL' && errno(err) !== 'ENOTSUP') throw err;
        }
        const openFd = fd;
        fd = undefined;
        closeSync(openFd);
      });
    } catch (err) {
      if (fd !== undefined) {
        const openFd = fd;
        fd = undefined;
        safely(() => closeSync(openFd));
      }
      if (created) safely(() => unlinkSync(filePath));
      throw err;
    }
    return snapshotId;
  }
  private readSnapshot(snapshotId: string) {
    this.ensureSavesDir();
    const filePath = join(this.saves, snapshotId + '.desmos.json');
    const check = (stat: { isFile(): boolean; isSymbolicLink(): boolean; size: number }) => {
      if (stat.isSymbolicLink())
        throw new Fault('PERSISTENCE_ERROR', 'Snapshot must not be a symbolic link');
      if (!stat.isFile()) throw new Fault('PERSISTENCE_ERROR', 'Snapshot must be a regular file');
      if (stat.size > MAX_SNAPSHOT_BYTES)
        throw new Fault('PERSISTENCE_ERROR', 'Snapshot exceeds maximum allowed size');
    };
    let fd: number | undefined;
    try {
      check(lstatSync(filePath));
      fd = openSync(filePath, constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      check(fstatSync(fd));
      const chunks: Buffer[] = [];
      let total = 0;
      for (;;) {
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, MAX_SNAPSHOT_BYTES + 1 - total));
        const read = readSync(fd, chunk, 0, chunk.length, null);
        if (read === 0) break;
        total += read;
        if (total > MAX_SNAPSHOT_BYTES)
          throw new Fault('PERSISTENCE_ERROR', 'Snapshot exceeds maximum allowed size');
        chunks.push(chunk.subarray(0, read));
      }
      return Buffer.concat(chunks, total).toString('utf8');
    } catch (err) {
      if (err instanceof Fault) throw err;
      if (errno(err) === 'ELOOP')
        throw new Fault('PERSISTENCE_ERROR', 'Snapshot must not be a symbolic link');
      throw new Fault('PERSISTENCE_ERROR', 'Could not read snapshot file');
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  load(snapshotId: string) {
    const exists =
      z.uuid().safeParse(snapshotId).success &&
      (this.remote
        ? this.db
            .prepare('SELECT 1 FROM snapshots WHERE project_id=? AND snapshotId=?')
            .get(this.projectId, snapshotId)
        : this.db.prepare('SELECT 1 FROM snapshots WHERE snapshotId=?').get(snapshotId));
    if (!exists) throw new Fault('INVALID_INPUT', 'Unknown snapshot');
    return unpack(JSON.parse(this.readSnapshot(snapshotId)));
  }
}
