import { createCalculator, type Calculator } from './calculator.js';
import { canonicalJson, type GraphSpec, type Operation, type Ticker } from '../src/domain.js';
import {
  capabilities,
  Command,
  errors,
  Fault,
  Frame,
  MAX_BYTES,
  Outgoing,
  Reply,
  VERSION,
} from '../src/protocol.js';
import {
  ApiFault,
  buildHostedHeaders,
  buildSemanticDiff,
  checkRebaseSafety,
  createInitialHostedReplicaState,
  extractConflictRevision,
  formatHostedSaveError,
  isAuthError,
  isHostedMode,
  parseHostedSession,
  parseHostedSnapshot,
  safeSameOriginPath,
  toReplicaPreviewSpec,
  type HostedConflict,
  type HostedGraphSnapshot,
  type HostedReplicaState,
  type HostedSession,
} from './hosted.js';

export type Summary = { graphId: string; title: string; revision: number; live: boolean };
export type View = {
  status: string;
  revision: number;
  graphId: string;
  title: string;
  paused: boolean;
  ready: boolean;
  live?: boolean;
  ticker?: Ticker;
  error?: string;
  activity: { at: string; action: string; status: string; actor: string }[];
  hosted?: HostedReplicaState;
};

export interface HostedMountHandle {
  destroy(): void;
  refresh(options?: { forceDiscardDraft?: boolean }): Promise<void>;
  saveChanges(): Promise<boolean>;
  discardDraft(): Promise<void>;
  setPreviewPlaying(playing: boolean): Promise<void>;
  resolveConflictDiscard(): Promise<void>;
  resolveConflictRebase(): Promise<void>;
  dismissConflict(): void;
  togglePause(paused: boolean): Promise<void>;
  applyServerAction(action: () => Promise<Record<string, unknown>>, label: string): Promise<boolean>;
}

const PAIR_TIMEOUT_MS = 10_000;
const API_TIMEOUT_MS = 30_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const SESSION_TIMEOUT_MS = 10_000;
const DRAFT_DEBOUNCE_MS = 150;
const PREVIEW_DIFF_THROTTLE_MS = 250;

let hostedSession: HostedSession | null = null;
let hostedSessionFlight: Promise<HostedSession> | null = null;
const sessionExpiredListeners = new Set<() => void>();

export function onSessionExpired(listener: () => void): () => void {
  sessionExpiredListeners.add(listener);
  return () => {
    sessionExpiredListeners.delete(listener);
  };
}

function notifySessionExpired(): void {
  hostedSession = null;
  hostedSessionFlight = null;
  for (const listener of Array.from(sessionExpiredListeners)) {
    try {
      listener();
    } catch {
      // Ignore listener errors.
    }
  }
}

export function clearHostedSession(): void {
  hostedSession = null;
  hostedSessionFlight = null;
}

async function fetchWithTimeout(
  path: string,
  init: RequestInit,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) controller.abort();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(path, { ...init, signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted) {
      throw new ApiFault('BRIDGE_TIMEOUT', signal?.aborted ? 'Request cancelled' : 'Request timed out');
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function getHostedSession(signal?: AbortSignal): Promise<HostedSession> {
  if (hostedSession) return hostedSession;
  if (hostedSessionFlight) return hostedSessionFlight;
  const flight = (async () => {
    const response = await fetchWithTimeout(
      '/api/session',
      {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      },
      SESSION_TIMEOUT_MS,
      signal,
    );
    if (response.status === 401 || response.status === 403) {
      notifySessionExpired();
      throw new ApiFault(
        'SESSION_EXPIRED',
        'Your session has expired. Sign in again to continue.',
        response.status,
      );
    }
    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      throw new ApiFault(
        'REQUEST_FAILED',
        response.ok ? 'Invalid session response' : `Session request failed (${response.status})`,
        response.status,
      );
    }
    if (!response.ok) {
      const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
      throw new ApiFault(
        String(rec?.code ?? 'REQUEST_FAILED'),
        String(rec?.message ?? `Session request failed (${response.status})`),
        response.status,
        rec,
      );
    }
    const parsed = parseHostedSession(raw);
    hostedSession = parsed;
    return parsed;
  })();
  hostedSessionFlight = flight;
  try {
    return await flight;
  } finally {
    if (hostedSessionFlight === flight) {
      hostedSessionFlight = null;
    }
  }
}

export async function logoutHostedSession(): Promise<string> {
  let session: HostedSession;
  try {
    session = await getHostedSession();
  } catch (err) {
    if (isAuthError(err)) {
      clearHostedSession();
      return '/';
    }
    throw err;
  }
  const response = await fetchWithTimeout(
    '/logout',
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: buildHostedHeaders(session.csrf, true),
      body: '{}',
    },
    SESSION_TIMEOUT_MS,
  );
  if (response.status === 401) {
    notifySessionExpired();
    return '/';
  }
  if (!response.ok) {
    if (response.status === 403) clearHostedSession();
    let msg = `Sign out failed (${response.status})`;
    let code = 'REQUEST_FAILED';
    try {
      const rec = (await response.json()) as Record<string, unknown>;
      if (typeof rec.message === 'string' && rec.message.trim()) msg = rec.message;
      if (typeof rec.code === 'string' && rec.code.trim()) code = rec.code;
    } catch {
      // Response may be empty or non-JSON.
    }
    throw new ApiFault(code, msg, response.status);
  }
  clearHostedSession();
  let redirect: unknown;
  try {
    const text = await response.text();
    if (text.trim()) {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      redirect = parsed.redirect ?? parsed.url;
    }
  } catch {
    // Empty or non-JSON 200/204 logout response is valid.
  }
  return safeSameOriginPath(redirect, window.location.origin, '/');
}

async function post(path: string, body: object, timeoutMs = API_TIMEOUT_MS, signal?: AbortSignal) {
  const hosted = isHostedMode();
  let headers: Record<string, string>;
  if (hosted) {
    const session = await getHostedSession(signal);
    headers = buildHostedHeaders(session.csrf, true);
  } else {
    headers = { 'Content-Type': 'application/json', 'X-Desmos-Workspace': '1' };
  }
  const response = await fetchWithTimeout(
    path,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      ...(hosted ? { credentials: 'same-origin' as const } : {}),
    },
    timeoutMs,
    signal,
  );
  if (hosted && response.status === 401) {
    notifySessionExpired();
    throw new ApiFault(
      'SESSION_EXPIRED',
      'Your session has expired. Sign in again to continue.',
      response.status,
    );
  }
  let result: Record<string, unknown>;
  try {
    result = (await response.json()) as Record<string, unknown>;
  } catch {
    if (hosted && response.status === 403) clearHostedSession();
    throw new ApiFault(
      'REQUEST_FAILED',
      response.ok
        ? hosted
          ? 'Invalid response from server'
          : 'Invalid response from daemon'
        : `Request failed (${response.status})`,
      response.status,
    );
  }
  if (!response.ok || result.status === 'error' || result.status === 'rolled_back') {
    if (hosted && response.status === 403) clearHostedSession();
    throw new ApiFault(
      String(result.code ?? 'REQUEST_FAILED'),
      String(result.message ?? 'Request failed'),
      response.status,
      result,
    );
  }
  return result;
}

export function call(name: string, args: Record<string, unknown> = {}) {
  return post('/api', { name, args });
}

function parseSessionGraphIdFromPath(): string {
  const raw = location.pathname.split('/').at(-1) ?? '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export async function mountHosted(
  element: HTMLElement,
  onChange: (view: View) => void,
): Promise<HostedMountHandle> {
  const graphId = parseSessionGraphIdFromPath();
  const lifecycle = new AbortController();
  let closed = false;
  let hydrated = false;
  let calc: Calculator | undefined;
  let committed: HostedGraphSnapshot | undefined;
  let baselineSpec: GraphSpec | undefined;
  let sequence = 0;
  let loadSeq = 0;
  let draftTimer: number | undefined;
  let previewTimer: number | undefined;
  let lastSavedAttempt: { fingerprint: string; key: string } | null = null;

  let hosted: HostedReplicaState = createInitialHostedReplicaState(true);
  let view: View = {
    status: 'Connecting',
    revision: 0,
    graphId,
    title: 'Loading…',
    paused: false,
    ready: false,
    live: false,
    activity: [],
    hosted,
  };

  const emit = (viewChanges: Partial<View> = {}, hostedChanges: Partial<HostedReplicaState> = {}) => {
    if (closed) return;
    hosted = { ...hosted, ...hostedChanges };
    view = { ...view, ...viewChanges, hosted };
    onChange(view);
    element.dataset.ready = String(view.ready);
  };

  const appendActivity = (action: string, actor: string, status: string) => [
    ...view.activity.slice(-99),
    { action, actor, status, at: new Date().toISOString() },
  ];

  const clearTimers = () => {
    if (draftTimer !== undefined) {
      window.clearTimeout(draftTimer);
      draftTimer = undefined;
    }
    if (previewTimer !== undefined) {
      window.clearTimeout(previewTimer);
      previewTimer = undefined;
    }
  };

  const recomputeDraft = () => {
    if (closed || !hydrated || !calc || !baselineSpec) return null;
    try {
      const frame = calc.read();
      const diff = buildSemanticDiff(baselineSpec, frame.spec, { includePlaybackState: false });
      const dirty = diff.hasChanges || diff.hasUnsupported;
      emit(
        { ticker: frame.spec.ticker ?? committed?.spec.ticker },
        {
          dirty,
          pendingOpsCount: diff.operations.length,
          unsupported: diff.unsupported,
        },
      );
      return { frame, diff };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not read local calculator state.';
      emit({ error: msg });
      return null;
    }
  };

  const onCalculatorChange = (animation = false) => {
    if (closed || !hydrated) return;
    sequence += 1;
    if (animation) {
      if (!hosted.hasPlaybackPreview) {
        emit({}, { hasPlaybackPreview: true });
      }
      if (previewTimer === undefined) {
        previewTimer = window.setTimeout(() => {
          previewTimer = undefined;
          recomputeDraft();
        }, PREVIEW_DIFF_THROTTLE_MS);
      }
      return;
    }
    if (draftTimer !== undefined) window.clearTimeout(draftTimer);
    draftTimer = window.setTimeout(() => {
      draftTimer = undefined;
      recomputeDraft();
    }, DRAFT_DEBOUNCE_MS);
  };

  const handleAuthExpiry = (err: unknown) => {
    if (!isAuthError(err)) return false;
    emit(
      {
        status: 'Session expired',
        error: 'Your session has expired. Sign in again to continue.',
      },
      {
        sessionExpired: true,
        saving: false,
        refreshing: false,
      },
    );
    return true;
  };

  const unsubscribeExpiry = onSessionExpired(() => {
    if (closed) return;
    emit(
      {
        status: 'Session expired',
        error: 'Your session has expired. Sign in again to continue.',
      },
      { sessionExpired: true, saving: false, refreshing: false },
    );
  });

  const onVisibilityChange = () => {
    if (document.hidden && hosted.previewPlaying) {
      void setPreviewPlaying(false);
    }
  };
  document.addEventListener('visibilitychange', onVisibilityChange);

  const loadSnapshot = async (): Promise<HostedGraphSnapshot> => {
    const [graphRes, stateRes] = await Promise.all([
      call('get_graph', { graphId }),
      call('get_graph_state', { graphId }),
    ]);
    return parseHostedSnapshot(graphId, graphRes, stateRes);
  };

  const hydrateSnapshot = async (snapshot: HostedGraphSnapshot, myLoadSeq: number): Promise<boolean> => {
    if (!calc || closed || myLoadSeq !== loadSeq) return false;
    const seqBefore = sequence;
    const preview = toReplicaPreviewSpec(snapshot.spec, false);
    const frame = await calc.restore(preview.spec, preview.useNativeState ? snapshot.nativeState : null);
    if (closed || myLoadSeq !== loadSeq) return false;
    if (sequence !== seqBefore) {
      emit(
        { error: 'You edited the graph while it was loading. Your draft was kept.' },
        { refreshing: false, saving: false },
      );
      return false;
    }
    clearTimers();
    committed = snapshot;
    baselineSpec = structuredClone(frame.spec);
    lastSavedAttempt = null;
    hydrated = true;
    emit(
      {
        ready: true,
        status: 'Replica',
        revision: snapshot.revision,
        title: snapshot.title,
        paused: snapshot.paused,
        live: snapshot.live,
        ticker: snapshot.spec.ticker,
        error: undefined,
      },
      {
        dirty: false,
        hasPlaybackPreview: false,
        previewPlaying: false,
        hasPlayableContent: preview.hasPlayableContent,
        committedPlaying: preview.committedPlaying,
        saving: false,
        refreshing: false,
        sessionExpired: false,
        pendingOpsCount: 0,
        unsupported: [],
        conflict: null,
        lastSyncedAt: new Date().toISOString(),
      },
    );
    return true;
  };

  const refresh = async (options?: { forceDiscardDraft?: boolean }): Promise<void> => {
    if (closed || hosted.saving || hosted.refreshing) return;
    if ((hosted.dirty || hosted.hasPlaybackPreview) && !options?.forceDiscardDraft) {
      emit({
        error: 'You have unsaved changes. Save or discard them before refreshing.',
      });
      return;
    }
    const myLoadSeq = ++loadSeq;
    const seqAtStart = sequence;
    emit({}, { refreshing: true });
    try {
      const snapshot = await loadSnapshot();
      if (closed || myLoadSeq !== loadSeq) return;
      if (sequence !== seqAtStart && !options?.forceDiscardDraft) {
        emit(
          { error: 'You edited the graph while refreshing. Your draft was kept.' },
          { refreshing: false },
        );
        return;
      }
      await hydrateSnapshot(snapshot, myLoadSeq);
    } catch (err) {
      if (closed || myLoadSeq !== loadSeq) return;
      if (handleAuthExpiry(err)) return;
      emit(
        {
          ready: hydrated,
          status: hydrated ? 'Replica' : 'Error',
          error: err instanceof Error ? err.message : 'Could not refresh graph from the server.',
        },
        { refreshing: false },
      );
    }
  };

  const discardDraft = async (): Promise<void> => {
    if (closed || !committed || hosted.saving) return;
    const myLoadSeq = ++loadSeq;
    clearTimers();
    try {
      await hydrateSnapshot(committed, myLoadSeq);
    } catch (err) {
      if (closed || myLoadSeq !== loadSeq) return;
      emit({ error: err instanceof Error ? err.message : 'Could not discard draft.' });
    }
  };

  const setPreviewPlaying = async (playing: boolean): Promise<void> => {
    if (closed || !calc || !hydrated || !committed || !baselineSpec) return;
    clearTimers();
    try {
      const current = calc.read();
      const targetSpec = structuredClone(current.spec);
      const ops: Operation[] = [];

      if (targetSpec.ticker) {
        const nextTicker: Ticker = { ...targetSpec.ticker, playing };
        targetSpec.ticker = nextTicker;
        ops.push({ op: 'configure_ticker', ticker: nextTicker });
      }
      for (const expr of targetSpec.expressions) {
        if (expr.type !== 'expression') continue;
        const orig = committed.spec.expressions.find((e) => e.id === expr.id);
        const shouldToggle =
          expr.playing === true ||
          expr.animationMode !== undefined ||
          expr.animationSpeed !== undefined ||
          (orig?.type === 'expression' && orig.playing === true);
        if (shouldToggle && expr.playing !== playing) {
          expr.playing = playing;
          ops.push({ op: 'update_expression', expressionId: expr.id, patch: { playing } });
        }
      }

      if (ops.length > 0) {
        await calc.apply(targetSpec, ops);
      }
      if (closed) return;
      emit(
        { error: undefined },
        {
          previewPlaying: playing,
          ...(playing ? { hasPlaybackPreview: true } : {}),
        },
      );
      if (!playing) {
        recomputeDraft();
      }
    } catch (err) {
      if (closed) return;
      emit(
        { error: err instanceof Error ? err.message : 'Could not toggle playback preview.' },
        { previewPlaying: false },
      );
    }
  };

  const saveChanges = async (): Promise<boolean> => {
    if (closed || !calc || !hydrated || !committed || !baselineSpec) return false;
    if (hosted.saving || hosted.sessionExpired) return false;

    clearTimers();
    const checked = recomputeDraft();
    if (!checked) return false;
    const { diff } = checked;
    if (diff.hasUnsupported) {
      emit({ error: diff.unsupported[0] ?? 'Draft contains unsupported edits.' });
      return false;
    }
    if (!diff.hasChanges) {
      emit({}, { dirty: false, pendingOpsCount: 0, unsupported: [] });
      return false;
    }

    const baseSnapshot = committed;
    const baseSpec = baselineSpec;
    const sentOps = diff.operations;
    const fingerprint = canonicalJson([baseSnapshot.revision, sentOps]);
    const idempotencyKey =
      lastSavedAttempt?.fingerprint === fingerprint ? lastSavedAttempt.key : crypto.randomUUID();
    lastSavedAttempt = { fingerprint, key: idempotencyKey };

    const seqAtStart = sequence;
    const myLoadSeq = ++loadSeq;
    emit({ error: undefined }, { saving: true });

    try {
      const result = await call('batch_mutate', {
        graphId,
        expectedRevision: baseSnapshot.revision,
        operations: sentOps,
        idempotencyKey,
        validationMode: 'strict',
      });
      if (closed) return true;

      lastSavedAttempt = null;
      const committedRev =
        typeof result.revision === 'number' && Number.isSafeInteger(result.revision)
          ? result.revision
          : baseSnapshot.revision;
      const nextActivity = appendActivity('save_changes', 'user', 'applied');

      try {
        const snapshot = await loadSnapshot();
        if (closed || myLoadSeq !== loadSeq) return true;
        if (sequence !== seqAtStart) {
          emit(
            {
              revision: snapshot.revision,
              paused: snapshot.paused,
              live: snapshot.live,
              activity: nextActivity,
              error: `Saved r${committedRev}, but you made newer edits during save. Review and refresh before saving again.`,
            },
            { saving: false, conflict: null },
          );
          return true;
        }
        await hydrateSnapshot(snapshot, myLoadSeq);
        emit({ activity: nextActivity });
        return true;
      } catch (refreshErr) {
        if (closed) return true;
        if (handleAuthExpiry(refreshErr)) return true;
        emit(
          {
            revision: committedRev,
            activity: nextActivity,
            error: `Saved r${committedRev}, but could not reload the latest state. Click Refresh to sync.`,
          },
          { saving: false, conflict: null },
        );
        return true;
      }
    } catch (err) {
      if (closed) return false;
      if (handleAuthExpiry(err)) return false;

      const message = formatHostedSaveError(err);
      const isConflict = err instanceof ApiFault && err.code === 'REVISION_CONFLICT';
      const isUncertain =
        err instanceof ApiFault && (err.code === 'EXECUTION_UNCERTAIN' || err.code === 'BRIDGE_TIMEOUT');
      const isRolledBack = err instanceof ApiFault && err.payload?.status === 'rolled_back';
      const isDeterministicReject =
        isConflict ||
        isRolledBack ||
        (err instanceof ApiFault &&
          (err.code === 'INVALID_INPUT' ||
            err.code === 'UNSUPPORTED_CAPABILITY' ||
            err.code === 'IDEMPOTENCY_CONFLICT'));

      if (isDeterministicReject) {
        lastSavedAttempt = null;
      }

      const statusLabel = isRolledBack ? 'rolled_back' : 'error';
      const nextActivity = appendActivity('save_changes', 'user', statusLabel);

      if (isConflict) {
        const conflict: HostedConflict = {
          baseRevision: baseSnapshot.revision,
          latestRevision: extractConflictRevision(err),
          message,
          canRebase: false,
          overlappingIds: [],
          serverChanges: [],
          draftChanges: [],
        };
        emit({ error: message, activity: nextActivity }, { saving: false, conflict });
        try {
          const latest = await loadSnapshot();
          if (closed || myLoadSeq !== loadSeq) return false;
          const safety = checkRebaseSafety(baseSpec, latest.spec, sentOps);
          emit(
            {
              live: latest.live,
              paused: latest.paused,
            },
            {
              conflict: {
                baseRevision: baseSnapshot.revision,
                latestRevision: latest.revision,
                message: `Conflict: graph moved to r${latest.revision} (draft is based on r${baseSnapshot.revision}). Your draft was kept.`,
                canRebase: safety.canRebase,
                overlappingIds: safety.overlappingIds,
                serverChanges: safety.serverChanges,
                draftChanges: safety.draftChanges,
                latestSnapshot: latest,
                rebasedSpec: safety.rebasedSpec,
                rebaseOps: sentOps,
                reason: safety.reason,
              },
            },
          );
        } catch (fetchErr) {
          if (!closed && myLoadSeq === loadSeq) {
            handleAuthExpiry(fetchErr);
          }
        }
        return false;
      }

      emit(
        {
          error: isUncertain ? message : message,
          activity: nextActivity,
        },
        { saving: false },
      );
      return false;
    }
  };

  const resolveConflictDiscard = async (): Promise<void> => {
    await refresh({ forceDiscardDraft: true });
  };

  const resolveConflictRebase = async (): Promise<void> => {
    const conflict = hosted.conflict;
    if (
      closed ||
      !calc ||
      !conflict?.canRebase ||
      !conflict.latestSnapshot ||
      !conflict.rebasedSpec ||
      hosted.saving
    ) {
      return;
    }
    const latest = conflict.latestSnapshot;
    const opsToApply = conflict.rebaseOps ? structuredClone(conflict.rebaseOps) : [];
    const myLoadSeq = ++loadSeq;
    clearTimers();
    try {
      const basePreview = toReplicaPreviewSpec(latest.spec, false);
      const baseFrame = await calc.restore(
        basePreview.spec,
        basePreview.useNativeState ? latest.nativeState : null,
      );
      if (closed || myLoadSeq !== loadSeq) return;
      const rebasedPreview = toReplicaPreviewSpec(conflict.rebasedSpec, false);
      await calc.apply(rebasedPreview.spec, opsToApply);
      if (closed || myLoadSeq !== loadSeq) return;

      committed = latest;
      baselineSpec = structuredClone(baseFrame.spec);
      lastSavedAttempt = null;
      hydrated = true;
      emit(
        {
          ready: true,
          status: 'Replica',
          revision: latest.revision,
          title: latest.title,
          paused: latest.paused,
          live: latest.live,
          ticker: latest.spec.ticker,
          error: undefined,
        },
        {
          conflict: null,
          hasPlaybackPreview: false,
          previewPlaying: false,
          hasPlayableContent: rebasedPreview.hasPlayableContent,
          committedPlaying: basePreview.committedPlaying,
          lastSyncedAt: new Date().toISOString(),
        },
      );
      recomputeDraft();
    } catch (err) {
      if (closed || myLoadSeq !== loadSeq) return;
      emit({
        error: err instanceof Error ? err.message : 'Could not rebase draft onto latest revision.',
      });
    }
  };

  const dismissConflict = (): void => {
    if (closed) return;
    emit({}, { conflict: null });
  };

  const togglePause = async (paused: boolean): Promise<void> => {
    if (closed) return;
    try {
      const res = await call('pause_access', { graphId, paused });
      if (closed) return;
      const nextPaused = typeof res.paused === 'boolean' ? res.paused : paused;
      if (committed) committed = { ...committed, paused: nextPaused };
      emit({
        paused: nextPaused,
        live: typeof res.live === 'boolean' ? res.live : view.live,
        activity: appendActivity(
          nextPaused ? 'pause_access (paused)' : 'pause_access (resumed)',
          'user',
          'applied',
        ),
        error: undefined,
      });
    } catch (err) {
      if (closed) return;
      if (handleAuthExpiry(err)) return;
      throw err;
    }
  };

  const applyServerAction = async (
    action: () => Promise<Record<string, unknown>>,
    label: string,
  ): Promise<boolean> => {
    if (closed || hosted.saving) return false;
    if (hosted.dirty || hosted.hasPlaybackPreview) {
      emit({ error: 'Save or discard your unsaved draft before applying that action.' });
      return false;
    }
    try {
      const res = await action();
      if (closed) return true;
      emit({
        activity: appendActivity(label, 'user', 'applied'),
        ...(typeof res.revision === 'number' && Number.isSafeInteger(res.revision)
          ? { revision: res.revision }
          : {}),
        error: undefined,
      });
      await refresh({ forceDiscardDraft: true });
      return true;
    } catch (err) {
      if (closed) return false;
      if (handleAuthExpiry(err)) return false;
      const statusLabel =
        err instanceof ApiFault && err.payload?.status === 'rolled_back' ? 'rolled_back' : 'error';
      emit({ activity: appendActivity(label, 'user', statusLabel) });
      throw err;
    }
  };

  const destroy = () => {
    if (closed) return;
    closed = true;
    hydrated = false;
    lifecycle.abort();
    clearTimers();
    unsubscribeExpiry();
    document.removeEventListener('visibilitychange', onVisibilityChange);
    calc?.destroy();
    calc = undefined;
  };

  emit({});
  const myLoadSeq = ++loadSeq;
  try {
    const session = await getHostedSession(lifecycle.signal);
    if (closed || myLoadSeq !== loadSeq) {
      return {
        destroy,
        refresh,
        saveChanges,
        discardDraft,
        setPreviewPlaying,
        resolveConflictDiscard,
        resolveConflictRebase,
        dismissConflict,
        togglePause,
        applyServerAction,
      };
    }
    const snapshot = await loadSnapshot();
    if (closed || myLoadSeq !== loadSeq) {
      return {
        destroy,
        refresh,
        saveChanges,
        discardDraft,
        setPreviewPlaying,
        resolveConflictDiscard,
        resolveConflictRebase,
        dismissConflict,
        togglePause,
        applyServerAction,
      };
    }
    calc = await createCalculator(element, session.apiKey, onCalculatorChange);
    if (closed || myLoadSeq !== loadSeq) {
      calc.destroy();
      calc = undefined;
    } else {
      await hydrateSnapshot(snapshot, myLoadSeq);
    }
  } catch (err) {
    if (!closed && !handleAuthExpiry(err)) {
      emit({
        ready: false,
        status: 'Error',
        error: err instanceof Error ? err.message : 'Could not open hosted graph.',
      });
    }
  }

  return {
    destroy,
    refresh,
    saveChanges,
    discardDraft,
    setPreviewPlaying,
    resolveConflictDiscard,
    resolveConflictRebase,
    dismissConflict,
    togglePause,
    applyServerAction,
  };
}

export async function mount(element: HTMLElement, onChange: (view: View) => void) {
  const graphId = location.pathname.split('/').at(-1)!;
  const headless = location.hash === '#headless';
  const calculatorId = crypto.randomUUID();
  let view: View = {
    status: 'Connecting',
    revision: 0,
    graphId,
    title: 'Loading…',
    paused: false,
    ready: false,
    activity: [],
  };
  const update = (changes: Partial<View>) => {
    view = { ...view, ...changes };
    onChange(view);
    element.dataset.ready = String(view.ready);
  };
  const lifecycle = new AbortController();
  let calc: Calculator | undefined;
  let socket: WebSocket | undefined;
  let heartbeat: number | undefined,
    debounce: number | undefined,
    retry: number | undefined,
    handshakeTimer: number | undefined;
  let closed = false,
    connecting = false,
    hydrated = false,
    dirty = false,
    unconfirmed = false,
    sentRecovery = false,
    retryOnClose = false,
    sequence = 0,
    helloRecoverySeq = 0,
    epoch = '',
    attempt = 0;
  let last: Frame | undefined;
  let opChain: Promise<void> = Promise.resolve();
  const send = (message: object) => {
    if (socket?.readyState !== WebSocket.OPEN) return;
    const json = JSON.stringify({ protocolVersion: VERSION, epoch, sessionId: graphId, ...message });
    if (new Blob([json]).size > MAX_BYTES)
      throw new Fault('INVALID_INPUT', 'Graph or image exceeds 10 MB');
    socket.send(json);
  };
  let animationTimer: number | undefined;
  function clearAnimation() {
    window.clearTimeout(animationTimer);
    animationTimer = undefined;
  }
  function clearHandshake() {
    window.clearTimeout(handshakeTimer);
    handshakeTimer = undefined;
  }
  function promoteAnimation() {
    if (animationTimer !== undefined) {
      clearAnimation();
      dirty = true;
      sequence++;
    }
  }
  const changed = (animation = false) => {
    if (!last || closed) return;
    if (animation) {
      if (!hydrated) return;
      // Sample on any read, but allocate a durable checkpoint only periodically.
      animationTimer ??= window.setTimeout(() => changed(), 1500);
      return;
    }
    clearAnimation();
    dirty = true;
    sequence++;
    if (hydrated && debounce === undefined)
      debounce = window.setTimeout(() => {
        debounce = undefined;
        if (hydrated && dirty) {
          try {
            send({ type: 'event.stateChanged', eventSequence: sequence, baseRevision: view.revision });
          } catch {
            // Reconnect recovery will preserve dirty edits.
          }
        }
      }, 300);
  };
  const state = (frame: Frame): Reply => ({
    kind: 'state',
    frame: Frame.parse(frame),
    eventSequence: sequence,
  });
  async function handle(cmd: Command, isCurrent: () => boolean): Promise<Reply> {
    if (!calc) throw new Fault('SESSION_NOT_READY', 'Calculator is not initialized');
    if (cmd.method === 'hydrate') {
      if ((dirty || unconfirmed) && (!sentRecovery || sequence !== helloRecoverySeq)) {
        if (isCurrent()) retryOnClose = true;
        throw new Fault(
          'REVISION_CONFLICT',
          'Local edits occurred during reconnect; retrying to preserve them.',
        );
      }
      const seqBefore = sequence;
      const frame = await calc.restore(cmd.spec, cmd.nativeState);
      if (sequence !== seqBefore) {
        dirty = true;
        unconfirmed = true;
        if (isCurrent()) retryOnClose = true;
        throw new Fault('EXECUTION_UNCERTAIN', 'Manual change during reconnect restore');
      }
      if (!isCurrent()) throw new Fault('DISCONNECTED', 'Connection changed during hydrate');
      clearAnimation();
      window.clearTimeout(debounce);
      debounce = undefined;
      last = frame;
      dirty = false;
      unconfirmed = false;
      hydrated = true;
      update({ revision: cmd.revision, title: frame.spec.title, ticker: frame.spec.ticker });
      return state(frame);
    }
    if (cmd.method === 'read') {
      if (!dirty && animationTimer === undefined) return { kind: 'unchanged', eventSequence: sequence };
      last = calc.read();
      return state(last);
    }
    if (dirty || cmd.baseRevision !== view.revision || cmd.eventSequence !== sequence)
      throw new Fault('REVISION_CONFLICT', 'The calculator changed. Refresh the graph.');
    if (cmd.method === 'evaluate') return { kind: 'evaluation', value: await calc.evaluate(cmd.latex) };
    if (cmd.method === 'screenshot') return { kind: 'image', data: await calc.screenshot(cmd.options) };
    const before = calc.read();
    const seqBefore = sequence;
    clearAnimation();
    unconfirmed = true;
    let rollingBack = false;
    try {
      const next =
        cmd.method === 'restore'
          ? await calc.restore(cmd.spec, cmd.nativeState)
          : await calc.apply(cmd.spec, cmd.operations);
      if (dirty || sequence !== seqBefore)
        throw new Fault('EXECUTION_UNCERTAIN', 'Edits overlapped execution');
      if (
        cmd.method === 'apply' &&
        cmd.strict &&
        errors(next.analysis).some(
          (e) => !before.analysis[e.id]?.isError || before.analysis[e.id].errorMessage !== e.message,
        )
      ) {
        rollingBack = true;
        const restored = await calc.restore(before.spec, before.nativeState);
        if (dirty || sequence !== seqBefore)
          throw new Fault('EXECUTION_UNCERTAIN', 'Manual change during rollback');
        last = restored;
        unconfirmed = false;
        return {
          kind: 'state',
          frame: Frame.parse(last),
          eventSequence: sequence,
          rejected: next.analysis,
        };
      }
      last = next;
      return state(last);
    } catch (err) {
      if (dirty || sequence !== seqBefore)
        throw new Fault('EXECUTION_UNCERTAIN', 'Manual change during a mutation');
      if (rollingBack) throw new Fault('EXECUTION_UNCERTAIN', 'Could not restore the previous state');
      let restored: Frame;
      try {
        restored = await calc.restore(before.spec, before.nativeState);
      } catch {
        throw new Fault(
          'EXECUTION_UNCERTAIN',
          dirty || sequence !== seqBefore
            ? 'Manual change during rollback'
            : 'Could not restore the previous state',
        );
      }
      if (dirty || sequence !== seqBefore)
        throw new Fault('EXECUTION_UNCERTAIN', 'Manual change during rollback');
      last = restored;
      unconfirmed = false;
      throw err;
    }
  }
  function destroy() {
    if (closed) return;
    closed = true;
    hydrated = false;
    lifecycle.abort();
    clearAnimation();
    clearHandshake();
    window.clearTimeout(debounce);
    debounce = undefined;
    window.clearTimeout(retry);
    retry = undefined;
    window.clearInterval(heartbeat);
    heartbeat = undefined;
    const ws = socket;
    socket = undefined;
    ws?.close();
    calc?.destroy();
  }
  function deleted(reason: string) {
    if (closed) return;
    destroy();
    if (!headless)
      location.replace(
        reason === 'GRAPH_NOT_FOUND'
          ? '/'
          : reason === 'GRAPH_DELETED_PENDING'
            ? '/#cleanup-pending'
            : '/#deleted',
      );
  }
  function disconnected(message: string, reconnect: boolean) {
    hydrated = false;
    sentRecovery = false;
    retryOnClose = false;
    promoteAnimation();
    clearHandshake();
    window.clearInterval(heartbeat);
    heartbeat = undefined;
    window.clearTimeout(debounce);
    debounce = undefined;
    window.clearTimeout(retry);
    retry = undefined;
    if (closed) return;
    update({ ready: false, status: 'Disconnected', error: message });
    if (reconnect && !headless)
      retry = window.setTimeout(
        () => {
          retry = undefined;
          void connect().catch(() => disconnected('Waiting for daemon', true));
        },
        Math.min(8000, 500 * 2 ** attempt++),
      );
  }
  async function connect() {
    if (closed || connecting) return;
    window.clearTimeout(retry);
    retry = undefined;
    connecting = true;
    try {
      let config;
      try {
        config = await post('/pair', { graphId, headless }, PAIR_TIMEOUT_MS, lifecycle.signal);
      } catch (error) {
        if (error instanceof Fault && error.code === 'GRAPH_NOT_FOUND') return deleted(error.code);
        throw error;
      }
      if (closed) return;
      if (!calc) calc = await createCalculator(element, String(config.apiKey), changed);
      if (closed) {
        calc.destroy();
        return;
      }
      const activeCalc = calc;
      epoch = crypto.randomUUID();
      hydrated = false;
      sentRecovery = false;
      retryOnClose = false;
      helloRecoverySeq = sequence;
      const ws = (socket = new WebSocket(
        'ws://' + location.host + '/ws?session=' + graphId + '&token=' + String(config.token),
      ));
      handshakeTimer = window.setTimeout(() => {
        if (ws !== socket || closed) return;
        socket = undefined;
        try {
          ws.close();
        } catch {
          // Ignore close error on timed-out socket.
        }
        disconnected('Timed out waiting for daemon handshake', true);
      }, HANDSHAKE_TIMEOUT_MS);
      ws.onopen = () => {
        if (ws !== socket || closed) return;
        try {
          promoteAnimation();
          let recovery: Frame | undefined;
          if ((dirty || unconfirmed) && last) {
            recovery = Frame.parse(activeCalc.read());
            if (recovery.spec.id !== graphId)
              throw new Fault('INVALID_INPUT', 'Recovery graph mismatch');
            sentRecovery = true;
          }
          helloRecoverySeq = sequence;
          send({
            type: 'adapter.hello',
            calculatorId,
            kind: headless ? 'headless' : 'web-app',
            calculatorType: '2d',
            capabilities,
            ...(recovery ? { recovery } : {}),
          });
          window.clearInterval(heartbeat);
          heartbeat = window.setInterval(() => {
            if (ws === socket && !closed) {
              try {
                send({ type: 'event.heartbeat' });
              } catch {
                // Socket may be closing.
              }
            }
          }, 10000);
        } catch (err) {
          if (ws !== socket || closed) return;
          socket = undefined;
          try {
            ws.close();
          } catch {
            // Ignore close error after failed hello.
          }
          const oversized = err instanceof Fault && err.code === 'INVALID_INPUT';
          disconnected(
            err instanceof Error ? err.message : 'Could not capture recovery state',
            !oversized,
          );
        }
      };
      ws.onclose = (e) => {
        if (ws !== socket) return;
        socket = undefined;
        if (['GRAPH_DELETED', 'GRAPH_DELETED_PENDING', 'GRAPH_NOT_FOUND'].includes(e.reason))
          return deleted(e.reason);
        const shouldRetry =
          e.code !== 4002 && (retryOnClose || e.code !== 4001 || e.reason === 'Execution uncertain');
        disconnected(
          e.reason === 'GRAPH_BUSY'
            ? 'This graph is already open in another tab.'
            : e.reason || 'Connection lost',
          shouldRetry,
        );
      };
      ws.onmessage = (e) => {
        if (ws !== socket || closed) return;
        let msg: ReturnType<typeof Outgoing.parse>;
        try {
          msg = Outgoing.parse(JSON.parse(e.data));
        } catch {
          ws.close(4002);
          return;
        }
        if (msg.epoch !== epoch || msg.sessionId !== graphId) {
          ws.close(4002);
          return;
        }
        if (msg.type === 'graph.committed') {
          clearHandshake();
          if (msg.status !== 'error' && msg.eventSequence === sequence) {
            dirty = false;
            unconfirmed = false;
          }
          attempt = 0;
          const { action, actor, status } = msg;
          update({
            ready: true,
            status: 'Live',
            revision: msg.revision,
            paused: msg.paused,
            title: last?.spec.title ?? view.title,
            ticker: last?.spec.ticker,
            error: undefined,
            activity: [
              ...view.activity.slice(-99),
              { action, actor, status, at: new Date().toISOString() },
            ],
          });
          return;
        }
        if (msg.params.method === 'hydrate') clearHandshake();
        const isCurrent = () => ws === socket && !closed;
        const task = async () => {
          if (!isCurrent()) return;
          const reply = (result: Reply) => {
            if (!isCurrent()) return;
            try {
              send({ type: 'response', requestId: msg.requestId, result });
            } catch (sendErr) {
              const message =
                sendErr instanceof Error ? sendErr.message.slice(0, 500) : 'Response could not be sent';
              const code = sendErr instanceof Fault ? sendErr.code : 'INVALID_INPUT';
              try {
                send({
                  type: 'response',
                  requestId: msg.requestId,
                  result: { kind: 'failure', code, message },
                });
              } catch {
                // Socket closed or could not transmit fallback failure.
              }
            }
          };
          try {
            reply(await handle(msg.params, isCurrent));
          } catch (err) {
            const message = err instanceof Error ? err.message.slice(0, 500) : 'Calculator error';
            const code =
              err instanceof Fault
                ? err.code
                : typeof err === 'object' && err && 'code' in err
                  ? String(err.code)
                  : 'INVALID_INPUT';
            reply({ kind: 'failure', code, message });
            if (msg.params.method === 'hydrate' && isCurrent()) update({ error: message });
          }
        };
        opChain = opChain.then(task, task);
      };
    } finally {
      connecting = false;
    }
  }
  update({});
  try {
    await connect();
  } catch (err) {
    disconnected(err instanceof Error ? err.message : 'Could not open calculator', false);
  }
  return { destroy };
}
