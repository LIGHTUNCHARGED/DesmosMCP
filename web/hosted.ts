import { z } from 'zod/v4';
import {
  applyOperations,
  Bounds,
  ExpressionId,
  GraphExpression,
  GraphSpec,
  isPlainRecord,
  isScalarSliderLatex,
  LIMITS,
  Settings,
  Ticker,
  validateBatchSize,
  validateNativeState,
  type Operation,
} from '../src/domain.js';
import { Fault, type Frame } from '../src/protocol.js';
import { boundsEqual, deepEqual, normalizeIdentifier } from './helpers.js';

export const HOSTED_META_NAME = 'desmos-hosted';
export const DEFAULT_VIEWPORT_EPSILON = 1e-9;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const GREEK_COMMAND =
  '\\\\(?:alpha|beta|gamma|delta|epsilon|varepsilon|zeta|eta|theta|vartheta|iota|kappa|lambda|mu|nu|xi|omicron|rho|varrho|sigma|varsigma|upsilon|phi|varphi|chi|psi|omega|Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Upsilon|Phi|Psi|Omega)';
const SUBSCRIPT = '_(?:\\{[a-zA-Z0-9]+\\}|[a-zA-Z0-9])';
const SCALAR_LHS = `(?:(?:${GREEK_COMMAND}|[a-zA-Z])${SUBSCRIPT}|${GREEK_COMMAND}|\\\\(?:pi|tau)(?=${SUBSCRIPT})${SUBSCRIPT}|[a-df-wzA-Z])`;
const PLAIN_NUMBER = '[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?';
const SCI_LATEX =
  '([+-]?(?:\\d+\\.?\\d*|\\.\\d+))\\s*\\\\(?:cdot|times)\\s*10\\^\\{\\s*([+-]?\\d+)\\s*\\}';
const SCALAR_PARTS_RE = new RegExp(`^\\s*(${SCALAR_LHS})\\s*=\\s*(${PLAIN_NUMBER}|${SCI_LATEX})\\s*$`);

export const HostedSessionSchema = z.object({
  csrf: z
    .string()
    .min(1)
    .refine((value) => value.trim().length > 0 && !CONTROL_CHAR_RE.test(value), {
      message: 'Invalid session token',
    }),
  apiKey: z
    .string()
    .min(1)
    .refine((value) => value.trim().length > 0, {
      message: 'Missing API key',
    }),
});

export type HostedSession = {
  csrf: string;
  apiKey: string;
};

export interface HostedGraphSnapshot {
  graphId: string;
  revision: number;
  title: string;
  paused: boolean;
  live: boolean;
  spec: GraphSpec;
  nativeState: Record<string, unknown> | null;
  analysis: Frame['analysis'];
}

export interface HostedConflict {
  baseRevision: number;
  latestRevision: number | null;
  message: string;
  canRebase: boolean;
  overlappingIds: string[];
  serverChanges: string[];
  draftChanges: string[];
  latestSnapshot?: HostedGraphSnapshot;
  rebasedSpec?: GraphSpec;
  rebaseOps?: Operation[];
  reason?: string;
}

export interface HostedReplicaState {
  enabled: boolean;
  dirty: boolean;
  hasPlaybackPreview: boolean;
  previewPlaying: boolean;
  hasPlayableContent: boolean;
  committedPlaying: boolean;
  saving: boolean;
  refreshing: boolean;
  sessionExpired: boolean;
  pendingOpsCount: number;
  unsupported: string[];
  conflict: HostedConflict | null;
  lastSyncedAt: string | null;
}

export interface DiffSummary {
  added: string[];
  updated: string[];
  removed: string[];
  viewportChanged: boolean;
  settingsChanged: string[];
  tickerChanged: boolean;
}

export interface SemanticDiffResult {
  operations: Operation[];
  unsupported: string[];
  hasChanges: boolean;
  hasUnsupported: boolean;
  summary: DiffSummary;
}

export interface SemanticDiffOptions {
  /** Include playing booleans on sliders/ticker; defaults to false so preview playback stays local. */
  includePlaybackState?: boolean;
  viewportEpsilon?: number;
}

export interface RebaseSafetyResult {
  canRebase: boolean;
  overlappingIds: string[];
  serverChanges: string[];
  draftChanges: string[];
  reason?: string;
  rebasedSpec?: GraphSpec;
}

export class ApiFault extends Fault {
  constructor(
    code: string,
    message: string,
    readonly status?: number,
    readonly payload?: Record<string, unknown>,
  ) {
    super(code, message);
    this.name = 'ApiFault';
  }
}

export function isHostedMode(
  doc: Pick<Document, 'querySelector'> | null | undefined = typeof document !== 'undefined'
    ? document
    : undefined,
): boolean {
  if (!doc || typeof doc.querySelector !== 'function') return false;
  const meta = doc.querySelector(`meta[name="${HOSTED_META_NAME}"]`);
  return meta?.getAttribute('content')?.trim() === 'true';
}

export function parseHostedSession(raw: unknown): HostedSession {
  const parsed = HostedSessionSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiFault('SESSION_EXPIRED', 'Hosted session response was invalid. Sign in again.');
  }
  return { csrf: parsed.data.csrf, apiKey: parsed.data.apiKey };
}

export function buildHostedHeaders(csrf: string, includeJsonContentType = true): Record<string, string> {
  if (typeof csrf !== 'string' || csrf.trim().length === 0 || CONTROL_CHAR_RE.test(csrf)) {
    throw new ApiFault('SESSION_EXPIRED', 'Missing CSRF session token. Sign in again.');
  }
  const headers: Record<string, string> = {
    'X-Desmos-Workspace': '1',
    'X-CSRF-Token': csrf,
  };
  if (includeJsonContentType) {
    headers['Content-Type'] = 'application/json';
  }
  return headers;
}

export function isAuthError(err: unknown): boolean {
  if (err instanceof ApiFault) {
    return err.status === 401 || err.code === 'SESSION_EXPIRED';
  }
  return err instanceof Fault && err.code === 'SESSION_EXPIRED';
}

export function extractConflictRevision(err: unknown): number | null {
  if (!(err instanceof ApiFault) || !err.payload) return null;
  const candidate = err.payload.currentRevision ?? err.payload.revision;
  if (typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 0) {
    return candidate;
  }
  return null;
}

export function formatHostedSaveError(err: unknown): string {
  if (isAuthError(err)) {
    return 'Your session has expired. Sign in again to save your changes.';
  }
  if (err instanceof ApiFault) {
    if (err.code === 'REVISION_CONFLICT') {
      const rev = extractConflictRevision(err);
      return rev !== null
        ? `Conflict: the graph moved to revision r${rev}. Your draft was kept.`
        : 'Conflict: the graph changed on the server. Your draft was kept.';
    }
    if (err.code === 'EXECUTION_UNCERTAIN' || err.code === 'BRIDGE_TIMEOUT') {
      return 'Save outcome is uncertain. Refresh to inspect the latest revision before retrying.';
    }
    if (err.payload?.status === 'rolled_back' && Array.isArray(err.payload.diagnostics)) {
      const items = err.payload.diagnostics
        .filter((d): d is { id?: unknown; message?: unknown } => typeof d === 'object' && d !== null)
        .slice(0, 3)
        .map((d) => {
          const id = typeof d.id === 'string' && d.id ? `${d.id}: ` : '';
          const msg = typeof d.message === 'string' && d.message ? d.message : 'Expression error';
          return `${id}${msg}`;
        });
      if (items.length > 0) {
        return `Save rolled back due to expression errors: ${items.join(' · ')}`;
      }
    }
  }
  if (err instanceof Error && err.message.trim()) {
    return err.message;
  }
  return 'Could not save changes.';
}

export function safeSameOriginPath(url: unknown, origin: string, fallback = '/'): string {
  if (typeof url === 'string' && url.trim() && !CONTROL_CHAR_RE.test(url)) {
    try {
      const resolved = new URL(url, origin);
      if (resolved.origin === origin) {
        return resolved.pathname + resolved.search + resolved.hash;
      }
    } catch {
      // Fall back to safe relative path.
    }
  }
  return fallback;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function sanitizeAnalysis(raw: unknown): Frame['analysis'] {
  if (!isPlainRecord(raw)) return {};
  const out: Frame['analysis'] = {};
  for (const [id, entry] of Object.entries(raw)) {
    if (!isPlainRecord(entry) || typeof entry.isError !== 'boolean') continue;
    out[id] = {
      isError: entry.isError,
      ...(typeof entry.errorMessage === 'string'
        ? { errorMessage: entry.errorMessage.slice(0, 4096) }
        : {}),
      ...(typeof entry.isGraphable === 'boolean' ? { isGraphable: entry.isGraphable } : {}),
    };
  }
  return out;
}

function checkResponseOk(res: Record<string, unknown>, label: string): void {
  if (res.status === 'error' || res.status === 'rolled_back') {
    throw new ApiFault(
      typeof res.code === 'string' && res.code ? res.code : 'REQUEST_FAILED',
      typeof res.message === 'string' && res.message ? res.message : `Failed to load ${label}.`,
      undefined,
      res,
    );
  }
}

export function parseHostedSnapshot(
  expectedGraphId: string,
  graphRes: Record<string, unknown>,
  stateRes: Record<string, unknown>,
): HostedGraphSnapshot {
  if (!ExpressionId.safeParse(expectedGraphId).success) {
    throw new ApiFault('INVALID_INPUT', 'Invalid graph ID.');
  }
  checkResponseOk(graphRes, 'graph');
  checkResponseOk(stateRes, 'graph state');

  if (graphRes.graphId !== expectedGraphId || stateRes.graphId !== expectedGraphId) {
    throw new ApiFault('INVALID_INPUT', 'Server returned a different graph ID than requested.');
  }
  if (!isNonNegativeInt(graphRes.revision) || !isNonNegativeInt(stateRes.revision)) {
    throw new ApiFault('INVALID_INPUT', 'Server returned an invalid graph revision.');
  }
  if (graphRes.revision !== stateRes.revision) {
    throw new ApiFault(
      'REVISION_CONFLICT',
      `Graph changed while loading (r${graphRes.revision} vs r${stateRes.revision}). Refresh to load a consistent revision.`,
      undefined,
      { currentRevision: Math.max(graphRes.revision, stateRes.revision) },
    );
  }

  const parsedSpec = GraphSpec.safeParse(graphRes.spec);
  if (!parsedSpec.success) {
    throw new ApiFault('INVALID_INPUT', 'Server returned an invalid graph specification.');
  }
  if (parsedSpec.data.id !== expectedGraphId) {
    throw new ApiFault('INVALID_INPUT', 'Graph specification ID does not match requested graph.');
  }

  const rawNative = stateRes.nativeState === undefined ? null : stateRes.nativeState;
  const nativeError = validateNativeState(rawNative);
  if (nativeError !== null) {
    throw new ApiFault('INVALID_INPUT', `Server returned invalid native state: ${nativeError}`);
  }

  return {
    graphId: expectedGraphId,
    revision: graphRes.revision,
    title: parsedSpec.data.title,
    paused: graphRes.paused === true,
    live: graphRes.live === true,
    spec: parsedSpec.data,
    nativeState: rawNative === null ? null : (rawNative as Record<string, unknown>),
    analysis: sanitizeAnalysis(graphRes.expressionAnalysis),
  };
}

/**
 * Prepares a replica copy of an authoritative GraphSpec. Defaults to paused on
 * initial load/refresh so unattended cloud animations do not run silently.
 * When any math expression itself carries `playing: true`, callers should skip
 * passing the opaque nativeState so Desmos does not auto-play it either.
 */
export function toReplicaPreviewSpec(
  spec: GraphSpec,
  previewPlaying: boolean,
): {
  spec: GraphSpec;
  hasPlayableContent: boolean;
  committedPlaying: boolean;
  useNativeState: boolean;
} {
  const cloned = structuredClone(spec);
  let hasSliderPlaying = false;
  let hasCustomPlayback = false;
  const hasTicker = cloned.ticker !== undefined;

  for (const expr of cloned.expressions) {
    if (expr.type !== 'expression') continue;
    if (expr.playing === true) {
      hasSliderPlaying = true;
      if (!previewPlaying) {
        expr.playing = false;
      }
    }
    if (expr.animationMode !== undefined || expr.animationSpeed !== undefined) {
      hasCustomPlayback = true;
    }
  }

  const committedPlaying = Boolean(cloned.ticker?.playing) || hasSliderPlaying;
  if (cloned.ticker && !previewPlaying && cloned.ticker.playing) {
    cloned.ticker = { ...cloned.ticker, playing: false };
  }

  return {
    spec: cloned,
    hasPlayableContent: hasTicker || hasSliderPlaying || hasCustomPlayback,
    committedPlaying,
    useNativeState: previewPlaying || !hasSliderPlaying,
  };
}

function parseScalarSliderAssignment(latex: string): { lhs: string; value: number } | null {
  if (!isScalarSliderLatex(latex)) return null;
  const match = SCALAR_PARTS_RE.exec(latex);
  if (!match) return null;
  const lhs = normalizeIdentifier(match[1]);
  const num = match[3] !== undefined ? Number(`${match[3]}e${match[4]}`) : Number(match[2]);
  if (!Number.isFinite(num)) return null;
  return { lhs, value: Object.is(num, -0) ? 0 : num };
}

function checkExpressionSupport(expr: GraphExpression): string | null {
  if (expr.type === 'folder') {
    if (expr.collapsed || expr.hidden) {
      return `Expression "${expr.id}": collapsed or hidden folders are not supported.`;
    }
    return null;
  }
  if (expr.readonly !== undefined) {
    return `Expression "${expr.id}": readonly is not supported.`;
  }
  if (expr.type !== 'expression' && expr.hidden !== undefined) {
    return `Expression "${expr.id}": hidden is not supported on ${expr.type} items.`;
  }
  return null;
}

function normalizeExpressionForCompare(
  expr: GraphExpression,
  includePlaybackState: boolean,
): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(expr)) {
    if (value === undefined) continue;
    if (!includePlaybackState && expr.type === 'expression' && key === 'playing') continue;
    copy[key] = value;
  }
  return copy;
}

function stripPlayingForAdd(expr: GraphExpression, includePlaybackState: boolean): GraphExpression {
  if (!includePlaybackState && expr.type === 'expression' && expr.playing === true) {
    return { ...expr, playing: false };
  }
  return structuredClone(expr);
}

function diffExpression(
  baseExpr: GraphExpression,
  draftExpr: GraphExpression,
  includePlaybackState: boolean,
): Operation | null {
  const baseNorm = normalizeExpressionForCompare(baseExpr, includePlaybackState);
  const draftNorm = normalizeExpressionForCompare(draftExpr, includePlaybackState);
  if (deepEqual(baseNorm, draftNorm)) return null;

  // Type change or removed optional field requires full replacement via upsert_expression.
  const removedOptionalField = Object.keys(baseNorm).some((key) => !(key in draftNorm));
  if (baseExpr.type !== draftExpr.type || removedOptionalField) {
    const replacement = structuredClone(draftExpr);
    if (!includePlaybackState && baseExpr.type === 'expression' && replacement.type === 'expression') {
      if (baseExpr.playing !== undefined) replacement.playing = baseExpr.playing;
      else delete replacement.playing;
    }
    return { op: 'upsert_expression', expression: replacement };
  }

  const changedEntries: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(draftNorm)) {
    if (key === 'id' || key === 'type') continue;
    if (!deepEqual(baseNorm[key], value)) {
      changedEntries[key] = structuredClone(value);
    }
  }
  const changedKeys = Object.keys(changedEntries);
  if (changedKeys.length === 0) return null;

  if (draftExpr.type === 'expression' && baseExpr.type === 'expression' && changedKeys.length === 1) {
    if (changedKeys[0] === 'latex') {
      const oldScalar = parseScalarSliderAssignment(baseExpr.latex);
      const newScalar = parseScalarSliderAssignment(draftExpr.latex);
      if (oldScalar && newScalar && oldScalar.lhs === newScalar.lhs) {
        return { op: 'set_slider', expressionId: draftExpr.id, value: newScalar.value };
      }
    }
    if (changedKeys[0] === 'color' && draftExpr.color !== undefined) {
      return { op: 'set_color', expressionId: draftExpr.id, color: draftExpr.color };
    }
  }

  return {
    op: 'update_expression',
    expressionId: draftExpr.id,
    patch: changedEntries as Extract<Operation, { op: 'update_expression' }>['patch'],
  };
}

function emptySummary(): DiffSummary {
  return {
    added: [],
    updated: [],
    removed: [],
    viewportChanged: false,
    settingsChanged: [],
    tickerChanged: false,
  };
}

/**
 * Computes a validated, minimal semantic `batch_mutate` operation list between
 * two GraphSpec snapshots without touching opaque nativeState. Rejects
 * unsupported edits (metadata/title changes, removed tickers or settings keys,
 * unsupported capabilities, invalid schemas, or batches exceeding domain limits).
 */
export function buildSemanticDiff(
  baseSpec: GraphSpec,
  draftSpec: GraphSpec,
  options: SemanticDiffOptions = {},
): SemanticDiffResult {
  const includePlaybackState = options.includePlaybackState === true;
  const viewportEpsilon = options.viewportEpsilon ?? DEFAULT_VIEWPORT_EPSILON;
  const unsupported: string[] = [];
  const summary = emptySummary();

  if (baseSpec.id !== draftSpec.id) {
    return {
      operations: [],
      unsupported: ['Draft graph ID does not match the committed graph.'],
      hasChanges: false,
      hasUnsupported: true,
      summary,
    };
  }
  if (baseSpec.calculatorType !== draftSpec.calculatorType) {
    unsupported.push('Changing calculator type is not supported.');
  }
  if (baseSpec.title !== draftSpec.title) {
    unsupported.push('Editing graph title is not supported through batch_mutate.');
  }
  if (baseSpec.description !== draftSpec.description) {
    unsupported.push('Editing graph description is not supported through batch_mutate.');
  }
  if (!deepEqual(baseSpec.metadata, draftSpec.metadata)) {
    unsupported.push('Editing graph metadata is not supported through batch_mutate.');
  }
  if (draftSpec.expressions.length > LIMITS.maxExpressions) {
    unsupported.push(`Graph exceeds maximum of ${LIMITS.maxExpressions} expressions.`);
  }

  const baseById = new Map<string, GraphExpression>();
  for (const expr of baseSpec.expressions) baseById.set(expr.id, expr);

  const draftById = new Map<string, GraphExpression>();
  for (const expr of draftSpec.expressions) {
    if (draftById.has(expr.id)) {
      unsupported.push(`Duplicate expression ID "${expr.id}".`);
      continue;
    }
    draftById.set(expr.id, expr);
  }

  const addFolderOps: Operation[] = [];
  const addOtherOps: Operation[] = [];
  const updateOps: Operation[] = [];
  const removeOtherOps: Operation[] = [];
  const removeFolderOps: Operation[] = [];

  for (const draftExpr of draftSpec.expressions) {
    const parsedExpr = GraphExpression.safeParse(draftExpr);
    if (!parsedExpr.success) {
      unsupported.push(`Expression "${draftExpr.id}" is invalid and cannot be saved.`);
      continue;
    }
    const validDraft = parsedExpr.data;
    const baseExpr = baseById.get(validDraft.id);

    if (!baseExpr) {
      const capError = checkExpressionSupport(validDraft);
      if (capError) {
        unsupported.push(capError);
        continue;
      }
      const exprToAdd = stripPlayingForAdd(validDraft, includePlaybackState);
      const op: Operation = { op: 'add_expression', expression: exprToAdd };
      if (validDraft.type === 'folder') addFolderOps.push(op);
      else addOtherOps.push(op);
      summary.added.push(validDraft.id);
      continue;
    }

    const op = diffExpression(baseExpr, validDraft, includePlaybackState);
    if (!op) continue;
    const capError = checkExpressionSupport(validDraft);
    if (capError) {
      unsupported.push(capError);
      continue;
    }
    updateOps.push(op);
    summary.updated.push(validDraft.id);
  }

  for (const baseExpr of baseSpec.expressions) {
    if (draftById.has(baseExpr.id)) continue;
    const op: Operation = { op: 'remove_expression', expressionId: baseExpr.id };
    if (baseExpr.type === 'folder') removeFolderOps.push(op);
    else removeOtherOps.push(op);
    summary.removed.push(baseExpr.id);
  }

  const tailOps: Operation[] = [];

  const parsedViewport = Bounds.safeParse(draftSpec.viewport);
  if (!parsedViewport.success) {
    unsupported.push('Viewport bounds are invalid.');
  } else if (!boundsEqual(baseSpec.viewport, parsedViewport.data, viewportEpsilon)) {
    tailOps.push({ op: 'set_viewport', bounds: { ...parsedViewport.data } });
    summary.viewportChanged = true;
  }

  const parsedSettings = Settings.safeParse(draftSpec.settings);
  if (!parsedSettings.success) {
    unsupported.push('Graph settings are invalid.');
  } else {
    const baseSettings = baseSpec.settings as Record<string, unknown>;
    const draftSettings = parsedSettings.data as Record<string, unknown>;
    const settingsPatch: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(baseSettings)) {
      if (value !== undefined && draftSettings[key] === undefined) {
        unsupported.push(`Removing setting "${key}" is not supported through batch_mutate.`);
      }
    }
    for (const [key, value] of Object.entries(draftSettings)) {
      if (value === undefined) continue;
      if (!deepEqual(baseSettings[key], value)) {
        if (key === 'squareAxes') {
          unsupported.push('settings.squareAxes is not supported by the embedded API.');
          continue;
        }
        settingsPatch[key] = value;
        summary.settingsChanged.push(key);
      }
    }
    if (Object.keys(settingsPatch).length > 0) {
      tailOps.push({
        op: 'update_settings',
        settings: settingsPatch as Extract<Operation, { op: 'update_settings' }>['settings'],
      });
    }
  }

  if (baseSpec.ticker !== undefined && draftSpec.ticker === undefined) {
    unsupported.push('Removing the ticker is not supported through batch_mutate.');
  } else if (draftSpec.ticker !== undefined) {
    const parsedTicker = Ticker.safeParse(draftSpec.ticker);
    if (!parsedTicker.success) {
      unsupported.push('Ticker configuration is invalid.');
    } else {
      const baseTicker = baseSpec.ticker;
      const draftTicker = parsedTicker.data;
      const nonPlayingChanged =
        !baseTicker ||
        baseTicker.handlerLatex !== draftTicker.handlerLatex ||
        baseTicker.minStepLatex !== draftTicker.minStepLatex ||
        baseTicker.open !== draftTicker.open;
      const playingChanged =
        includePlaybackState && (!baseTicker || baseTicker.playing !== draftTicker.playing);

      if (nonPlayingChanged || playingChanged) {
        tailOps.push({
          op: 'configure_ticker',
          ticker: {
            handlerLatex: draftTicker.handlerLatex,
            minStepLatex: draftTicker.minStepLatex,
            open: draftTicker.open,
            playing: includePlaybackState ? draftTicker.playing : (baseTicker?.playing ?? false),
          },
        });
        summary.tickerChanged = true;
      }
    }
  }

  const operations: Operation[] = [
    ...addFolderOps,
    ...addOtherOps,
    ...updateOps,
    ...removeOtherOps,
    ...removeFolderOps,
    ...tailOps,
  ];

  if (operations.length > LIMITS.maxOperationsPerBatch) {
    unsupported.push(
      `Too many changes (${operations.length}); save at most ${LIMITS.maxOperationsPerBatch} operations at once.`,
    );
  }
  if (operations.length > 0) {
    const batchError = validateBatchSize(operations);
    if (batchError !== null) {
      unsupported.push(batchError);
    } else if (unsupported.length === 0) {
      try {
        applyOperations(baseSpec, operations);
      } catch (err) {
        unsupported.push(err instanceof Error ? err.message : 'Proposed changes are invalid.');
      }
    }
  }

  return {
    operations,
    unsupported,
    hasChanges: operations.length > 0,
    hasUnsupported: unsupported.length > 0,
    summary,
  };
}

function describeSummaryChanges(summary: DiffSummary): string[] {
  const items: string[] = [];
  if (summary.added.length > 0) items.push(`Added: ${summary.added.join(', ')}`);
  if (summary.updated.length > 0) items.push(`Updated: ${summary.updated.join(', ')}`);
  if (summary.removed.length > 0) items.push(`Removed: ${summary.removed.join(', ')}`);
  if (summary.viewportChanged) items.push('Viewport bounds');
  if (summary.settingsChanged.length > 0) items.push(`Settings: ${summary.settingsChanged.join(', ')}`);
  if (summary.tickerChanged) items.push('Ticker');
  return items;
}

function collectDraftTargets(ops: Operation[]): {
  expressionIds: Set<string>;
  viewport: boolean;
  settingsKeys: Set<string>;
  ticker: boolean;
} {
  const expressionIds = new Set<string>();
  const settingsKeys = new Set<string>();
  let viewport = false;
  let ticker = false;

  for (const op of ops) {
    switch (op.op) {
      case 'add_expression':
      case 'upsert_expression':
        expressionIds.add(op.expression.id);
        if (op.expression.type !== 'folder' && op.expression.folderId) {
          expressionIds.add(op.expression.folderId);
        }
        break;
      case 'set_expression':
        expressionIds.add(op.id);
        if (op.folderId) expressionIds.add(op.folderId);
        break;
      case 'update_expression':
        expressionIds.add(op.expressionId);
        if (op.patch.folderId) expressionIds.add(op.patch.folderId);
        break;
      case 'remove_expression':
      case 'set_slider':
      case 'set_color':
        expressionIds.add(op.expressionId);
        break;
      case 'set_viewport':
        viewport = true;
        break;
      case 'update_settings':
        for (const key of Object.keys(op.settings)) settingsKeys.add(key);
        break;
      case 'configure_ticker':
        ticker = true;
        break;
    }
  }
  return { expressionIds, viewport, settingsKeys, ticker };
}

/**
 * Checks whether a user's semantic draft operations can be rebased cleanly onto
 * a newer authoritative server spec without overlapping server edits.
 * Never performs automatic saves; callers present the rebased draft for review.
 */
export function checkRebaseSafety(
  baseSpec: GraphSpec,
  latestSpec: GraphSpec,
  draftOps: Operation[],
): RebaseSafetyResult {
  if (baseSpec.id !== latestSpec.id) {
    return {
      canRebase: false,
      overlappingIds: [],
      serverChanges: [],
      draftChanges: [],
      reason: 'Latest graph ID does not match the draft graph.',
    };
  }
  const serverDiff = buildSemanticDiff(baseSpec, latestSpec, { includePlaybackState: true });
  const serverChanges = describeSummaryChanges(serverDiff.summary);
  const serverSettingsChanged = new Set(serverDiff.summary.settingsChanged);
  const baseSettings = baseSpec.settings as Record<string, unknown>;
  const latestSettings = latestSpec.settings as Record<string, unknown>;
  for (const [key, value] of Object.entries(baseSettings)) {
    if (value !== undefined && latestSettings[key] === undefined) {
      serverSettingsChanged.add(key);
      if (!serverDiff.summary.settingsChanged.includes(key)) {
        serverChanges.push(`Settings removed: ${key}`);
      }
    }
  }
  const serverTickerRemoved = baseSpec.ticker !== undefined && latestSpec.ticker === undefined;
  const serverTickerTouched = serverDiff.summary.tickerChanged || serverTickerRemoved;
  if (serverTickerRemoved) serverChanges.push('Ticker removed');

  const draftSummary = emptySummary();

  const targets = collectDraftTargets(draftOps);
  for (const op of draftOps) {
    if (op.op === 'add_expression') draftSummary.added.push(op.expression.id);
    else if (op.op === 'remove_expression') draftSummary.removed.push(op.expressionId);
    else if (op.op === 'set_viewport') draftSummary.viewportChanged = true;
    else if (op.op === 'update_settings') {
      draftSummary.settingsChanged.push(...Object.keys(op.settings));
    } else if (op.op === 'configure_ticker') draftSummary.tickerChanged = true;
    else if (op.op === 'set_expression') draftSummary.updated.push(op.id);
    else if (op.op === 'upsert_expression') draftSummary.updated.push(op.expression.id);
    else draftSummary.updated.push(op.expressionId);
  }
  const draftChanges = describeSummaryChanges(draftSummary);

  const overlappingIds: string[] = [];
  const serverExprIds = new Set([
    ...serverDiff.summary.added,
    ...serverDiff.summary.updated,
    ...serverDiff.summary.removed,
  ]);

  // Also protect folders referenced by server-added/updated expressions from concurrent removal.
  for (const expr of latestSpec.expressions) {
    if (serverExprIds.has(expr.id) && expr.type !== 'folder' && expr.folderId) {
      serverExprIds.add(expr.folderId);
    }
  }
  for (const expr of baseSpec.expressions) {
    if (serverExprIds.has(expr.id) && expr.type !== 'folder' && expr.folderId) {
      serverExprIds.add(expr.folderId);
    }
  }

  for (const id of targets.expressionIds) {
    if (serverExprIds.has(id)) overlappingIds.push(id);
  }
  if (targets.viewport && serverDiff.summary.viewportChanged) {
    overlappingIds.push('viewport');
  }
  for (const key of targets.settingsKeys) {
    if (serverSettingsChanged.has(key)) {
      overlappingIds.push(`settings.${key}`);
    }
  }
  if (targets.ticker && serverTickerTouched) {
    overlappingIds.push('ticker');
  }

  if (overlappingIds.length > 0) {
    return {
      canRebase: false,
      overlappingIds,
      serverChanges,
      draftChanges,
      reason: `Both you and the server changed: ${overlappingIds.join(', ')}.`,
    };
  }

  try {
    const rebasedSpec = applyOperations(latestSpec, draftOps);
    return {
      canRebase: true,
      overlappingIds: [],
      serverChanges,
      draftChanges,
      rebasedSpec,
    };
  } catch (err) {
    return {
      canRebase: false,
      overlappingIds: [],
      serverChanges,
      draftChanges,
      reason: err instanceof Error ? err.message : 'Draft cannot be applied cleanly to latest revision.',
    };
  }
}

export function createInitialHostedReplicaState(enabled: boolean): HostedReplicaState {
  return {
    enabled,
    dirty: false,
    hasPlaybackPreview: false,
    previewPlaying: false,
    hasPlayableContent: false,
    committedPlaying: false,
    saving: false,
    refreshing: false,
    sessionExpired: false,
    pendingOpsCount: 0,
    unsupported: [],
    conflict: null,
    lastSyncedAt: null,
  };
}
