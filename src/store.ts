import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
export type Result = Record<string, unknown>;
type Op = { graphId: string; actor: string; key: string; hash: string };
const MAX_HISTORY = 100;
const timestamp = () => new Date().toISOString();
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

// Only the workspace daemon opens this database. Checkpoints and idempotency results
// are committed together so a lost response can be replayed after a restart.
export class Store {
  private db: DatabaseSync;
  private saves: string;
  constructor(dir: string) {
    this.saves = join(dir, 'graphs');
    mkdirSync(this.saves, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, 'graphs.sqlite'));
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
    else if (version !== 1) throw new Fault('PERSISTENCE_ERROR', 'Unsupported database version');
    this.db.prepare('UPDATE operations SET result=? WHERE result IS NULL').run(
      JSON.stringify({
        status: 'error',
        code: 'EXECUTION_UNCERTAIN',
        message:
          'Daemon stopped during execution. Inspect the graph and recovery snapshots before retrying.',
      }),
    );
  }
  close() {
    this.db.close();
  }
  private transaction(run: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      run();
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
  list() {
    return this.db
      .prepare(
        'SELECT id AS graphId,title,revision,updated AS updatedAt FROM graphs ORDER BY updated DESC',
      )
      .all() as { graphId: string; title: string; revision: number; updatedAt: string }[];
  }
  create(f: Frame, actor: string): Graph {
    const g = { ...f, revision: 0, createdAt: timestamp(), undo: [], redo: [], paused: false };
    this.transaction(() => {
      this.db
        .prepare("INSERT INTO graphs VALUES(?,?,0,?,?,'[]','[]',0)")
        .run(g.spec.id, g.spec.title, g.createdAt, g.createdAt);
      this.insert(g, actor, 'create_graph');
    });
    return g;
  }
  private insert(g: Graph, actor: string, action: string) {
    this.db
      .prepare('INSERT INTO revisions VALUES (?,?,?,?,?,?)')
      .run(g.spec.id, g.revision, timestamp(), actor, action, JSON.stringify(frame(g)));
  }
  get(id: string): Graph {
    const row = this.db
      .prepare('SELECT revision,created,undo,redo,paused FROM graphs WHERE id=?')
      .get(id);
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
    const row = this.db
      .prepare('SELECT frame FROM revisions WHERE graphId=? AND revision=?')
      .get(id, revision);
    if (!row) throw new Fault('INVALID_INPUT', 'Revision is outside retained history');
    return Frame.parse(JSON.parse(String(row.frame)));
  }
  history(id: string) {
    return this.db
      .prepare('SELECT revision,at,actor,action FROM revisions WHERE graphId=? ORDER BY revision DESC')
      .all(id);
  }
  pause(id: string, paused: boolean) {
    this.db.prepare('UPDATE graphs SET paused=? WHERE id=?').run(Number(paused), id);
  }
  checkpoint(g: Graph) {
    this.db
      .prepare('UPDATE revisions SET frame=? WHERE graphId=? AND revision=?')
      .run(JSON.stringify(frame(g)), g.spec.id, g.revision);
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
    this.transaction(() => {
      this.insert(g, actor, action);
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
        .run(id, g.revision - MAX_HISTORY, JSON.stringify([...g.undo, ...g.redo]));
      if (operation && result) this.finish(operation, result);
    });
  }
  replay(op: Op): Result | undefined {
    const r = this.db
      .prepare('SELECT hash,result FROM operations WHERE graphId=? AND actor=? AND key=?')
      .get(op.graphId, op.actor, op.key);
    if (!r) return;
    if (r.hash !== op.hash)
      throw new Fault('IDEMPOTENCY_CONFLICT', 'This key belongs to another request');
    if (!r.result) throw new Fault('EXECUTION_UNCERTAIN', 'A prior operation is unresolved');
    return JSON.parse(String(r.result));
  }
  begin(op: Op) {
    this.db
      .prepare('INSERT INTO operations VALUES(?,?,?,?,NULL)')
      .run(op.graphId, op.actor, op.key, op.hash);
  }
  finish(op: Op, result: Result) {
    this.db
      .prepare('UPDATE operations SET result=? WHERE graphId=? AND actor=? AND key=?')
      .run(JSON.stringify(result), op.graphId, op.actor, op.key);
  }
  snapshots(id: string) {
    return this.db
      .prepare('SELECT snapshotId,label,at,revision FROM snapshots WHERE graphId=? ORDER BY at DESC')
      .all(id);
  }
  save(g: Graph, label: string) {
    const snapshotId = randomUUID();
    writeFileSync(
      join(this.saves, snapshotId + '.desmos.json'),
      JSON.stringify(portable(g), null, 2) + '\n',
      { flag: 'wx', mode: 0o600 },
    );
    this.db
      .prepare('INSERT INTO snapshots VALUES(?,?,?,?,?)')
      .run(snapshotId, g.spec.id, label, timestamp(), g.revision);
    return snapshotId;
  }
  load(snapshotId: string) {
    if (
      !z.uuid().safeParse(snapshotId).success ||
      !this.db.prepare('SELECT 1 FROM snapshots WHERE snapshotId=?').get(snapshotId)
    )
      throw new Fault('INVALID_INPUT', 'Unknown snapshot');
    return unpack(JSON.parse(readFileSync(join(this.saves, snapshotId + '.desmos.json'), 'utf8')));
  }
}
