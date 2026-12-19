import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  ExpressionAnalysis,
  GraphSpec,
  type Bounds,
  type GraphSpec as GraphSpecType,
  type Operation,
} from '../src/domain.js';
import { createCalculator } from '../web/calculator.js';
import {
  CalculatorError,
  DESMOS_SCRIPT_BASE_URL,
  diffExpressionState,
  diffSettings,
  findScalarExpressionByTarget,
  formatLatexNumber,
  mapExpressionFromDesmos,
  mapExpressionToDesmos,
  mapSettingsFromDesmos,
  mapSettingsToDesmos,
  normalizeScreenshotToBase64,
  normalizeTickerIntervalMs,
  parseSimpleAction,
  resetDesmosLoaderCacheForTests,
  sanitizeFolderRefs,
  type DesmosCalculatorInstance,
  type DesmosChangeEvent,
  type DesmosExpressionAnalysis,
  type DesmosExpressionState,
  type DesmosHelperExpression,
  type DesmosNamespace,
  type DesmosScreenshotOptions,
} from '../web/helpers.js';

// ---------------------------------------------------------------------------
// Minimal documented-API Desmos mock (for unit tests only; NOT live Desmos)
// ---------------------------------------------------------------------------

interface MockHelperRecord {
  latex: string;
  helper: DesmosHelperExpression;
  observers: Map<string, () => void>;
  unobserved: string[];
}

class MockDesmosCalculator implements DesmosCalculatorInstance {
  expressions: DesmosExpressionState[] = [];
  settings: Record<string, unknown> = { degreeMode: false, showGrid: true };
  graphpaperBounds = {
    mathCoordinates: { left: -10, right: 10, bottom: -10, top: 10, width: 20, height: 20 },
  };
  expressionAnalysis: Record<string, DesmosExpressionAnalysis> = {};
  helpers: MockHelperRecord[] = [];
  calls: Array<{ method: string; args: unknown[] }> = [];
  destroyed = false;
  failSetState = false;
  emitEchoOnApi = true;
  autoAnalyze = true;
  evalHook?: (latex: string, record: MockHelperRecord) => void;
  screenshotHook?: (options: DesmosScreenshotOptions, callback: (dataUri: string) => void) => void;

  private propObservers = new Map<string, () => void>();
  private eventObservers = new Map<string, (eventName: string, event?: DesmosChangeEvent) => void>();

  private emitProp(baseProp: string): void {
    for (const [name, cb] of this.propObservers.entries()) {
      if (name === baseProp || name.startsWith(`${baseProp}.`)) {
        cb();
      }
    }
  }

  emitChange(event: DesmosChangeEvent): void {
    for (const [name, cb] of this.eventObservers.entries()) {
      if (name === 'change' || name.startsWith('change.')) {
        cb('change', event);
      }
    }
  }

  private refreshMockAnalysis(changedIds?: string[]): void {
    if (!this.autoAnalyze) return;
    const ids = changedIds ?? this.expressions.map((e) => e.id);
    const next: Record<string, DesmosExpressionAnalysis> = { ...this.expressionAnalysis };
    const existingIds = new Set(this.expressions.map((e) => e.id));
    for (const id of Object.keys(next)) {
      if (!existingIds.has(id)) {
        delete next[id];
      }
    }
    for (const id of ids) {
      const expr = this.expressions.find((e) => e.id === id);
      if (!expr) continue;
      if ((expr.type ?? 'expression') === 'text') continue;
      next[id] = {
        isError: typeof expr.latex === 'string' && expr.latex.includes('BAD'),
        errorMessage:
          typeof expr.latex === 'string' && expr.latex.includes('BAD') ? 'Mock syntax error' : undefined,
        isGraphable: (expr.type ?? 'expression') === 'expression' && !(expr.latex ?? '').includes('='),
      };
    }
    this.expressionAnalysis = next;
    queueMicrotask(() => {
      if (!this.destroyed) {
        this.emitProp('expressionAnalysis');
      }
    });
  }

  private refreshHelpers(): void {
    for (const rec of this.helpers) {
      if (rec.observers.size === 0) continue;
      const val = this.evalMockLatex(rec.latex);
      if (typeof val === 'number') {
        rec.helper.numericValue = val;
        rec.helper.listValue = undefined;
        for (const [k, cb] of rec.observers.entries()) {
          if (k.startsWith('numericValue')) cb();
        }
      }
    }
  }

  private evalMockLatex(latex: string): number | number[] | null {
    const trimmed = latex.trim();
    if (trimmed === '1/0' || trimmed === '\\text{undef}') return Number.NaN;
    if (trimmed === '-0') return -0;
    if (trimmed === '[1,2,3]') return [1, 2, 3];
    if (trimmed === '[1, 2, 3]') return [1, 2, 3];
    if (trimmed === '1000/20') return 50;

    // Simple numeric literal
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
      return Number(trimmed);
    }

    // Simple "var + delta" or "var - delta" against mock scalar expressions
    const arith = /^([a-zA-Z](?:_[a-zA-Z0-9]+)?)\s*([+-])\s*(\d+\.?\d*|\.\d+)$/.exec(trimmed);
    if (arith) {
      const targetExpr = this.expressions.find(
        (e) => (e.type ?? 'expression') === 'expression' && e.latex?.startsWith(`${arith[1]}=`),
      );
      if (targetExpr?.latex) {
        const rhs = Number(targetExpr.latex.slice(arith[1].length + 1));
        if (Number.isFinite(rhs)) {
          const delta = Number(arith[3]);
          return arith[2] === '+' ? rhs + delta : rhs - delta;
        }
      }
    }

    return null;
  }

  getState(): Record<string, unknown> {
    this.calls.push({ method: 'getState', args: [] });
    return {
      version: 11,
      graph: {
        viewport: { ...this.graphpaperBounds.mathCoordinates },
        degreeMode: this.settings.degreeMode,
        showGrid: this.settings.showGrid,
      },
      expressions: { list: structuredClone(this.expressions) },
    };
  }

  setState(
    state: Record<string, unknown>,
    options?: { allowUndo?: boolean; remapColors?: boolean },
  ): void {
    this.calls.push({ method: 'setState', args: [state, options] });
    if (this.failSetState) {
      throw new Error('Corrupt native state');
    }
    const graph = state.graph as Record<string, unknown> | undefined;
    if (graph && typeof graph.degreeMode === 'boolean') {
      this.settings.degreeMode = graph.degreeMode;
    }
    if (graph && typeof graph.showGrid === 'boolean') {
      this.settings.showGrid = graph.showGrid;
    }
    const exprs = state.expressions as { list?: DesmosExpressionState[] } | undefined;
    if (Array.isArray(exprs?.list)) {
      this.expressions = structuredClone(exprs.list);
    }
    if (this.emitEchoOnApi) {
      this.emitChange({ isUserInitiated: false });
    }
    this.refreshMockAnalysis();
  }

  setBlank(options?: { allowUndo?: boolean }): void {
    this.calls.push({ method: 'setBlank', args: [options] });
    this.expressions = [];
    this.expressionAnalysis = {};
    this.settings = { degreeMode: false, showGrid: true };
    if (this.emitEchoOnApi) {
      this.emitChange({ isUserInitiated: false });
    }
    this.refreshMockAnalysis([]);
  }

  getExpressions(): DesmosExpressionState[] {
    return structuredClone(this.expressions);
  }

  setExpression(expressionState: DesmosExpressionState): void {
    this.calls.push({ method: 'setExpression', args: [structuredClone(expressionState)] });
    const idx = this.expressions.findIndex((e) => e.id === expressionState.id);
    if (idx >= 0) {
      const merged: DesmosExpressionState = { ...this.expressions[idx], ...expressionState };
      this.expressions[idx] = merged;
    } else {
      this.expressions.push({
        type: 'expression',
        ...structuredClone(expressionState),
      });
    }
    if (this.emitEchoOnApi) {
      this.emitChange({ isUserInitiated: false });
    }
    this.refreshHelpers();
    this.refreshMockAnalysis([expressionState.id]);
  }

  setExpressions(expressionStates: DesmosExpressionState[]): void {
    this.calls.push({ method: 'setExpressions', args: [structuredClone(expressionStates)] });
    const changedIds: string[] = [];
    for (const expr of expressionStates) {
      const idx = this.expressions.findIndex((e) => e.id === expr.id);
      if (idx >= 0) {
        this.expressions[idx] = { ...this.expressions[idx], ...structuredClone(expr) };
      } else {
        this.expressions.push({ type: 'expression', ...structuredClone(expr) });
      }
      changedIds.push(expr.id);
    }
    if (this.emitEchoOnApi) {
      this.emitChange({ isUserInitiated: false });
    }
    this.refreshHelpers();
    this.refreshMockAnalysis(changedIds);
  }

  removeExpression(expressionState: { id: string }): void {
    this.calls.push({ method: 'removeExpression', args: [expressionState] });
    this.expressions = this.expressions.filter((e) => e.id !== expressionState.id);
    if (this.emitEchoOnApi) {
      this.emitChange({ isUserInitiated: false });
    }
    this.refreshMockAnalysis([]);
  }

  removeExpressions(expressionStates: Array<{ id: string }>): void {
    this.calls.push({ method: 'removeExpressions', args: [expressionStates] });
    const removeSet = new Set(expressionStates.map((e) => e.id));
    this.expressions = this.expressions.filter((e) => !removeSet.has(e.id));
    if (this.emitEchoOnApi) {
      this.emitChange({ isUserInitiated: false });
    }
    this.refreshMockAnalysis([]);
  }

  setMathBounds(bounds: Bounds): void {
    this.calls.push({ method: 'setMathBounds', args: [bounds] });
    this.graphpaperBounds.mathCoordinates = {
      ...bounds,
      width: bounds.right - bounds.left,
      height: bounds.top - bounds.bottom,
    };
    if (this.emitEchoOnApi) {
      this.emitChange({ isUserInitiated: false });
    }
  }

  updateSettings(settings: Record<string, unknown>): void {
    this.calls.push({ method: 'updateSettings', args: [settings] });
    const degreeChanged =
      Object.prototype.hasOwnProperty.call(settings, 'degreeMode') &&
      settings.degreeMode !== this.settings.degreeMode;
    Object.assign(this.settings, settings);
    if (this.emitEchoOnApi) {
      this.emitChange({ isUserInitiated: false });
    }
    if (degreeChanged) {
      this.refreshMockAnalysis();
    }
  }

  HelperExpression(options: { latex: string }): DesmosHelperExpression {
    const observers = new Map<string, () => void>();
    const unobserved: string[] = [];
    const helper: DesmosHelperExpression = {
      numericValue: undefined,
      listValue: undefined,
      observe: (property: string, cb: () => void) => {
        observers.set(property, cb);
        if (this.evalHook) {
          this.evalHook(options.latex, record);
          return;
        }
        const val = this.evalMockLatex(options.latex);
        if (val === null) return;
        queueMicrotask(() => {
          if (!observers.has(property)) return;
          if (Array.isArray(val)) {
            helper.numericValue = Number.NaN;
            helper.listValue = val;
            if (property.startsWith('listValue')) cb();
          } else {
            helper.numericValue = val;
            if (property.startsWith('numericValue')) cb();
          }
        });
      },
      unobserve: (property: string) => {
        observers.delete(property);
        unobserved.push(property);
      },
    };
    const record: MockHelperRecord = { latex: options.latex, helper, observers, unobserved };
    this.helpers.push(record);
    return helper;
  }

  asyncScreenshot(options: DesmosScreenshotOptions, callback: (dataUri: string) => void): void {
    this.calls.push({ method: 'asyncScreenshot', args: [options] });
    if (this.screenshotHook) {
      this.screenshotHook(options, callback);
      return;
    }
    queueMicrotask(() => {
      if (options.format === 'svg') {
        callback('<svg xmlns="http://www.w3.org/2000/svg"><text>π ≈ 3.14</text></svg>');
      } else {
        callback('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB');
      }
    });
  }

  observe(property: string, callback: () => void): void {
    this.propObservers.set(property, callback);
  }

  unobserve(property: string): void {
    this.propObservers.delete(property);
  }

  observeEvent(
    eventName: string,
    callback: (eventName: string, event?: DesmosChangeEvent) => void,
  ): void {
    this.eventObservers.set(eventName, callback);
  }

  unobserveEvent(eventName: string): void {
    this.eventObservers.delete(eventName);
  }

  destroy(): void {
    this.destroyed = true;
    this.calls.push({ method: 'destroy', args: [] });
  }

  observerCounts(): { props: number; events: number } {
    return { props: this.propObservers.size, events: this.eventObservers.size };
  }
}

function makeBaseSpec(overrides?: Partial<GraphSpecType>): GraphSpecType {
  return {
    schemaVersion: '1.0',
    id: 'graph_test',
    title: 'Test Graph',
    calculatorType: '2d',
    expressions: [
      { id: 'a', type: 'expression', latex: 'a=1', sliderBounds: { min: '-5', max: '5', step: '0.1' } },
      { id: 'f', type: 'expression', latex: 'y=ax^2', color: '#2d70b3' },
    ],
    viewport: { left: -10, right: 10, bottom: -10, top: 10 },
    settings: { angleMode: 'radians', showGrid: true },
    ...overrides,
  };
}

function installMockDesmos(mock: MockDesmosCalculator): void {
  const ns: DesmosNamespace = {
    GraphingCalculator: () => mock,
    Styles: {
      POINT: 'POINT',
      OPEN: 'OPEN',
      CROSS: 'CROSS',
      SOLID: 'SOLID',
      DASHED: 'DASHED',
      DOTTED: 'DOTTED',
    },
    DragModes: { NONE: 'NONE', X: 'X', Y: 'Y', XY: 'XY', AUTO: 'AUTO' },
    LabelOrientations: {
      DEFAULT: 'DEFAULT',
      ABOVE: 'ABOVE',
      BELOW: 'BELOW',
      LEFT: 'LEFT',
      RIGHT: 'RIGHT',
    },
    AxisArrowModes: { NONE: 'NONE', POSITIVE: 'POSITIVE', BOTH: 'BOTH' },
  };
  (globalThis as { Desmos?: DesmosNamespace }).Desmos = ns;
}

function clearGlobalDesmos(): void {
  delete (globalThis as { Desmos?: DesmosNamespace }).Desmos;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Pure helper unit tests
// ---------------------------------------------------------------------------

describe('calculator helpers', () => {
  it('parses simple ticker actions and rejects unsupported syntax', () => {
    assert.deepStrictEqual(parseSimpleAction('t \\to t + 0.1'), {
      target: 't',
      rhsLatex: 't + 0.1',
    });
    assert.deepStrictEqual(parseSimpleAction('t -> \\operatorname{mod}(t + 0.1, 2\\pi)'), {
      target: 't',
      rhsLatex: '\\operatorname{mod}(t + 0.1, 2\\pi)',
    });
    assert.deepStrictEqual(parseSimpleAction('\\theta_{1} \\rightarrow \\theta_{1} + 0.05'), {
      target: '\\theta_{1}',
      rhsLatex: '\\theta_{1} + 0.05',
    });
    assert.deepStrictEqual(parseSimpleAction('a → 2a'), {
      target: 'a',
      rhsLatex: '2a',
    });

    for (const bad of [
      '',
      't = t + 1',
      'a -> a+1, b -> b+1',
      'a -> a+1; b -> b+1',
      'x -> x+1',
      'y -> y+1',
      'e -> e+1',
      '\\pi -> 3',
      't ->',
      't -> a = 1',
      't -> (a -> a+1)',
    ]) {
      assert.throws(
        () => parseSimpleAction(bad),
        (err: unknown) => err instanceof CalculatorError && err.code === 'INVALID_TICKER',
        `Expected INVALID_TICKER for "${bad}"`,
      );
    }
  });

  it('finds scalar ticker targets with subscript normalization and rejects missing/ambiguous', () => {
    const found = findScalarExpressionByTarget(
      [
        { id: 'note', type: 'text', text: 't_1 = 0' },
        { id: 't1', type: 'expression', latex: 't_{1} = 0' },
      ],
      't_1',
    );
    assert.equal(found.id, 't1');

    assert.throws(
      () => findScalarExpressionByTarget([], 't'),
      (err: unknown) => err instanceof CalculatorError && err.code === 'INVALID_TICKER',
    );
    assert.throws(
      () =>
        findScalarExpressionByTarget(
          [
            { id: 'a1', type: 'expression', latex: 't=0' },
            { id: 'a2', type: 'expression', latex: 't=1' },
          ],
          't',
        ),
      (err: unknown) => err instanceof CalculatorError && err.code === 'INVALID_TICKER',
    );
  });

  it('enforces ticker 16ms floor and bounds', () => {
    assert.deepStrictEqual(normalizeTickerIntervalMs(0, '0'), { intervalMs: 16, clamped: true });
    assert.deepStrictEqual(normalizeTickerIntervalMs(5, '5'), { intervalMs: 16, clamped: true });
    assert.deepStrictEqual(normalizeTickerIntervalMs(50, '50'), { intervalMs: 50, clamped: false });
    assert.throws(() => normalizeTickerIntervalMs(-1, '-1'));
    assert.throws(() => normalizeTickerIntervalMs(Number.NaN, 'x'));
    assert.throws(() => normalizeTickerIntervalMs(60_001, '60001'));
  });

  it('normalizes PNG and SVG screenshots to raw base64', () => {
    assert.equal(normalizeScreenshotToBase64('data:image/png;base64,QUJD', 'png'), 'QUJD');
    assert.equal(normalizeScreenshotToBase64('data:image/svg+xml;base64,PHN2Zz4=', 'svg'), 'PHN2Zz4=');

    const rawSvg = '<svg xmlns="http://www.w3.org/2000/svg"><text>π</text></svg>';
    const encoded = normalizeScreenshotToBase64(rawSvg, 'svg');
    assert.equal(Buffer.from(encoded, 'base64').toString('utf8'), rawSvg);

    const urlSvg = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(rawSvg)}`;
    assert.equal(
      Buffer.from(normalizeScreenshotToBase64(urlSvg, 'svg'), 'base64').toString('utf8'),
      rawSvg,
    );

    assert.throws(() => normalizeScreenshotToBase64('', 'png'));
    assert.throws(() => normalizeScreenshotToBase64('not-an-image!!', 'svg'));
  });

  it('formats LaTeX numbers without scientific e notation', () => {
    assert.equal(formatLatexNumber(-0), '0');
    assert.equal(formatLatexNumber(3.5), '3.5');
    assert.equal(formatLatexNumber(1e-7), '1\\cdot 10^{-7}');
  });

  it('maps settings and expressions and warns on undocumented fields', () => {
    const mappedSettings = mapSettingsToDesmos({
      angleMode: 'degrees',
      showGrid: false,
      xAxisLabel: 't',
      xAxisArrowMode: 'POSITIVE',
      fontSize: 18,
      invertedColors: true,
      squareAxes: true,
    });
    assert.deepStrictEqual(mappedSettings.value, {
      degreeMode: true,
      showGrid: false,
      xAxisLabel: 't',
      xAxisArrowMode: 'POSITIVE',
      fontSize: 18,
      invertedColors: true,
    });
    assert.ok(mappedSettings.warnings.some((w) => w.includes('squareAxes')));
    assert.deepStrictEqual(diffSettings(mappedSettings.value, { degreeMode: true, showGrid: true }), {
      showGrid: false,
      xAxisLabel: 't',
      xAxisArrowMode: 'POSITIVE',
      fontSize: 18,
      invertedColors: true,
    });
    assert.deepStrictEqual(mapSettingsFromDesmos(mappedSettings.value), {
      angleMode: 'degrees',
      showGrid: false,
      xAxisLabel: 't',
      xAxisArrowMode: 'POSITIVE',
      fontSize: 18,
      invertedColors: true,
    });

    const folderResult = mapExpressionToDesmos({ id: 'fld', type: 'folder', title: 'Group' });
    assert.equal(folderResult.value, null);
    assert.ok(folderResult.warnings.length > 0);

    const exprResult = mapExpressionToDesmos({
      id: 'p1',
      type: 'expression',
      latex: '(1,2)',
      pointStyle: 'OPEN',
      dragMode: 'XY',
      clickableInfo: { enabled: true, latex: 'a \\to a + 1' },
      animationMode: 'LOOP_FORWARD',
      animationSpeed: 2,
    });
    assert.ok(exprResult.warnings.some((w) => w.includes('dragMode')));
    assert.ok(exprResult.warnings.some((w) => w.includes('clickableInfo')));
    assert.ok(exprResult.warnings.some((w) => w.includes('animationMode')));
    assert.ok(exprResult.warnings.some((w) => w.includes('animationSpeed')));

    const fromDesmos = mapExpressionFromDesmos({
      id: 's1',
      type: 'expression',
      latex: 'a=1',
      sliderBounds: { min: -5, max: 5, step: 0.5 },
    });
    assert.deepStrictEqual(fromDesmos, {
      id: 's1',
      type: 'expression',
      latex: 'a=1',
      sliderBounds: { min: '-5', max: '5', step: '0.5' },
    });

    const patch = diffExpressionState(
      { id: 'f', type: 'expression', latex: 'y=x^2', color: '#2d70b3', label: 'Parabola' },
      { id: 'f', type: 'expression', latex: 'y=x^2', color: '#c74440' },
      { id: 'f', type: 'expression', latex: 'y=x^2', color: '#2d70b3', label: 'Parabola' },
    );
    assert.deepStrictEqual(patch, { id: 'f', color: '#c74440', label: '' });

    const sanitized = sanitizeFolderRefs([
      { id: 'e1', type: 'expression', latex: 'y=x', folderId: 'missing' },
    ]);
    assert.equal((sanitized[0] as { folderId?: string }).folderId, undefined);
  });
});

// ---------------------------------------------------------------------------
// createCalculator integration tests with mock Desmos API v1.12
// ---------------------------------------------------------------------------

describe('createCalculator (mock Desmos v1.12)', () => {
  let mock: MockDesmosCalculator;
  const fakeElement = {} as HTMLElement;

  beforeEach(() => {
    resetDesmosLoaderCacheForTests();
    mock = new MockDesmosCalculator();
    installMockDesmos(mock);
  });

  afterEach(() => {
    clearGlobalDesmos();
    resetDesmosLoaderCacheForTests();
  });

  it('rejects missing API key and script load errors without leaking the key', async () => {
    clearGlobalDesmos();
    await assert.rejects(
      () => createCalculator(fakeElement, '   ', () => {}),
      (err: unknown) => err instanceof CalculatorError && err.code === 'DESMOS_LOAD_FAILED',
    );

    const secretKey = 'super-secret-test-key-xyz';
    const listeners = new Map<string, () => void>();
    const fakeScript = {
      src: '',
      async: false,
      parentNode: { removeChild: () => {} },
      addEventListener: (ev: string, cb: () => void) => listeners.set(ev, cb),
      removeEventListener: (ev: string) => listeners.delete(ev),
    };
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
      head: {
        appendChild: (el: typeof fakeScript) => {
          assert.equal(el.src, `${DESMOS_SCRIPT_BASE_URL}?apiKey=${encodeURIComponent(secretKey)}`);
          queueMicrotask(() => listeners.get('error')?.());
        },
      },
      getElementsByTagName: () => [],
      createElement: () => fakeScript,
    };

    try {
      await assert.rejects(
        () => createCalculator(fakeElement, secretKey, () => {}),
        (err: unknown) => {
          assert.ok(err instanceof CalculatorError);
          assert.equal(err.code, 'DESMOS_LOAD_FAILED');
          assert.ok(!err.message.includes(secretKey), 'Error must not leak API key');
          return true;
        },
      );
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });

  it('restores from opaque nativeState and falls back to GraphSpec on corrupt nativeState', async () => {
    let changes = 0;
    const calc = await createCalculator(fakeElement, 'unused', () => {
      changes += 1;
    });

    const spec = makeBaseSpec();
    const opaqueState = {
      version: 11,
      graph: { degreeMode: true, showGrid: false },
      expressions: {
        list: [
          { id: 'a', type: 'expression', latex: 'a=2', sliderBounds: { min: -5, max: 5, step: 0.1 } },
          { id: 'f', type: 'expression', latex: 'y=ax^2', color: '#2d70b3' },
        ],
      },
    };
    const frame1 = await calc.restore(spec, opaqueState);
    assert.equal(changes, 0, 'restore must not echo onChange');
    assert.ok(mock.calls.some((c) => c.method === 'setState'));
    assert.equal(frame1.spec.settings.angleMode, 'degrees');
    GraphSpec.parse(frame1.spec);
    ExpressionAnalysis.parse(frame1.analysis);

    // Corrupt nativeState triggers fallback reconstruction from spec
    mock.failSetState = true;
    const frame2 = await calc.restore(
      makeBaseSpec({
        expressions: [
          { id: 'fld', type: 'folder', title: 'Notes' },
          { id: 'f', type: 'expression', latex: 'y=x^2' },
        ],
      }),
      { broken: true },
    );
    assert.ok(mock.calls.some((c) => c.method === 'setBlank'));
    assert.equal(frame2.spec.expressions.find((e) => e.id === 'fld')?.type, 'folder');
    assert.equal(frame2.analysis.f?.isError, false);
    assert.equal(changes, 0, 'fallback restore must not echo onChange');
    calc.destroy();
  });

  it('applies only changed fields, handles type changes, and enforces folder capability errors', async () => {
    let changes = 0;
    const calc = await createCalculator(fakeElement, 'unused', () => {
      changes += 1;
    });

    const initial = makeBaseSpec();
    await calc.restore(initial, null);
    mock.calls = [];

    // Re-apply identical spec -> zero mutations!
    await calc.apply(initial, []);
    assert.equal(
      mock.calls.filter((c) => c.method !== 'getState').length,
      0,
      'Unchanged apply must not send mutations',
    );

    // Color-only change sends only { id: 'f', color: '#c74440' }
    const recolored = makeBaseSpec({
      expressions: [
        initial.expressions[0],
        { id: 'f', type: 'expression', latex: 'y=ax^2', color: '#c74440' },
      ],
    });
    const ops: Operation[] = [{ op: 'set_color', expressionId: 'f', color: '#c74440' }];
    await calc.apply(recolored, ops);
    const setCalls = mock.calls.filter((c) => c.method === 'setExpressions');
    assert.equal(setCalls.length, 1);
    assert.deepStrictEqual(setCalls[0].args[0], [{ id: 'f', color: '#c74440' }]);
    assert.equal(
      mock.calls.some((c) => c.method === 'setMathBounds'),
      false,
    );
    assert.equal(
      mock.calls.some((c) => c.method === 'updateSettings'),
      false,
    );
    assert.equal(changes, 0, 'apply must not echo onChange');

    // Type change removes old ID before calling setExpressions
    mock.calls = [];
    const asTable = makeBaseSpec({
      expressions: [
        initial.expressions[0],
        {
          id: 'f',
          type: 'table',
          columns: [
            { latex: 'x_1', values: ['1', '2'] },
            { latex: 'y_1', values: ['2', '4'] },
          ],
        },
      ],
    });
    const tableFrame = await calc.apply(asTable, [
      {
        op: 'upsert_expression',
        expression: asTable.expressions[1],
      },
    ]);
    const removeIdx = mock.calls.findIndex((c) => c.method === 'removeExpressions');
    const setIdx = mock.calls.findIndex((c) => c.method === 'setExpressions');
    assert.ok(
      removeIdx >= 0 && setIdx > removeIdx,
      'removeExpressions must precede setExpressions on type change',
    );
    assert.equal(tableFrame.spec.expressions[1].type, 'table');
    GraphSpec.parse(tableFrame.spec);

    // The host can project visible folder headings, but not native collapsed groups
    await assert.rejects(
      () =>
        calc.apply(
          makeBaseSpec({
            expressions: [
              ...asTable.expressions,
              { id: 'fld', type: 'folder', title: 'F', collapsed: true },
            ],
          }),
          [{ op: 'add_expression', expression: { id: 'fld', type: 'folder', title: 'F' } }],
        ),
      (err: unknown) => err instanceof CalculatorError && err.code === 'UNSUPPORTED_CAPABILITY',
    );

    calc.destroy();
  });

  it('forwards user edits and native slider animations to onChange, ignoring API echoes', async () => {
    let changes = 0;
    const calc = await createCalculator(fakeElement, 'unused', () => {
      changes += 1;
    });

    await calc.restore(makeBaseSpec(), null);
    assert.equal(changes, 0);

    // Spurious non-user event when no slider is playing -> suppressed
    mock.emitChange({ isUserInitiated: false });
    assert.equal(changes, 0);

    // Human edit -> forwarded
    mock.emitChange({ isUserInitiated: true });
    assert.equal(changes, 1);

    // Native slider playing -> non-user event forwarded
    await calc.apply(
      makeBaseSpec({
        expressions: [
          { id: 'a', type: 'expression', latex: 'a=1', playing: true },
          { id: 'f', type: 'expression', latex: 'y=ax^2', color: '#2d70b3' },
        ],
      }),
      [{ op: 'update_expression', expressionId: 'a', patch: { playing: true } }],
    );
    assert.equal(changes, 1, 'apply itself still does not echo');
    mock.emitChange({ isUserInitiated: false });
    assert.equal(changes, 2, 'native slider animation emits onChange');

    calc.destroy();
  });

  it('evaluates scalars, lists, undefined, and cleans up HelperExpression observers', async () => {
    const calc = await createCalculator(fakeElement, 'unused', () => {});

    assert.equal(await calc.evaluate('42'), 42);
    assert.equal(await calc.evaluate('-0'), 0);
    assert.deepStrictEqual(await calc.evaluate('[1,2,3]'), [1, 2, 3]);
    assert.equal(await calc.evaluate('1/0'), null);

    await assert.rejects(
      () => calc.evaluate('   '),
      (err: unknown) => err instanceof CalculatorError && err.code === 'INVALID_INPUT',
    );

    for (const rec of mock.helpers) {
      assert.equal(rec.observers.size, 0, `Helper for "${rec.latex}" must unobserve all properties`);
    }

    calc.destroy();
  });

  it('captures PNG and SVG screenshots as raw base64 and validates inputs', async () => {
    const calc = await createCalculator(fakeElement, 'unused', () => {});

    const png = await calc.screenshot({
      width: 640,
      height: 480,
      targetPixelRatio: 2,
      mathBounds: { left: -5, right: 5, bottom: -5, top: 5 },
      format: 'png',
    });
    assert.equal(png, 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB');
    const lastOpts = mock.calls.find((c) => c.method === 'asyncScreenshot')
      ?.args[0] as DesmosScreenshotOptions;
    assert.equal(lastOpts.mode, 'contain');
    assert.equal(lastOpts.showLabels, true);

    const svgB64 = await calc.screenshot({ format: 'svg' });
    assert.equal(
      Buffer.from(svgB64, 'base64').toString('utf8'),
      '<svg xmlns="http://www.w3.org/2000/svg"><text>π ≈ 3.14</text></svg>',
    );

    await assert.rejects(
      () => calc.screenshot({ width: 0 }),
      (err: unknown) => err instanceof CalculatorError && err.code === 'INVALID_INPUT',
    );
    await assert.rejects(
      () => calc.screenshot({ mathBounds: { left: 5, right: -5, bottom: -1, top: 1 } }),
      (err: unknown) => err instanceof CalculatorError && err.code === 'INVALID_INPUT',
    );

    calc.destroy();
  });

  it('runs host-side ticker via HelperExpression, enforces 16ms floor, stops on missing target, and rejects bad actions', async () => {
    let changes = 0;
    const calc = await createCalculator(fakeElement, 'unused', () => {
      changes += 1;
    });

    const base = makeBaseSpec({
      expressions: [{ id: 't', type: 'expression', latex: 't=0' }],
    });
    await calc.restore(base, null);

    // Bad multi-action ticker fails explicitly
    await assert.rejects(
      () =>
        calc.apply(
          {
            ...base,
            ticker: {
              handlerLatex: 'a -> a+1, b -> b+1',
              minStepLatex: '20',
              playing: true,
              open: true,
            },
          },
          [
            {
              op: 'configure_ticker',
              ticker: {
                handlerLatex: 'a -> a+1, b -> b+1',
                minStepLatex: '20',
                playing: true,
                open: true,
              },
            },
          ],
        ),
      (err: unknown) => err instanceof CalculatorError && err.code === 'INVALID_TICKER',
    );

    // Valid simple action with minStepLatex "0" clamps to 16ms and advances t
    const playingSpec: GraphSpecType = {
      ...base,
      ticker: { handlerLatex: 't \\to t + 0.5', minStepLatex: '0', playing: true, open: true },
    };
    await calc.apply(playingSpec, [{ op: 'configure_ticker', ticker: playingSpec.ticker! }]);

    await sleep(95);
    const frameAfterTicks = calc.read();
    const tExpr = frameAfterTicks.spec.expressions.find((e) => e.id === 't');
    assert.ok(tExpr && tExpr.type === 'expression');
    const tVal = Number(tExpr.latex.split('=')[1]);
    assert.ok(tVal >= 1, `Expected t to advance at least twice (got ${tVal})`);
    assert.ok(changes >= 2, `Expected ticker ticks to emit onChange (got ${changes})`);

    // Remove target while ticker is running -> halts with __ticker__ error diagnostic
    const removedFrame = await calc.apply({ ...playingSpec, expressions: [] }, [
      { op: 'remove_expression', expressionId: 't' },
    ]);
    assert.equal(removedFrame.spec.ticker?.playing, false);
    assert.equal(removedFrame.analysis.__ticker__?.isError, true);
    ExpressionAnalysis.parse(removedFrame.analysis);

    // Stop explicitly clears diagnostic
    const stoppedFrame = await calc.apply(
      {
        ...base,
        expressions: [],
        ticker: { handlerLatex: 't \\to t + 0.5', minStepLatex: '20', playing: false, open: false },
      },
      [
        {
          op: 'configure_ticker',
          ticker: { handlerLatex: 't \\to t + 0.5', minStepLatex: '20', playing: false, open: false },
        },
      ],
    );
    assert.equal(stoppedFrame.analysis.__ticker__, undefined);

    calc.destroy();
  });

  it('cleans up observers, cancels pending calls, and is idempotent on destroy()', async () => {
    const calc = await createCalculator(fakeElement, 'unused', () => {});

    // Hang helper indefinitely to test cancellation on destroy
    mock.evalHook = () => {};
    const pendingEval = calc.evaluate('t');

    mock.screenshotHook = () => {};
    const pendingShot = calc.screenshot({ format: 'png' });

    calc.destroy();
    calc.destroy(); // idempotent

    await assert.rejects(
      () => pendingEval,
      (err: unknown) => err instanceof CalculatorError && err.code === 'DESTROYED',
    );
    await assert.rejects(
      () => pendingShot,
      (err: unknown) => err instanceof CalculatorError && err.code === 'DESTROYED',
    );
    assert.equal(mock.destroyed, true);
    assert.deepStrictEqual(mock.observerCounts(), { props: 0, events: 0 });
    assert.throws(
      () => calc.read(),
      (err: unknown) => err instanceof CalculatorError && err.code === 'DESTROYED',
    );
  });
});
