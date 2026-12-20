import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeFileSync, } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { GraphSpec } from './domain.js';
import { API_VERSION, Fault, Frame } from './protocol.js';
const MAX_HISTORY = 100;
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;
const timestamp = () => new Date().toISOString();
const errno = (err) => err.code;
const safely = (fn) => {
    try {
        fn();
    }
    catch {
        /* Preserve primary error. */
    }
};
function assertRegularStat(stat, label) {
    if (stat.isSymbolicLink())
        throw new Fault('PERSISTENCE_ERROR', `${label} must not be a symbolic link`);
    if (!stat.isFile())
        throw new Fault('PERSISTENCE_ERROR', `${label} must be a regular file`);
}
function ensureRegularFile(path, mode, label) {
    try {
        assertRegularStat(lstatSync(path), label);
        return;
    }
    catch (err) {
        if (err instanceof Fault)
            throw err;
        const code = errno(err);
        if (code === 'ELOOP')
            throw new Fault('PERSISTENCE_ERROR', `${label} must not be a symbolic link`);
        if (code !== 'ENOENT')
            throw err;
    }
    let fd;
    try {
        fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | O_NOFOLLOW, mode);
        const opened = fstatSync(fd, { bigint: true });
        if (!opened.isFile())
            throw new Fault('PERSISTENCE_ERROR', `${label} must be a regular file`);
        const current = lstatSync(path, { bigint: true });
        assertRegularStat(current, label);
        if (opened.ino !== 0n &&
            current.ino !== 0n &&
            (current.dev !== opened.dev || current.ino !== opened.ino))
            throw new Fault('PERSISTENCE_ERROR', `${label} changed during creation`);
    }
    catch (err) {
        if (err instanceof Fault)
            throw err;
        const code = errno(err);
        if (code === 'ELOOP')
            throw new Fault('PERSISTENCE_ERROR', `${label} must not be a symbolic link`);
        if (code !== 'EEXIST')
            throw err;
        assertRegularStat(lstatSync(path), label);
    }
    finally {
        if (fd !== undefined)
            closeSync(fd);
    }
}
const Portable = z.object({
    schemaVersion: z.literal('1.0'),
    spec: GraphSpec,
    nativeState: Frame.shape.nativeState.optional(),
    apiVersion: z.string().optional(),
});
export function portable(g) {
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
export function unpack(value) {
    const doc = Portable.parse(value);
    if (doc.nativeState && doc.apiVersion !== API_VERSION)
        throw new Fault('INVALID_INPUT', 'Native snapshot version mismatch. Import the semantic spec alone to rebuild.');
    return { spec: doc.spec, nativeState: doc.nativeState ?? null, analysis: {} };
}
function frame(g) {
    return { spec: g.spec, nativeState: g.nativeState, analysis: g.analysis };
}
// Only the workspace daemon opens this database. Checkpoints and idempotency results
// are committed together so a lost response can be replayed after a restart.
export class Store {
    db;
    saves;
    constructor(dir) {
        this.saves = join(dir, 'graphs');
        this.ensureSavesDir(true);
        const dbPath = join(dir, 'graphs.sqlite');
        ensureRegularFile(dbPath, 0o600, 'Managed database path');
        this.db = new DatabaseSync(dbPath);
        try {
            this.db.exec('PRAGMA foreign_keys = ON');
            const version = this.db.prepare('PRAGMA user_version').get().user_version;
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
            }
            else if (version !== 2) {
                throw new Fault('PERSISTENCE_ERROR', 'Unsupported database version');
            }
            this.cleanupSnapshots();
            this.db.prepare('UPDATE operations SET result=? WHERE result IS NULL').run(JSON.stringify({
                status: 'error',
                code: 'EXECUTION_UNCERTAIN',
                message: 'Daemon stopped during execution. Inspect the graph and recovery snapshots before retrying.',
            }));
        }
        catch (err) {
            this.db.close();
            throw err;
        }
    }
    ensureSavesDir(create = false) {
        try {
            const stat = lstatSync(this.saves);
            if (stat.isSymbolicLink() || !stat.isDirectory())
                throw new Fault('PERSISTENCE_ERROR', 'Managed graphs path must be a directory');
        }
        catch (err) {
            if (!create || errno(err) !== 'ENOENT')
                throw err;
            mkdirSync(this.saves, { recursive: true, mode: 0o700 });
            this.ensureSavesDir();
        }
    }
    close() {
        this.db.close();
    }
    transaction(run) {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            run();
            this.db.exec('COMMIT');
        }
        catch (err) {
            safely(() => this.db.exec('ROLLBACK'));
            throw err;
        }
    }
    list() {
        return this.db
            .prepare('SELECT id AS graphId,title,revision,updated AS updatedAt FROM graphs ORDER BY updated DESC')
            .all();
    }
    create(f, actor) {
        const g = { ...f, revision: 0, createdAt: timestamp(), undo: [], redo: [], paused: false };
        this.transaction(() => {
            this.db
                .prepare("INSERT INTO graphs VALUES(?,?,0,?,?,'[]','[]',0)")
                .run(g.spec.id, g.spec.title, g.createdAt, g.createdAt);
            this.insert(g, actor, 'create_graph');
        });
        return g;
    }
    insert(g, actor, action) {
        this.db
            .prepare('INSERT INTO revisions VALUES (?,?,?,?,?,?)')
            .run(g.spec.id, g.revision, timestamp(), actor, action, JSON.stringify(frame(g)));
    }
    get(id) {
        const row = this.db
            .prepare('SELECT revision,created,undo,redo,paused FROM graphs WHERE id=?')
            .get(id);
        if (!row)
            throw new Fault('GRAPH_NOT_FOUND', 'Unknown graphId');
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
    at(id, revision) {
        const row = this.db
            .prepare('SELECT frame FROM revisions WHERE graphId=? AND revision=?')
            .get(id, revision);
        if (!row)
            throw new Fault('INVALID_INPUT', 'Revision is outside retained history');
        return Frame.parse(JSON.parse(String(row.frame)));
    }
    history(id) {
        return this.db
            .prepare('SELECT revision,at,actor,action FROM revisions WHERE graphId=? ORDER BY revision DESC')
            .all(id);
    }
    pause(id, paused) {
        this.db.prepare('UPDATE graphs SET paused=? WHERE id=?').run(Number(paused), id);
    }
    // The database and filesystem cannot commit together. Record exactly which
    // files belong to the deleted graph before removing their snapshot rows.
    deleteGraph(id, expectedRevision) {
        this.transaction(() => {
            this.db
                .prepare(`INSERT INTO pending_snapshot_deletions(snapshotId,graphId)
        SELECT snapshotId,graphId FROM snapshots WHERE graphId=?`)
                .run(id);
            this.db.prepare('DELETE FROM snapshots WHERE graphId=?').run(id);
            this.db.prepare('DELETE FROM operations WHERE graphId=?').run(id);
            this.db.prepare('DELETE FROM revisions WHERE graphId=?').run(id);
            const removed = this.db
                .prepare('DELETE FROM graphs WHERE id=? AND revision=?')
                .run(id, expectedRevision);
            if (!removed.changes)
                throw new Fault('REVISION_CONFLICT', 'Graph changed before deletion');
        });
        try {
            return { cleanupPending: !this.cleanupSnapshots(id) };
        }
        catch {
            // The graph deletion is durable even if acknowledging cleanup fails.
            // The pending rows survive until the next startup.
            return { cleanupPending: true };
        }
    }
    cleanupSnapshots(graphId) {
        const pending = this.db
            .prepare('SELECT snapshotId FROM pending_snapshot_deletions WHERE ? IS NULL OR graphId=?')
            .all(graphId ?? null, graphId ?? null);
        if (!pending.length)
            return true;
        this.ensureSavesDir();
        const done = this.db.prepare('DELETE FROM pending_snapshot_deletions WHERE snapshotId=?');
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
                }
                catch (err) {
                    if (err.code !== 'ENOENT') {
                        complete = false;
                        continue;
                    }
                }
                done.run(id.data);
            }
        });
        return complete;
    }
    checkpoint(g) {
        this.db
            .prepare('UPDATE revisions SET frame=? WHERE graphId=? AND revision=?')
            .run(JSON.stringify(frame(g)), g.spec.id, g.revision);
    }
    next(g, f, action) {
        const undo = action === 'undo_graph' ? g.undo.slice(0, -1) : [...g.undo, g.revision].slice(-MAX_HISTORY);
        const redo = action === 'undo_graph'
            ? [...g.redo, g.revision]
            : action === 'redo_graph'
                ? g.redo.slice(0, -1)
                : [];
        return { ...g, ...frame(f), revision: g.revision + 1, undo, redo };
    }
    commit(g, actor, action, operation, result) {
        const id = g.spec.id;
        this.transaction(() => {
            this.insert(g, actor, action);
            const updated = this.db
                .prepare('UPDATE graphs SET title=?,revision=?,updated=?,undo=?,redo=? WHERE id=? AND revision=?')
                .run(g.spec.title, g.revision, timestamp(), JSON.stringify(g.undo), JSON.stringify(g.redo), id, g.revision - 1);
            if (!updated.changes)
                throw new Fault('REVISION_CONFLICT', 'Revision changed');
            this.db
                .prepare('DELETE FROM revisions WHERE graphId=? AND revision<? AND revision NOT IN (SELECT value FROM json_each(?))')
                .run(id, g.revision - MAX_HISTORY, JSON.stringify([...g.undo, ...g.redo]));
            if (operation && result)
                this.finish(operation, result);
        });
    }
    replay(op) {
        const r = this.db
            .prepare('SELECT hash,result FROM operations WHERE graphId=? AND actor=? AND key=?')
            .get(op.graphId, op.actor, op.key);
        if (!r)
            return;
        if (r.hash !== op.hash)
            throw new Fault('IDEMPOTENCY_CONFLICT', 'This key belongs to another request');
        if (!r.result)
            throw new Fault('EXECUTION_UNCERTAIN', 'A prior operation is unresolved');
        return JSON.parse(String(r.result));
    }
    begin(op) {
        this.db
            .prepare('INSERT INTO operations VALUES(?,?,?,?,NULL)')
            .run(op.graphId, op.actor, op.key, op.hash);
    }
    finish(op, result) {
        this.db
            .prepare('UPDATE operations SET result=? WHERE graphId=? AND actor=? AND key=?')
            .run(JSON.stringify(result), op.graphId, op.actor, op.key);
    }
    snapshots(id) {
        return this.db
            .prepare('SELECT snapshotId,label,at,revision FROM snapshots WHERE graphId=? ORDER BY at DESC')
            .all(id);
    }
    save(g, label) {
        this.ensureSavesDir();
        const snapshotId = randomUUID();
        const filePath = join(this.saves, snapshotId + '.desmos.json');
        const data = JSON.stringify(portable(g), null, 2) + '\n';
        if (Buffer.byteLength(data, 'utf8') > MAX_SNAPSHOT_BYTES)
            throw new Fault('PERSISTENCE_ERROR', 'Snapshot exceeds maximum allowed size');
        let fd;
        let created = false;
        try {
            this.transaction(() => {
                this.db
                    .prepare('INSERT INTO snapshots VALUES(?,?,?,?,?)')
                    .run(snapshotId, g.spec.id, label, timestamp(), g.revision);
                fd = openSync(filePath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | O_NOFOLLOW, 0o600);
                created = true;
                writeFileSync(fd, data, 'utf8');
                try {
                    fsyncSync(fd);
                }
                catch (err) {
                    if (errno(err) !== 'EINVAL' && errno(err) !== 'ENOTSUP')
                        throw err;
                }
                const openFd = fd;
                fd = undefined;
                closeSync(openFd);
            });
        }
        catch (err) {
            if (fd !== undefined) {
                const openFd = fd;
                fd = undefined;
                safely(() => closeSync(openFd));
            }
            if (created)
                safely(() => unlinkSync(filePath));
            throw err;
        }
        return snapshotId;
    }
    readSnapshot(snapshotId) {
        this.ensureSavesDir();
        const filePath = join(this.saves, snapshotId + '.desmos.json');
        const check = (stat) => {
            if (stat.isSymbolicLink())
                throw new Fault('PERSISTENCE_ERROR', 'Snapshot must not be a symbolic link');
            if (!stat.isFile())
                throw new Fault('PERSISTENCE_ERROR', 'Snapshot must be a regular file');
            if (stat.size > MAX_SNAPSHOT_BYTES)
                throw new Fault('PERSISTENCE_ERROR', 'Snapshot exceeds maximum allowed size');
        };
        let fd;
        try {
            check(lstatSync(filePath));
            fd = openSync(filePath, constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
            check(fstatSync(fd));
            const chunks = [];
            let total = 0;
            for (;;) {
                const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, MAX_SNAPSHOT_BYTES + 1 - total));
                const read = readSync(fd, chunk, 0, chunk.length, null);
                if (read === 0)
                    break;
                total += read;
                if (total > MAX_SNAPSHOT_BYTES)
                    throw new Fault('PERSISTENCE_ERROR', 'Snapshot exceeds maximum allowed size');
                chunks.push(chunk.subarray(0, read));
            }
            return Buffer.concat(chunks, total).toString('utf8');
        }
        catch (err) {
            if (err instanceof Fault)
                throw err;
            if (errno(err) === 'ELOOP')
                throw new Fault('PERSISTENCE_ERROR', 'Snapshot must not be a symbolic link');
            throw new Fault('PERSISTENCE_ERROR', 'Could not read snapshot file');
        }
        finally {
            if (fd !== undefined)
                closeSync(fd);
        }
    }
    load(snapshotId) {
        if (!z.uuid().safeParse(snapshotId).success ||
            !this.db.prepare('SELECT 1 FROM snapshots WHERE snapshotId=?').get(snapshotId))
            throw new Fault('INVALID_INPUT', 'Unknown snapshot');
        return unpack(JSON.parse(this.readSnapshot(snapshotId)));
    }
}
//# sourceMappingURL=store.js.map