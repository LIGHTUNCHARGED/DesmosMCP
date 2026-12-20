import { Controls } from './controls.js';
import type {
  Bounds,
  ExpressionAnalysisEntry,
  GraphExpression,
  GraphSpec,
  Operation,
  Ticker,
} from '../src/domain.js';

import {
  assertValidBounds,
  boundsEqual,
  CalculatorError,
  cloneTicker,
  DESMOS_API_VERSION,
  diffExpressionState,
  diffSettings,
  extractGraphMeta,
  findScalarExpressionByTarget,
  formatLatexNumber,
  loadDesmosApi,
  mapAnalysis,
  mapExpressionFromDesmos,
  mapExpressionToDesmos,
  mapSettingsFromDesmos,
  mapSettingsToDesmos,
  MAX_EVAL_LATEX_LENGTH,
  MAX_SCREENSHOT_DIMENSION,
  MAX_SCREENSHOT_PIXEL_RATIO,
  MAX_TICKER_DURATION_MS,
  MAX_TICKER_STEPS,
  MIN_SCREENSHOT_PIXEL_RATIO,
  MIN_TICKER_INTERVAL_MS,
  normalizeScreenshotToBase64,
  normalizeTickerIntervalMs,
  operationsInclude,
  parsePlainFiniteNumber,
  parseSimpleAction,
  sanitizeFolderRefs,
  touchedExpressionIds,
  type DesmosCalculatorInstance,
  type DesmosChangeEvent,
  type DesmosExpressionState,
  type DesmosHelperExpression,
  type DesmosNamespace,
  type DesmosScreenshotOptions,
} from './helpers.js';

export type Frame = {
  spec: GraphSpec;
  nativeState: Record<string, unknown>;
  analysis: Record<
    string,
    {
      isError: boolean;
      errorMessage?: string;
      isGraphable?: boolean;
    }
  >;
};

export type Calculator = {
  read(): Frame;
  restore(spec: GraphSpec, nativeState?: Record<string, unknown> | null): Promise<Frame>;
  apply(spec: GraphSpec, operations: Operation[]): Promise<Frame>;
  evaluate(latex: string): Promise<number | number[] | null>;
  screenshot(options: {
    width?: number;
    height?: number;
    targetPixelRatio?: number;
    mathBounds?: Bounds;
    format?: 'png' | 'svg';
  }): Promise<string>;
  destroy(): void;
};

const CHANGE_EVENT_NS = 'change.desmosMcp';
const ANALYSIS_PROP_NS = 'expressionAnalysis.desmosMcp';
const TICKER_DIAGNOSTIC_ID = '__ticker__';

const ANALYSIS_TIMEOUT_MS = 1_500;
const ANALYSIS_SETTLE_MS = 25;
const EVAL_TIMEOUT_MS = 4_000;
const EVAL_LIST_SETTLE_MS = 60;
const TICKER_INIT_TIMEOUT_MS = 1_500;
const TICKER_VALUE_WAIT_MS = 150;
const SCREENSHOT_TIMEOUT_MS = 10_000;

interface ActiveTicker {
  token: number;
  target: string;
  targetId: string;
  rhsLatex: string;
  intervalMs: number;
  helper: DesmosHelperExpression;
  observerName: string;
  timer: ReturnType<typeof setTimeout> | undefined;
  steps: number;
  startedAt: number;
  observedSeq: number;
  valueWaiters: Set<() => void>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeListValue(raw: unknown): number[] | null {
  if (!Array.isArray(raw)) return null;
  const out: number[] = [];
  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isFinite(item)) {
      return null;
    }
    out.push(Object.is(item, -0) ? 0 : item);
  }
  return out;
}

function mathFingerprint(expressions: DesmosExpressionState[]): string {
  return JSON.stringify(
    expressions
      .filter((e) => {
        const type = e.type ?? 'expression';
        return type !== 'text' && type !== 'folder';
      })
      .map((e) => ({
        id: e.id,
        type: e.type ?? 'expression',
        latex: e.latex,
        columns: e.columns?.map((c) => ({ latex: c.latex, values: c.values })),
        parametricDomain: e.parametricDomain,
        polarDomain: e.polarDomain,
      })),
  );
}

function columnsMathEqual(
  current: DesmosExpressionState['columns'],
  target: DesmosExpressionState['columns'],
): boolean {
  if ((current?.length ?? 0) !== (target?.length ?? 0)) return false;
  for (let i = 0; i < (target?.length ?? 0); i += 1) {
    const a = current?.[i];
    const b = target?.[i];
    if (a?.latex !== b?.latex) return false;
    const av = a?.values ?? [];
    const bv = b?.values ?? [];
    if (av.length !== bv.length) return false;
    for (let j = 0; j < bv.length; j += 1) {
      if (av[j] !== bv[j]) return false;
    }
  }
  return true;
}

function warnDiagnostics(warnings: string[]): void {
  for (const warning of warnings) {
    console.warn(`[desmos-mcp:calculator] ${warning}`);
  }
}

export async function createCalculator(
  element: HTMLElement,
  apiKey: string,
  onChange: (animation?: boolean) => void,
): Promise<Calculator> {
  const desmos: DesmosNamespace = await loadDesmosApi(apiKey);
  const calc: DesmosCalculatorInstance = desmos.GraphingCalculator(element, {
    actions: true,
    images: false,
    links: false,
  });

  let destroyed = false;
  let apiMutationDepth = 0;
  let analysisVersion = 0;
  let evalSeq = 0;
  let tickerSeq = 0;
  let tickerConfig: Ticker | undefined;
  let tickerError: string | null = null;
  let activeTicker: ActiveTicker | null = null;
  let lastViewport: Bounds = { left: -10, right: 10, bottom: -10, top: 10 };
  let lastMappedById = new Map<string, DesmosExpressionState>();
  const restoreDiagnostics = new Map<string, ExpressionAnalysisEntry>();

  let graphMeta: Pick<
    GraphSpec,
    'schemaVersion' | 'id' | 'title' | 'description' | 'calculatorType' | 'metadata'
  > = {
    schemaVersion: '1.0',
    id: 'graph_initial',
    title: 'Untitled Graph',
    calculatorType: '2d',
  };

  const analysisListeners = new Set<() => void>();
  const pendingCancellers = new Set<() => void>();

  function assertAlive(): void {
    if (destroyed) {
      throw new CalculatorError('DESTROYED', 'Calculator instance has been destroyed.');
    }
  }

  function safeOnChange(animation = false): void {
    if (destroyed) return;
    try {
      onChange(animation);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[desmos-mcp:calculator] onChange callback threw: ${msg}`);
    }
  }

  function readRawExpressions(): DesmosExpressionState[] {
    const raw = calc.getExpressions();
    return Array.isArray(raw) ? raw : [];
  }

  function hasPlayingSlider(): boolean {
    return readRawExpressions().some(
      (expr) => (expr.type ?? 'expression') === 'expression' && expr.playing === true,
    );
  }

  function readViewport(): Bounds {
    const coords = calc.graphpaperBounds?.mathCoordinates;
    if (
      coords &&
      Number.isFinite(coords.left) &&
      Number.isFinite(coords.right) &&
      Number.isFinite(coords.bottom) &&
      Number.isFinite(coords.top) &&
      coords.left < coords.right &&
      coords.bottom < coords.top
    ) {
      lastViewport = {
        left: coords.left,
        right: coords.right,
        bottom: coords.bottom,
        top: coords.top,
      };
    }
    return { ...lastViewport };
  }

  function buildExtraDiagnostics(): Record<string, ExpressionAnalysisEntry> | undefined {
    if (restoreDiagnostics.size === 0 && tickerError === null) {
      return undefined;
    }
    const extra: Record<string, ExpressionAnalysisEntry> = {};
    for (const [id, entry] of restoreDiagnostics.entries()) {
      extra[id] = entry;
    }
    if (tickerError !== null) {
      extra[TICKER_DIAGNOSTIC_ID] = {
        isError: true,
        errorMessage: tickerError,
        isGraphable: false,
      };
    }
    return extra;
  }

  function withSuppressedEcho<T>(fn: () => T): T {
    apiMutationDepth += 1;
    try {
      return fn();
    } finally {
      apiMutationDepth -= 1;
    }
  }

  function notifyAnalysisListeners(): void {
    analysisVersion += 1;
    for (const listener of Array.from(analysisListeners)) {
      listener();
    }
  }

  function waitForAnalysis(
    versionBefore: number,
    expectedIds: string[],
    waitForAnyUpdate: boolean,
    requireFresh = false,
    timeoutMs = ANALYSIS_TIMEOUT_MS,
  ): Promise<void> {
    if (destroyed) {
      return Promise.reject(new CalculatorError('DESTROYED', 'Calculator instance has been destroyed.'));
    }

    const missingIds = (): string[] => {
      if (expectedIds.length === 0) return [];
      const map = calc.expressionAnalysis;
      if (!map || typeof map !== 'object') return [...expectedIds];
      return expectedIds.filter((id) => !Object.prototype.hasOwnProperty.call(map, id));
    };

    if (expectedIds.length === 0 && !waitForAnyUpdate) {
      return Promise.resolve();
    }
    if (!waitForAnyUpdate && !requireFresh && missingIds().length === 0) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let settleTimer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        analysisListeners.delete(onUpdate);
        pendingCancellers.delete(cancelOnDestroy);
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
        if (settleTimer !== undefined) {
          clearTimeout(settleTimer);
          settleTimer = undefined;
        }
      };

      const finishResolve = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const cancelOnDestroy = () => {
        finishReject(
          new CalculatorError('DESTROYED', 'Calculator was destroyed while waiting for analysis.'),
        );
      };

      const scheduleSettle = () => {
        if (settleTimer !== undefined) {
          clearTimeout(settleTimer);
        }
        settleTimer = setTimeout(finishResolve, ANALYSIS_SETTLE_MS);
      };

      const onUpdate = () => {
        if (settled) return;
        if (analysisVersion > versionBefore && missingIds().length === 0) {
          scheduleSettle();
        }
      };

      analysisListeners.add(onUpdate);
      pendingCancellers.add(cancelOnDestroy);

      timeoutTimer = setTimeout(() => {
        if (settled) return;
        const missing = missingIds();
        if (missing.length > 0) {
          const msg = `Timed out after ${timeoutMs}ms waiting for expressionAnalysis on: ${missing.join(', ')}.`;
          warnDiagnostics([msg]);
          finishReject(new CalculatorError('EVALUATION_TIMEOUT', msg));
          return;
        }
        if (requireFresh && analysisVersion <= versionBefore) {
          const target = expectedIds.length > 0 ? ` on: ${expectedIds.join(', ')}` : '';
          const msg = `Timed out after ${timeoutMs}ms waiting for fresh expressionAnalysis${target}.`;
          warnDiagnostics([msg]);
          finishReject(new CalculatorError('EVALUATION_TIMEOUT', msg));
          return;
        }
        finishResolve();
      }, timeoutMs);

      // Handle synchronous updates that happened before waitForAnalysis was entered.
      onUpdate();
    });
  }

  function observeHelperOnce(latex: string, timeoutMs: number): Promise<number | number[] | null> {
    if (destroyed) {
      return Promise.reject(new CalculatorError('DESTROYED', 'Calculator instance has been destroyed.'));
    }

    evalSeq += 1;
    const ns = `mcpEval${evalSeq}`;
    const numProp = `numericValue.${ns}`;
    const listProp = `listValue.${ns}`;
    const helper = calc.HelperExpression({ latex });

    return new Promise<number | number[] | null>((resolve, reject) => {
      let settled = false;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let listSettleTimer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        pendingCancellers.delete(cancelOnDestroy);
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
        if (listSettleTimer !== undefined) {
          clearTimeout(listSettleTimer);
          listSettleTimer = undefined;
        }
        try {
          helper.unobserve(numProp);
        } catch {
          // Ignore teardown errors on helper observers.
        }
        try {
          helper.unobserve(listProp);
        } catch {
          // Ignore teardown errors on helper observers.
        }
      };

      const finishResolve = (value: number | number[] | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const cancelOnDestroy = () => {
        finishReject(new CalculatorError('DESTROYED', 'Calculator was destroyed during evaluation.'));
      };

      const checkList = (): boolean => {
        if (Array.isArray(helper.listValue)) {
          finishResolve(sanitizeListValue(helper.listValue));
          return true;
        }
        return false;
      };

      const onNumeric = () => {
        if (settled) return;
        if (typeof helper.numericValue === 'number' && Number.isFinite(helper.numericValue)) {
          finishResolve(Object.is(helper.numericValue, -0) ? 0 : helper.numericValue);
          return;
        }
        if (checkList()) {
          return;
        }
        if (listSettleTimer === undefined) {
          listSettleTimer = setTimeout(() => {
            if (settled) return;
            if (!checkList()) {
              finishResolve(null);
            }
          }, EVAL_LIST_SETTLE_MS);
        }
      };

      const onList = () => {
        if (settled) return;
        checkList();
      };

      pendingCancellers.add(cancelOnDestroy);
      timeoutTimer = setTimeout(() => {
        finishReject(
          new CalculatorError(
            'EVALUATION_TIMEOUT',
            `Timed out after ${timeoutMs}ms waiting for HelperExpression evaluation.`,
          ),
        );
      }, timeoutMs);

      try {
        helper.observe(numProp, onNumeric);
        if (!settled) {
          helper.observe(listProp, onList);
        }
        // Handle engines/mocks that populate HelperExpression synchronously without firing observers.
        if (!settled) {
          if (typeof helper.numericValue === 'number' && Number.isFinite(helper.numericValue)) {
            finishResolve(Object.is(helper.numericValue, -0) ? 0 : helper.numericValue);
          } else if (Array.isArray(helper.listValue)) {
            finishResolve(sanitizeListValue(helper.listValue));
          }
        }
      } catch (err) {
        finishReject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  function stopTicker(clearError = true): void {
    tickerSeq += 1;
    const running = activeTicker;
    activeTicker = null;
    if (running) {
      if (running.timer !== undefined) {
        clearTimeout(running.timer);
        running.timer = undefined;
      }
      for (const wake of Array.from(running.valueWaiters)) {
        wake();
      }
      running.valueWaiters.clear();
      try {
        running.helper.unobserve(running.observerName);
      } catch {
        // Ignore teardown error.
      }
    }
    if (clearError) {
      tickerError = null;
    }
  }

  function haltTickerWithError(message: string): void {
    stopTicker(false);
    tickerError = message;
    if (tickerConfig) {
      tickerConfig = { ...tickerConfig, playing: false };
    }
    warnDiagnostics([message]);
    safeOnChange();
  }

  function waitForTickerValueUpdate(
    state: ActiveTicker,
    seqBefore: number,
    waitMs: number,
  ): Promise<void> {
    if (state.observedSeq > seqBefore || activeTicker?.token !== state.token || destroyed) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        state.valueWaiters.delete(done);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      state.valueWaiters.add(done);
    });
  }

  function scheduleNextTick(state: ActiveTicker, delayMs: number): void {
    if (destroyed || activeTicker?.token !== state.token) return;
    const boundedDelay = Math.max(MIN_TICKER_INTERVAL_MS, Math.round(delayMs));
    state.timer = setTimeout(() => {
      state.timer = undefined;
      void runTickerStep(state);
    }, boundedDelay);
  }

  async function runTickerStep(state: ActiveTicker): Promise<void> {
    if (destroyed || activeTicker?.token !== state.token) return;
    const tickStart = Date.now();

    if (state.steps >= MAX_TICKER_STEPS) {
      haltTickerWithError(
        `Host-side ticker stopped after reaching maximum step bound (${MAX_TICKER_STEPS} steps).`,
      );
      return;
    }
    if (tickStart - state.startedAt >= MAX_TICKER_DURATION_MS) {
      haltTickerWithError(
        `Host-side ticker stopped after reaching maximum duration bound (${MAX_TICKER_DURATION_MS}ms).`,
      );
      return;
    }

    let found: { id: string; latex: string };
    try {
      found = findScalarExpressionByTarget(readRawExpressions(), state.target);
    } catch (err) {
      haltTickerWithError(err instanceof Error ? err.message : String(err));
      return;
    }
    state.targetId = found.id;

    if (Array.isArray(state.helper.listValue)) {
      haltTickerWithError(
        `Host-side ticker expression "${state.rhsLatex}" evaluated to a list; expected a finite scalar number.`,
      );
      return;
    }

    const nextValue = state.helper.numericValue;
    if (typeof nextValue !== 'number' || !Number.isFinite(nextValue)) {
      haltTickerWithError(
        `Host-side ticker expression "${state.rhsLatex}" evaluated to a non-finite or undefined value.`,
      );
      return;
    }

    const nextLatex = `${state.target}=${formatLatexNumber(nextValue)}`;
    const seqBefore = state.observedSeq;

    try {
      withSuppressedEcho(() => {
        calc.setExpression({ id: state.targetId, latex: nextLatex });
      });
    } catch (err) {
      haltTickerWithError(
        `Host-side ticker failed to update "${state.target}": ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }

    state.steps += 1;
    safeOnChange(true);

    const waitBudget = Math.min(state.intervalMs, TICKER_VALUE_WAIT_MS);
    await waitForTickerValueUpdate(state, seqBefore, waitBudget);

    if (destroyed || activeTicker?.token !== state.token) return;
    const elapsed = Date.now() - tickStart;
    scheduleNextTick(state, state.intervalMs - elapsed);
  }

  async function validateAndStartTicker(ticker: Ticker): Promise<void> {
    const genBefore = tickerSeq;
    const assertNotSuperseded = () => {
      assertAlive();
      if (tickerSeq !== genBefore) {
        throw new CalculatorError('INVALID_TICKER', 'Ticker start was superseded.');
      }
    };

    const parsed = parseSimpleAction(ticker.handlerLatex);
    const targetExpr = findScalarExpressionByTarget(readRawExpressions(), parsed.target);

    const trimmedStep = ticker.minStepLatex.trim();
    let rawMs: number;
    if (trimmedStep === '') {
      rawMs = 0;
    } else {
      const literal = parsePlainFiniteNumber(trimmedStep);
      if (literal !== null) {
        rawMs = literal;
      } else {
        const evaluated = await observeHelperOnce(trimmedStep, TICKER_INIT_TIMEOUT_MS);
        assertNotSuperseded();
        if (typeof evaluated !== 'number' || !Number.isFinite(evaluated)) {
          throw new CalculatorError(
            'INVALID_TICKER',
            `Invalid ticker minStepLatex "${ticker.minStepLatex}": expected a finite number of milliseconds.`,
          );
        }
        rawMs = evaluated;
      }
    }

    const { intervalMs, clamped } = normalizeTickerIntervalMs(rawMs, ticker.minStepLatex);
    if (clamped) {
      warnDiagnostics([
        `Ticker minStepLatex "${ticker.minStepLatex}" is below the ${MIN_TICKER_INTERVAL_MS}ms floor and was clamped to ${intervalMs}ms.`,
      ]);
    }

    // Probe RHS via HelperExpression before committing to the new ticker session.
    const initialEval = await observeHelperOnce(parsed.rhsLatex, TICKER_INIT_TIMEOUT_MS);
    assertNotSuperseded();
    if (typeof initialEval !== 'number' || !Number.isFinite(initialEval)) {
      throw new CalculatorError(
        'INVALID_TICKER',
        `Host-side ticker expression "${parsed.rhsLatex}" must evaluate to a finite scalar number.`,
      );
    }

    stopTicker(true);
    const token = tickerSeq;
    const observerName = `numericValue.mcpTicker${token}`;
    const helper = calc.HelperExpression({ latex: parsed.rhsLatex });

    const state: ActiveTicker = {
      token,
      target: parsed.target,
      targetId: targetExpr.id,
      rhsLatex: parsed.rhsLatex,
      intervalMs,
      helper,
      observerName,
      timer: undefined,
      steps: 0,
      startedAt: Date.now(),
      observedSeq: 0,
      valueWaiters: new Set(),
    };

    activeTicker = state;
    try {
      helper.observe(observerName, () => {
        if (destroyed || activeTicker?.token !== token) return;
        state.observedSeq += 1;
        for (const wake of Array.from(state.valueWaiters)) {
          wake();
        }
        state.valueWaiters.clear();
      });
    } catch (err) {
      if (activeTicker?.token === token) stopTicker(false);
      throw err;
    }

    // If the engine hasn't populated numericValue on the persistent helper yet,
    // wait briefly for the initial observation to arrive.
    if (
      Array.isArray(helper.listValue) ||
      typeof helper.numericValue !== 'number' ||
      !Number.isFinite(helper.numericValue)
    ) {
      await waitForTickerValueUpdate(state, 0, TICKER_INIT_TIMEOUT_MS);
      if (destroyed) {
        if (activeTicker?.token === token) stopTicker(false);
        else {
          try {
            helper.unobserve(observerName);
          } catch {
            // Ignore.
          }
        }
        throw new CalculatorError('DESTROYED', 'Calculator instance has been destroyed.');
      }
      if (activeTicker?.token !== token) {
        try {
          helper.unobserve(observerName);
        } catch {
          // Ignore.
        }
        throw new CalculatorError('INVALID_TICKER', 'Ticker start was superseded.');
      }
      if (
        Array.isArray(helper.listValue) ||
        typeof helper.numericValue !== 'number' ||
        !Number.isFinite(helper.numericValue)
      ) {
        stopTicker(false);
        throw new CalculatorError(
          'INVALID_TICKER',
          `Host-side ticker expression "${parsed.rhsLatex}" did not produce a finite scalar value.`,
        );
      }
    }

    if (activeTicker?.token !== token) {
      throw new CalculatorError('INVALID_TICKER', 'Ticker start was superseded.');
    }
    tickerConfig = { ...ticker, playing: true };
    tickerError = null;
    scheduleNextTick(state, intervalMs);
  }

  function read(): Frame {
    assertAlive();
    const rawState = calc.getState();
    const nativeState: Record<string, unknown> = isPlainObject(rawState) ? rawState : {};
    const mappedExpressions: GraphExpression[] = [];
    for (const rawExpr of readRawExpressions()) {
      const mapped = mapExpressionFromDesmos(rawExpr);
      if (mapped) {
        mappedExpressions.push(controls.project(mapped));
      }
    }
    const expressions = sanitizeFolderRefs(mappedExpressions);
    const viewport = readViewport();
    const settings = mapSettingsFromDesmos(calc.settings);
    // HelperExpression may have analysis rows of its own. Keep them private.
    const visibleIds = new Set(expressions.map((e) => e.id));
    const analysis = mapAnalysis(
      Object.fromEntries(
        Object.entries(calc.expressionAnalysis ?? {}).filter(([id]) => visibleIds.has(id)),
      ),
      buildExtraDiagnostics(),
    );

    const spec: GraphSpec = {
      ...extractGraphMeta(graphMeta as GraphSpec),
      expressions,
      viewport,
      settings,
      ...(tickerConfig !== undefined ? { ticker: cloneTicker(tickerConfig) } : {}),
    };

    return { spec, nativeState, analysis };
  }

  async function restore(spec: GraphSpec, nativeState?: Record<string, unknown> | null): Promise<Frame> {
    assertAlive();
    stopTicker(true);
    restoreDiagnostics.clear();
    graphMeta = extractGraphMeta(spec);

    const versionBefore = analysisVersion;
    const prevDegreeMode = calc.settings?.degreeMode;
    const prevMathKey = mathFingerprint(readRawExpressions());
    const expectedIds = spec.expressions
      .filter((e) => e.type === 'expression' || e.type === 'table')
      .map((e) => e.id);

    let usedNativeState = false;
    const hasUsableNativeState = isPlainObject(nativeState) && Object.keys(nativeState).length > 0;

    if (hasUsableNativeState) {
      try {
        withSuppressedEcho(() => {
          calc.setState(nativeState, { allowUndo: false });
        });
        usedNativeState = true;
      } catch (err) {
        warnDiagnostics([
          `Failed to restore opaque nativeState; falling back to GraphSpec reconstruction: ${err instanceof Error ? err.message : String(err)}`,
        ]);
      }
    }

    if (!usedNativeState) {
      const targetBounds = assertValidBounds(spec.viewport, 'restore viewport');
      const mappedSettings = mapSettingsToDesmos(spec.settings, desmos);
      warnDiagnostics(mappedSettings.warnings);

      const toSet: DesmosExpressionState[] = [];
      const nextMappedById = new Map<string, DesmosExpressionState>();

      for (const expr of spec.expressions) {
        const mapped = mapExpressionToDesmos(expr, desmos);
        warnDiagnostics(mapped.warnings);
        if (mapped.value === null) {
          restoreDiagnostics.set(expr.id, {
            isError: true,
            errorMessage:
              mapped.warnings[0] ??
              `Expression "${expr.id}" is not supported via documented Desmos API v${DESMOS_API_VERSION}.`,
            isGraphable: false,
          });
          continue;
        }
        toSet.push(mapped.value);
        nextMappedById.set(expr.id, mapped.value);
      }

      withSuppressedEcho(() => {
        calc.setBlank({ allowUndo: false });
        if (Object.keys(mappedSettings.value).length > 0) {
          calc.updateSettings(mappedSettings.value);
        }
        calc.setMathBounds(targetBounds);
        if (toSet.length > 0) {
          calc.setExpressions(toSet);
        }
      });
      lastViewport = { ...targetBounds };
      lastMappedById = nextMappedById;
    } else {
      lastMappedById = new Map<string, DesmosExpressionState>();
      for (const expr of spec.expressions) {
        const mapped = mapExpressionToDesmos(expr, desmos);
        if (mapped.value !== null) {
          lastMappedById.set(expr.id, mapped.value);
        }
      }
    }

    const activeExpectedIds = expectedIds.filter((id) => !restoreDiagnostics.has(id));
    const didMathChange =
      !usedNativeState ||
      calc.settings?.degreeMode !== prevDegreeMode ||
      mathFingerprint(readRawExpressions()) !== prevMathKey;
    const requireFresh = activeExpectedIds.length > 0 && didMathChange;
    await waitForAnalysis(versionBefore, activeExpectedIds, requireFresh, requireFresh);
    assertAlive();

    tickerConfig = cloneTicker(spec.ticker);
    if (tickerConfig?.playing) {
      try {
        await validateAndStartTicker(tickerConfig);
      } catch (err) {
        if (destroyed) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        tickerConfig = { ...tickerConfig, playing: false };
        tickerError = msg;
        warnDiagnostics([`Ticker could not be started on restore: ${msg}`]);
      }
    }

    return read();
  }

  async function apply(spec: GraphSpec, operations: Operation[]): Promise<Frame> {
    assertAlive();
    graphMeta = extractGraphMeta(spec);

    const restart = activeTicker !== null;
    if (restart) stopTicker();
    const touchedIds = touchedExpressionIds(operations);
    const currentRawList = readRawExpressions();
    const currentById = new Map<string, DesmosExpressionState>();
    for (const raw of currentRawList) {
      currentById.set(raw.id, raw);
    }

    const targetIds = new Set<string>(spec.expressions.map((e) => e.id));
    const toRemoveIds: string[] = [];
    for (const raw of currentRawList) {
      if (!targetIds.has(raw.id) && touchedIds.has(raw.id)) {
        toRemoveIds.push(raw.id);
      }
    }

    const typeChangeIds: string[] = [];
    const toSet: DesmosExpressionState[] = [];
    const nextMappedById = new Map<string, DesmosExpressionState>();
    const changedAnalysisIds: string[] = [];
    const changedMathIds: string[] = [];

    for (const expr of spec.expressions) {
      const existing = currentById.get(expr.id);
      const prevTarget = lastMappedById.get(expr.id);
      const mapped = mapExpressionToDesmos(expr, desmos);

      if (mapped.value === null) {
        const shouldFail = touchedIds.has(expr.id) || !existing || existing.type !== 'folder';
        if (shouldFail) {
          throw new CalculatorError(
            'UNSUPPORTED_CAPABILITY',
            mapped.warnings[0] ??
              `Expression "${expr.id}" uses type "${expr.type}", which is not supported via documented Desmos API v${DESMOS_API_VERSION} setExpression.`,
          );
        }
        continue;
      }

      if (touchedIds.has(expr.id) || !existing) {
        warnDiagnostics(mapped.warnings);
      }

      nextMappedById.set(expr.id, mapped.value);
      restoreDiagnostics.delete(expr.id);

      if (existing && !touchedIds.has(expr.id)) continue;
      if (!existing) {
        toSet.push(mapped.value);
        if (expr.type === 'expression' || expr.type === 'table') {
          changedAnalysisIds.push(expr.id);
          changedMathIds.push(expr.id);
        }
        continue;
      }

      const existingType = existing.type ?? 'expression';
      if (existingType !== expr.type) {
        typeChangeIds.push(expr.id);
        toSet.push(mapped.value);
        if (expr.type === 'expression' || expr.type === 'table') {
          changedAnalysisIds.push(expr.id);
          changedMathIds.push(expr.id);
        }
        continue;
      }

      const normalizedExistingSpec = mapExpressionFromDesmos(existing);
      const normalizedExisting = normalizedExistingSpec
        ? (mapExpressionToDesmos(normalizedExistingSpec, desmos).value ?? existing)
        : existing;
      const patch = diffExpressionState(normalizedExisting, mapped.value, prevTarget);
      if (patch !== null) {
        toSet.push(patch);
        if (expr.type === 'expression' || expr.type === 'table') {
          changedAnalysisIds.push(expr.id);
          if (
            Object.prototype.hasOwnProperty.call(patch, 'latex') ||
            Object.prototype.hasOwnProperty.call(patch, 'parametricDomain') ||
            Object.prototype.hasOwnProperty.call(patch, 'polarDomain') ||
            (Object.prototype.hasOwnProperty.call(patch, 'columns') &&
              !columnsMathEqual(existing.columns, mapped.value.columns))
          ) {
            changedMathIds.push(expr.id);
          }
        }
      }
    }

    for (const removedId of toRemoveIds) {
      restoreDiagnostics.delete(removedId);
    }

    const mappedSettings = mapSettingsToDesmos(spec.settings, desmos);
    if (operationsInclude(operations, 'update_settings')) {
      warnDiagnostics(mappedSettings.warnings);
    }
    const settingsDiff = diffSettings(mappedSettings.value, calc.settings);
    const hasSettingsChange = Object.keys(settingsDiff).length > 0;
    const degreeModeChanged = Object.prototype.hasOwnProperty.call(settingsDiff, 'degreeMode');

    const currentBounds = readViewport();
    const shouldUpdateViewport =
      operationsInclude(operations, 'set_viewport') || !boundsEqual(currentBounds, spec.viewport);
    const targetBounds = shouldUpdateViewport ? assertValidBounds(spec.viewport, 'viewport') : null;

    const versionBefore = analysisVersion;

    withSuppressedEcho(() => {
      const allRemovals = [...toRemoveIds, ...typeChangeIds];
      if (allRemovals.length > 0) {
        calc.removeExpressions(allRemovals.map((id) => ({ id })));
      }
      if (toSet.length > 0) {
        calc.setExpressions(toSet);
      }
      if (hasSettingsChange) {
        calc.updateSettings(settingsDiff);
      }
      if (targetBounds !== null) {
        calc.setMathBounds(targetBounds);
        lastViewport = { ...targetBounds };
      }
    });

    lastMappedById = nextMappedById;

    const removedMathExpr = toRemoveIds.some((id) => {
      const type = currentById.get(id)?.type ?? 'expression';
      return type === 'expression' || type === 'table';
    });
    const allAnalysisIds = spec.expressions
      .filter((e) => e.type === 'expression' || e.type === 'table')
      .map((e) => e.id);
    const expectedAnalysisIds =
      degreeModeChanged || removedMathExpr ? allAnalysisIds : changedAnalysisIds;
    const requireFresh =
      degreeModeChanged || removedMathExpr ? allAnalysisIds.length > 0 : changedMathIds.length > 0;

    await waitForAnalysis(versionBefore, expectedAnalysisIds, requireFresh, requireFresh);
    assertAlive();

    const tickerOpRequested = operationsInclude(operations, 'configure_ticker');
    const tickerChanged =
      restart ||
      tickerOpRequested ||
      JSON.stringify(spec.ticker ?? null) !== JSON.stringify(tickerConfig ?? null);

    if (tickerChanged) {
      if (!spec.ticker || !spec.ticker.playing) {
        stopTicker(true);
        tickerConfig = cloneTicker(spec.ticker);
      } else {
        try {
          await validateAndStartTicker(spec.ticker);
        } catch (err) {
          if (destroyed || activeTicker !== null) throw err;
          if (restart && !tickerOpRequested) {
            haltTickerWithError(err instanceof Error ? err.message : String(err));
            return read();
          }
          if (!activeTicker) {
            tickerError = err instanceof Error ? err.message : String(err);
          }
          throw err;
        }
      }
    } else if (activeTicker) {
      // Ensure the active ticker's target still exists after expression mutations.
      try {
        const found = findScalarExpressionByTarget(readRawExpressions(), activeTicker.target);
        activeTicker.targetId = found.id;
      } catch (err) {
        haltTickerWithError(err instanceof Error ? err.message : String(err));
      }
    }

    return read();
  }

  async function evaluate(latex: string): Promise<number | number[] | null> {
    assertAlive();
    if (typeof latex !== 'string') {
      throw new CalculatorError('INVALID_INPUT', 'evaluate() requires a LaTeX string.');
    }
    const trimmed = latex.trim();
    if (!trimmed) {
      throw new CalculatorError('INVALID_INPUT', 'evaluate() requires non-empty LaTeX.');
    }
    if (trimmed.length > MAX_EVAL_LATEX_LENGTH) {
      throw new CalculatorError(
        'INVALID_INPUT',
        `evaluate() LaTeX exceeds maximum length of ${MAX_EVAL_LATEX_LENGTH} characters.`,
      );
    }
    return observeHelperOnce(trimmed, EVAL_TIMEOUT_MS);
  }

  async function screenshot(options: {
    width?: number;
    height?: number;
    targetPixelRatio?: number;
    mathBounds?: Bounds;
    format?: 'png' | 'svg';
  }): Promise<string> {
    assertAlive();
    const format: 'png' | 'svg' = options.format ?? 'png';
    if (format !== 'png' && format !== 'svg') {
      throw new CalculatorError('INVALID_INPUT', `Unsupported screenshot format "${String(format)}".`);
    }

    const opts: DesmosScreenshotOptions = {
      format,
      mode: 'contain',
      showLabels: true,
    };

    if (options.width !== undefined) {
      if (
        !Number.isInteger(options.width) ||
        options.width < 1 ||
        options.width > MAX_SCREENSHOT_DIMENSION
      ) {
        throw new CalculatorError(
          'INVALID_INPUT',
          `Screenshot width must be an integer between 1 and ${MAX_SCREENSHOT_DIMENSION}.`,
        );
      }
      opts.width = options.width;
    }

    if (options.height !== undefined) {
      if (
        !Number.isInteger(options.height) ||
        options.height < 1 ||
        options.height > MAX_SCREENSHOT_DIMENSION
      ) {
        throw new CalculatorError(
          'INVALID_INPUT',
          `Screenshot height must be an integer between 1 and ${MAX_SCREENSHOT_DIMENSION}.`,
        );
      }
      opts.height = options.height;
    }

    if (options.targetPixelRatio !== undefined) {
      if (
        !Number.isFinite(options.targetPixelRatio) ||
        options.targetPixelRatio < MIN_SCREENSHOT_PIXEL_RATIO ||
        options.targetPixelRatio > MAX_SCREENSHOT_PIXEL_RATIO
      ) {
        throw new CalculatorError(
          'INVALID_INPUT',
          `Screenshot targetPixelRatio must be between ${MIN_SCREENSHOT_PIXEL_RATIO} and ${MAX_SCREENSHOT_PIXEL_RATIO}.`,
        );
      }
      opts.targetPixelRatio = options.targetPixelRatio;
    }

    if (options.mathBounds !== undefined) {
      opts.mathBounds = assertValidBounds(options.mathBounds, 'screenshot mathBounds');
    }

    return new Promise<string>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        pendingCancellers.delete(cancelOnDestroy);
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
      };

      const cancelOnDestroy = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new CalculatorError('DESTROYED', 'Calculator was destroyed during screenshot capture.'));
      };

      pendingCancellers.add(cancelOnDestroy);
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new CalculatorError(
            'SCREENSHOT_FAILED',
            `Timed out after ${SCREENSHOT_TIMEOUT_MS}ms waiting for Desmos asyncScreenshot.`,
          ),
        );
      }, SCREENSHOT_TIMEOUT_MS);

      try {
        calc.asyncScreenshot(opts, (dataUri: string) => {
          if (settled) return;
          settled = true;
          cleanup();
          try {
            resolve(normalizeScreenshotToBase64(dataUri, format));
          } catch (err) {
            reject(err);
          }
        });
      } catch (err) {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new CalculatorError(
            'SCREENSHOT_FAILED',
            `Desmos asyncScreenshot failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });
  }

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    controls.destroy();

    stopTicker(true);

    for (const cancel of Array.from(pendingCancellers)) {
      cancel();
    }
    pendingCancellers.clear();
    analysisListeners.clear();
    restoreDiagnostics.clear();

    try {
      calc.unobserveEvent(CHANGE_EVENT_NS);
    } catch {
      // Ignore teardown errors.
    }
    try {
      calc.unobserve(ANALYSIS_PROP_NS);
    } catch {
      // Ignore teardown errors.
    }
    try {
      calc.destroy();
    } catch {
      // Ignore teardown errors.
    }
  }

  // Subscribe once using namespaced observers so we never clobber external observers.
  calc.observe(ANALYSIS_PROP_NS, () => {
    if (destroyed) return;
    notifyAnalysisListeners();
  });

  calc.observeEvent(CHANGE_EVENT_NS, (_eventName: string, event?: DesmosChangeEvent) => {
    if (destroyed || apiMutationDepth > 0) return;
    if (event?.isUserInitiated === true) {
      safeOnChange();
      return;
    }
    // Non-user change outside API mutation: forward only for native slider animations.
    if (event?.isUserInitiated === false) {
      if (hasPlayingSlider()) {
        safeOnChange(true);
      }
      return;
    }
    // Fallback when event metadata is omitted outside API mutation.
    safeOnChange();
  });

  const controls = new Controls(
    element,
    calc,
    evaluate,
    (patches) => withSuppressedEcho(() => calc.setExpressions(patches)),
    safeOnChange,
  );
  return {
    read,
    async restore(spec, nativeState) {
      await restore(controls.prepare(spec), nativeState);
      await controls.start(spec);
      return read();
    },
    async apply(spec, ops) {
      await apply(controls.prepare(spec), ops);
      await controls.start(spec);
      return read();
    },
    evaluate,
    screenshot,
    destroy,
  };
}
