import type {
  AxisArrowMode,
  Bounds,
  DragMode,
  ExpressionAnalysisEntry,
  FolderExpression,
  GraphExpression,
  GraphSpec,
  LabelOrientation,
  LineStyle,
  MathExpression,
  Operation,
  PointStyle,
  Settings,
  TableColumn,
  TableExpression,
  TextExpression,
  Ticker,
} from '../src/domain.js';

export const DESMOS_API_VERSION = '1.12';
export const DESMOS_SCRIPT_BASE_URL = `https://www.desmos.com/api/v${DESMOS_API_VERSION}/calculator.js`;
export const MIN_TICKER_INTERVAL_MS = 16;
export const MAX_TICKER_INTERVAL_MS = 60_000;
export const MAX_TICKER_STEPS = 10_000;
export const MAX_TICKER_DURATION_MS = 10 * 60 * 1000;
export const MAX_SCREENSHOT_DIMENSION = 4096;
export const MIN_SCREENSHOT_PIXEL_RATIO = 0.25;
export const MAX_SCREENSHOT_PIXEL_RATIO = 4;
export const MAX_EVAL_LATEX_LENGTH = 16_384;
export const MAX_ACTION_LATEX_LENGTH = 256;

const EPSILON = 1e-12;

export type CalculatorErrorCode =
  | 'INVALID_INPUT'
  | 'UNSUPPORTED_CAPABILITY'
  | 'EVALUATION_TIMEOUT'
  | 'EXPRESSION_ERROR'
  | 'INVALID_TICKER'
  | 'SCREENSHOT_FAILED'
  | 'DESMOS_LOAD_FAILED'
  | 'DESTROYED';

export class CalculatorError extends Error {
  readonly code: CalculatorErrorCode;

  constructor(code: CalculatorErrorCode, message: string) {
    super(message);
    this.name = 'CalculatorError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Documented Desmos API v1.12 surface (no private state or controller access)
// ---------------------------------------------------------------------------

export interface DesmosExpressionAnalysis {
  isGraphable?: boolean;
  isError?: boolean;
  errorMessage?: string;
  evaluationDisplayed?: boolean;
  evaluation?: {
    type?: string;
    value?: unknown;
  };
}

export interface DesmosTableColumn {
  latex?: string;
  values?: Array<string | number | null | undefined>;
  color?: string;
  hidden?: boolean;
  points?: boolean;
  lines?: boolean;
  pointStyle?: string;
  lineStyle?: string;
  pointSize?: number | string;
  pointOpacity?: number | string;
  lineWidth?: number | string;
  lineOpacity?: number | string;
  dragMode?: string;
}

export interface DesmosExpressionState {
  id: string;
  type?: 'expression' | 'table' | 'text' | 'folder' | string;
  latex?: string;
  text?: string;
  title?: string;
  collapsed?: boolean;
  color?: string;
  hidden?: boolean;
  secret?: boolean;
  label?: string;
  showLabel?: boolean;
  labelSize?: string | number;
  labelOrientation?: string;
  lineStyle?: string;
  lineWidth?: number | string;
  lineOpacity?: number | string;
  pointStyle?: string;
  pointSize?: number | string;
  pointOpacity?: number | string;
  points?: boolean;
  lines?: boolean;
  fill?: boolean;
  fillOpacity?: number | string;
  dragMode?: string;
  sliderBounds?: {
    min?: string | number;
    max?: string | number;
    step?: string | number;
  };
  playing?: boolean;
  parametricDomain?: {
    min?: string | number;
    max?: string | number;
  };
  polarDomain?: {
    min?: string | number;
    max?: string | number;
  };
  columns?: DesmosTableColumn[];
  folderId?: string;
}

export interface DesmosHelperExpression {
  numericValue?: number;
  listValue?: number[];
  observe(property: string, callback: () => void): void;
  unobserve(property: string): void;
}

export interface DesmosScreenshotOptions {
  width?: number;
  height?: number;
  targetPixelRatio?: number;
  mathBounds?: Bounds;
  format?: 'png' | 'svg';
  mode?: 'contain' | 'stretch' | 'preserveX' | 'preserveY';
  showLabels?: boolean;
}

export interface DesmosChangeEvent {
  isUserInitiated?: boolean;
}

export interface DesmosCalculatorInstance {
  getState(): Record<string, unknown>;
  setState(
    state: Record<string, unknown>,
    options?: { allowUndo?: boolean; remapColors?: boolean },
  ): void;
  setBlank(options?: { allowUndo?: boolean }): void;
  getExpressions(): DesmosExpressionState[];
  setExpression(expressionState: DesmosExpressionState): void;
  setExpressions(expressionStates: DesmosExpressionState[]): void;
  removeExpression(expressionState: { id: string }): void;
  removeExpressions(expressionStates: Array<{ id: string }>): void;
  setMathBounds(bounds: Bounds): void;
  mathToPixels?(point: { x: number; y: number }): { x: number; y: number };
  graphpaperBounds?: {
    pixelCoordinates?: Bounds;
    mathCoordinates?: {
      left: number;
      right: number;
      bottom: number;
      top: number;
      width?: number;
      height?: number;
    };
  };
  settings?: Record<string, unknown>;
  updateSettings(settings: Record<string, unknown>): void;
  expressionAnalysis?: Record<string, DesmosExpressionAnalysis>;
  HelperExpression(options: { latex: string }): DesmosHelperExpression;
  asyncScreenshot(options: DesmosScreenshotOptions, callback: (dataUri: string) => void): void;
  observe(property: string, callback: () => void): void;
  unobserve(property: string): void;
  observeEvent(
    eventName: string,
    callback: (eventName: string, event?: DesmosChangeEvent) => void,
  ): void;
  unobserveEvent(eventName: string): void;
  destroy(): void;
}

export interface DesmosNamespace {
  GraphingCalculator(element: HTMLElement, options?: Record<string, unknown>): DesmosCalculatorInstance;
  Styles?: Record<string, string>;
  DragModes?: Record<string, string>;
  LabelOrientations?: Record<string, string>;
  AxisArrowModes?: Record<string, string>;
  LabelSizes?: Record<string, string>;
}

declare global {
  interface Window {
    Desmos?: DesmosNamespace;
  }
}

// ---------------------------------------------------------------------------
// Dynamic Desmos API v1.12 script loader
// ---------------------------------------------------------------------------

const scriptLoadPromises = new Map<string, Promise<DesmosNamespace>>();

function getGlobalDesmos(): DesmosNamespace | undefined {
  const candidate = (globalThis as { Desmos?: unknown }).Desmos;
  if (
    candidate &&
    typeof candidate === 'object' &&
    typeof (candidate as { GraphingCalculator?: unknown }).GraphingCalculator === 'function'
  ) {
    return candidate as DesmosNamespace;
  }
  return undefined;
}

export function resetDesmosLoaderCacheForTests(): void {
  scriptLoadPromises.clear();
}

export async function loadDesmosApi(apiKey: string, timeoutMs = 15_000): Promise<DesmosNamespace> {
  const existing = getGlobalDesmos();
  if (existing) {
    return existing;
  }

  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    throw new CalculatorError(
      'DESMOS_LOAD_FAILED',
      `Desmos API key is required to load Desmos API v${DESMOS_API_VERSION}.`,
    );
  }

  if (typeof document === 'undefined' || !document.head) {
    throw new CalculatorError(
      'DESMOS_LOAD_FAILED',
      `Desmos API v${DESMOS_API_VERSION} requires a browser document to load calculator.js.`,
    );
  }

  const src = `${DESMOS_SCRIPT_BASE_URL}?apiKey=${encodeURIComponent(trimmedKey)}`;
  const cached = scriptLoadPromises.get(src);
  if (cached) {
    return cached;
  }

  const promise = new Promise<DesmosNamespace>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let createdScript: HTMLScriptElement | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (scriptEl) {
        scriptEl.removeEventListener('load', onLoad);
        scriptEl.removeEventListener('error', onError);
      }
    };

    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      scriptLoadPromises.delete(src);
      if (createdScript && createdScript.parentNode) {
        createdScript.parentNode.removeChild(createdScript);
      }
      reject(new CalculatorError('DESMOS_LOAD_FAILED', message));
    };

    const onLoad = () => {
      if (settled) return;
      const loaded = getGlobalDesmos();
      if (!loaded) {
        fail(
          `Desmos API v${DESMOS_API_VERSION} script loaded, but Desmos.GraphingCalculator is unavailable.`,
        );
        return;
      }
      settled = true;
      cleanup();
      resolve(loaded);
    };

    const onError = () => {
      fail(`Failed to load Desmos API v${DESMOS_API_VERSION} script.`);
    };

    const existingScripts = Array.from(document.getElementsByTagName('script'));
    let scriptEl = existingScripts.find((s) => s.src === src);

    if (!scriptEl) {
      createdScript = document.createElement('script');
      createdScript.src = src;
      createdScript.async = true;
      scriptEl = createdScript;
    }

    scriptEl.addEventListener('load', onLoad);
    scriptEl.addEventListener('error', onError);

    timer = setTimeout(() => {
      fail(`Timed out loading Desmos API v${DESMOS_API_VERSION} script after ${timeoutMs}ms.`);
    }, timeoutMs);

    if (createdScript) {
      document.head.appendChild(createdScript);
    } else {
      // Check immediately in case an existing script finished loading before listener attach.
      const loaded = getGlobalDesmos();
      if (loaded) {
        onLoad();
      }
    }
  });

  scriptLoadPromises.set(src, promise);
  return promise;
}

// ---------------------------------------------------------------------------
// Validation & numeric formatting helpers
// ---------------------------------------------------------------------------

export function assertValidBounds(bounds: Bounds, label = 'viewport'): Bounds {
  if (
    !Number.isFinite(bounds.left) ||
    !Number.isFinite(bounds.right) ||
    !Number.isFinite(bounds.bottom) ||
    !Number.isFinite(bounds.top)
  ) {
    throw new CalculatorError('INVALID_INPUT', `${label} bounds must all be finite numbers.`);
  }
  if (!(bounds.left < bounds.right) || !(bounds.bottom < bounds.top)) {
    throw new CalculatorError(
      'INVALID_INPUT',
      `${label} bounds must satisfy left < right and bottom < top.`,
    );
  }
  return {
    left: bounds.left,
    right: bounds.right,
    bottom: bounds.bottom,
    top: bounds.top,
  };
}

export function boundsEqual(a: Bounds, b: Bounds, eps = EPSILON): boolean {
  return (
    Math.abs(a.left - b.left) <= eps &&
    Math.abs(a.right - b.right) <= eps &&
    Math.abs(a.bottom - b.bottom) <= eps &&
    Math.abs(a.top - b.top) <= eps
  );
}

export function formatLatexNumber(value: number): string {
  if (!Number.isFinite(value)) {
    throw new CalculatorError('INVALID_INPUT', 'Expected a finite number for LaTeX formatting.');
  }
  const normalized = Object.is(value, -0) ? 0 : value;
  const raw = String(normalized);
  const sci = /^([+-]?\d+(?:\.\d+)?)[eE]([+-]?\d+)$/.exec(raw);
  if (!sci) {
    return raw;
  }
  return `${sci[1]}\\cdot 10^{${Number(sci[2])}}`;
}

export function parsePlainFiniteNumber(value: string): number | null {
  const trimmed = value.trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    return null;
  }
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (typeof a !== 'object') return false;

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }

  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
    if (!deepEqual(objA[key], objB[key])) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Screenshot normalization (returns raw base64 for both PNG and SVG)
// ---------------------------------------------------------------------------

export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function normalizeScreenshotToBase64(data: string, format: 'png' | 'svg'): string {
  if (typeof data !== 'string' || data.trim().length === 0) {
    throw new CalculatorError('SCREENSHOT_FAILED', 'Desmos asyncScreenshot returned empty image data.');
  }

  const trimmed = data.trim();
  const base64Prefix = /^data:[^;,]+(?:;[^;,]+)*;base64,([\s\S]+)$/i.exec(trimmed);
  if (base64Prefix) {
    const raw = base64Prefix[1].replace(/\s+/g, '');
    if (!raw) {
      throw new CalculatorError(
        'SCREENSHOT_FAILED',
        'Screenshot data URI contained empty base64 payload.',
      );
    }
    return raw;
  }

  if (format === 'svg') {
    if (/^data:image\/svg\+xml[^,]*,/i.test(trimmed)) {
      const commaIdx = trimmed.indexOf(',');
      const payload = trimmed.slice(commaIdx + 1);
      let decoded = payload;
      try {
        decoded = decodeURIComponent(payload);
      } catch {
        decoded = payload;
      }
      return utf8ToBase64(decoded);
    }
    if (/^<(?:svg|\?xml)\b/i.test(trimmed)) {
      return utf8ToBase64(trimmed);
    }
  }

  // Fallback check if caller/mock returned raw PNG base64 directly without data URI prefix
  if (format === 'png' && !trimmed.startsWith('data:') && /^[A-Za-z0-9+/=\s]+$/.test(trimmed)) {
    return trimmed.replace(/\s+/g, '');
  }

  throw new CalculatorError(
    'SCREENSHOT_FAILED',
    `Unexpected ${format.toUpperCase()} screenshot payload returned by Desmos API.`,
  );
}

// ---------------------------------------------------------------------------
// Documented Desmos enum/settings/expression mapping
// ---------------------------------------------------------------------------

const LINE_STYLES = new Set<LineStyle>(['SOLID', 'DASHED', 'DOTTED']);
const POINT_STYLES = new Set<PointStyle>(['POINT', 'OPEN', 'CROSS']);
const DRAG_MODES = new Set<DragMode>(['AUTO', 'NONE', 'XY', 'X', 'Y']);
const AXIS_ARROW_MODES = new Set<AxisArrowMode>(['NONE', 'POSITIVE', 'BOTH']);
const LABEL_ORIENTATIONS = new Set<LabelOrientation>([
  'DEFAULT',
  'CENTER',
  'ABOVE',
  'BELOW',
  'LEFT',
  'RIGHT',
  'ABOVE_LEFT',
  'ABOVE_RIGHT',
  'BELOW_LEFT',
  'BELOW_RIGHT',
]);
const DOCUMENTED_LABEL_ORIENTATIONS = new Set<string>(['DEFAULT', 'ABOVE', 'BELOW', 'LEFT', 'RIGHT']);

function resolveEnum(
  desmos: DesmosNamespace | undefined,
  group: 'Styles' | 'DragModes' | 'LabelOrientations' | 'AxisArrowModes',
  value: string,
): string {
  const upper = value.toUpperCase();
  const table = desmos?.[group];
  if (table && typeof table[upper] === 'string') {
    return table[upper];
  }
  return upper;
}

function asKnownEnum<T extends string>(value: unknown, allowed: Set<T>): T | undefined {
  if (typeof value !== 'string') return undefined;
  const upper = value.toUpperCase() as T;
  return allowed.has(upper) ? upper : undefined;
}

function asLatexString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function asStrokeOrLatex(value: unknown): number | string | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100) {
    return value;
  }
  if (typeof value === 'string') return value;
  return undefined;
}

function asOpacityOrLatex(value: unknown): number | string | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1) {
    return value;
  }
  if (typeof value === 'string') return value;
  return undefined;
}

export interface MappingResult<T> {
  value: T;
  warnings: string[];
}

export function mapSettingsToDesmos(
  settings: Settings,
  desmos?: DesmosNamespace,
): MappingResult<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const warnings: string[] = [];

  if (settings.angleMode !== undefined) {
    out.degreeMode = settings.angleMode === 'degrees';
  }
  if (settings.showGrid !== undefined) out.showGrid = settings.showGrid;
  if (settings.showXAxis !== undefined) out.showXAxis = settings.showXAxis;
  if (settings.showYAxis !== undefined) out.showYAxis = settings.showYAxis;
  if (settings.xAxisLabel !== undefined) out.xAxisLabel = settings.xAxisLabel;
  if (settings.yAxisLabel !== undefined) out.yAxisLabel = settings.yAxisLabel;
  if (settings.xAxisStep !== undefined) out.xAxisStep = settings.xAxisStep;
  if (settings.yAxisStep !== undefined) out.yAxisStep = settings.yAxisStep;
  if (settings.xAxisArrowMode !== undefined) {
    out.xAxisArrowMode = resolveEnum(desmos, 'AxisArrowModes', settings.xAxisArrowMode);
  }
  if (settings.yAxisArrowMode !== undefined) {
    out.yAxisArrowMode = resolveEnum(desmos, 'AxisArrowModes', settings.yAxisArrowMode);
  }
  if (settings.xAxisMinorSubdivisions !== undefined) {
    out.xAxisMinorSubdivisions = settings.xAxisMinorSubdivisions;
  }
  if (settings.yAxisMinorSubdivisions !== undefined) {
    out.yAxisMinorSubdivisions = settings.yAxisMinorSubdivisions;
  }
  if (settings.xAxisNumbers !== undefined) out.xAxisNumbers = settings.xAxisNumbers;
  if (settings.yAxisNumbers !== undefined) out.yAxisNumbers = settings.yAxisNumbers;
  if (settings.polarMode !== undefined) out.polarMode = settings.polarMode;
  if (settings.polarNumbers !== undefined) out.polarNumbers = settings.polarNumbers;
  if (settings.lockViewport !== undefined) out.lockViewport = settings.lockViewport;
  if (settings.fontSize !== undefined) out.fontSize = settings.fontSize;
  if (settings.projectorMode !== undefined) out.projectorMode = settings.projectorMode;
  if (settings.invertedColors !== undefined) out.invertedColors = settings.invertedColors;
  if (settings.squareAxes !== undefined) {
    warnings.push(
      'settings.squareAxes is not a documented Desmos API v1.12 updateSettings property and was not applied.',
    );
  }

  return { value: out, warnings };
}

export function mapSettingsFromDesmos(raw: Record<string, unknown> | undefined): Settings {
  const settings: Settings = {};
  if (!raw || typeof raw !== 'object') {
    return settings;
  }

  if (typeof raw.degreeMode === 'boolean') {
    settings.angleMode = raw.degreeMode ? 'degrees' : 'radians';
  }
  if (typeof raw.showGrid === 'boolean') settings.showGrid = raw.showGrid;
  if (typeof raw.showXAxis === 'boolean') settings.showXAxis = raw.showXAxis;
  if (typeof raw.showYAxis === 'boolean') settings.showYAxis = raw.showYAxis;
  if (typeof raw.xAxisLabel === 'string') settings.xAxisLabel = raw.xAxisLabel;
  if (typeof raw.yAxisLabel === 'string') settings.yAxisLabel = raw.yAxisLabel;
  if (typeof raw.xAxisStep === 'number' && Number.isFinite(raw.xAxisStep) && raw.xAxisStep >= 0) {
    settings.xAxisStep = raw.xAxisStep;
  }
  if (typeof raw.yAxisStep === 'number' && Number.isFinite(raw.yAxisStep) && raw.yAxisStep >= 0) {
    settings.yAxisStep = raw.yAxisStep;
  }
  const xArrow = asKnownEnum(raw.xAxisArrowMode, AXIS_ARROW_MODES);
  if (xArrow !== undefined) settings.xAxisArrowMode = xArrow;
  const yArrow = asKnownEnum(raw.yAxisArrowMode, AXIS_ARROW_MODES);
  if (yArrow !== undefined) settings.yAxisArrowMode = yArrow;
  if (
    typeof raw.xAxisMinorSubdivisions === 'number' &&
    Number.isInteger(raw.xAxisMinorSubdivisions) &&
    raw.xAxisMinorSubdivisions >= 0 &&
    raw.xAxisMinorSubdivisions <= 100
  ) {
    settings.xAxisMinorSubdivisions = raw.xAxisMinorSubdivisions;
  }
  if (
    typeof raw.yAxisMinorSubdivisions === 'number' &&
    Number.isInteger(raw.yAxisMinorSubdivisions) &&
    raw.yAxisMinorSubdivisions >= 0 &&
    raw.yAxisMinorSubdivisions <= 100
  ) {
    settings.yAxisMinorSubdivisions = raw.yAxisMinorSubdivisions;
  }
  if (typeof raw.xAxisNumbers === 'boolean') settings.xAxisNumbers = raw.xAxisNumbers;
  if (typeof raw.yAxisNumbers === 'boolean') settings.yAxisNumbers = raw.yAxisNumbers;
  if (typeof raw.polarMode === 'boolean') settings.polarMode = raw.polarMode;
  if (typeof raw.polarNumbers === 'boolean') settings.polarNumbers = raw.polarNumbers;
  if (typeof raw.lockViewport === 'boolean') settings.lockViewport = raw.lockViewport;
  if (
    typeof raw.fontSize === 'number' &&
    Number.isFinite(raw.fontSize) &&
    raw.fontSize >= 6 &&
    raw.fontSize <= 64
  ) {
    settings.fontSize = raw.fontSize;
  }
  if (typeof raw.projectorMode === 'boolean') settings.projectorMode = raw.projectorMode;
  if (typeof raw.invertedColors === 'boolean') settings.invertedColors = raw.invertedColors;

  return settings;
}

export function diffSettings(
  targetDesmosSettings: Record<string, unknown>,
  currentDesmosSettings: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const diff: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(targetDesmosSettings)) {
    if (value === undefined) continue;
    const currentValue = currentDesmosSettings?.[key];
    if (!deepEqual(currentValue, value)) {
      diff[key] = value;
    }
  }
  return diff;
}

function mapTableColumnToDesmos(col: TableColumn, desmos?: DesmosNamespace): DesmosTableColumn {
  const out: DesmosTableColumn = {
    latex: col.latex,
    values: [...col.values],
  };
  if (col.color !== undefined) out.color = col.color;
  if (col.hidden !== undefined) out.hidden = col.hidden;
  if (col.points !== undefined) out.points = col.points;
  if (col.lines !== undefined) out.lines = col.lines;
  if (col.pointStyle !== undefined) out.pointStyle = resolveEnum(desmos, 'Styles', col.pointStyle);
  if (col.lineStyle !== undefined) out.lineStyle = resolveEnum(desmos, 'Styles', col.lineStyle);
  if (col.pointSize !== undefined) out.pointSize = col.pointSize;
  if (col.pointOpacity !== undefined) out.pointOpacity = col.pointOpacity;
  if (col.lineWidth !== undefined) out.lineWidth = col.lineWidth;
  if (col.lineOpacity !== undefined) out.lineOpacity = col.lineOpacity;
  if (col.dragMode !== undefined) out.dragMode = resolveEnum(desmos, 'DragModes', col.dragMode);
  return out;
}

function mapTableColumnFromDesmos(raw: DesmosTableColumn): TableColumn {
  const values = Array.isArray(raw.values)
    ? raw.values.map((v) => (v === null || v === undefined ? '' : String(v)))
    : [];
  const col: TableColumn = {
    latex: typeof raw.latex === 'string' ? raw.latex : '',
    values,
  };
  if (typeof raw.color === 'string' && raw.color.trim()) col.color = raw.color;
  if (typeof raw.hidden === 'boolean') col.hidden = raw.hidden;
  if (typeof raw.points === 'boolean') col.points = raw.points;
  if (typeof raw.lines === 'boolean') col.lines = raw.lines;
  const pointStyle = asKnownEnum(raw.pointStyle, POINT_STYLES);
  if (pointStyle !== undefined) col.pointStyle = pointStyle;
  const lineStyle = asKnownEnum(raw.lineStyle, LINE_STYLES);
  if (lineStyle !== undefined) col.lineStyle = lineStyle;
  const pointSize = asStrokeOrLatex(raw.pointSize);
  if (pointSize !== undefined) col.pointSize = pointSize;
  const pointOpacity = asOpacityOrLatex(raw.pointOpacity);
  if (pointOpacity !== undefined) col.pointOpacity = pointOpacity;
  const lineWidth = asStrokeOrLatex(raw.lineWidth);
  if (lineWidth !== undefined) col.lineWidth = lineWidth;
  const lineOpacity = asOpacityOrLatex(raw.lineOpacity);
  if (lineOpacity !== undefined) col.lineOpacity = lineOpacity;
  const dragMode = asKnownEnum(raw.dragMode, DRAG_MODES);
  if (dragMode !== undefined) col.dragMode = dragMode;
  return col;
}

export function mapExpressionToDesmos(
  expr: GraphExpression,
  desmos?: DesmosNamespace,
): MappingResult<DesmosExpressionState | null> {
  const warnings: string[] = [];

  if (expr.type === 'folder') {
    return {
      value: null,
      warnings: [
        `Expression "${expr.id}" has type "folder", which is not supported via documented Desmos API v${DESMOS_API_VERSION} setExpression.`,
      ],
    };
  }

  if (expr.type === 'text') {
    const out: DesmosExpressionState = {
      id: expr.id,
      type: 'text',
      text: expr.text,
    };
    if (expr.secret !== undefined) out.secret = expr.secret;
    if (expr.folderId !== undefined) {
      warnings.push(`Expression "${expr.id}": folderId is not supported via documented setExpression.`);
    }
    if (expr.hidden !== undefined) {
      warnings.push(
        `Expression "${expr.id}": hidden on text notes is not supported via documented setExpression.`,
      );
    }
    if (expr.readonly !== undefined) {
      warnings.push(`Expression "${expr.id}": readonly is not supported via documented setExpression.`);
    }
    return { value: out, warnings };
  }

  if (expr.type === 'table') {
    const out: DesmosExpressionState = {
      id: expr.id,
      type: 'table',
      columns: expr.columns.map((c) => mapTableColumnToDesmos(c, desmos)),
    };
    if (expr.secret !== undefined) out.secret = expr.secret;
    if (expr.hidden !== undefined) {
      warnings.push(
        `Expression "${expr.id}": table-level hidden is not supported; set hidden on individual columns.`,
      );
    }
    if (expr.folderId !== undefined) {
      warnings.push(`Expression "${expr.id}": folderId is not supported via documented setExpression.`);
    }
    if (expr.readonly !== undefined) {
      warnings.push(`Expression "${expr.id}": readonly is not supported via documented setExpression.`);
    }
    if (expr.columns.some((c) => c.id !== undefined)) {
      warnings.push(
        `Expression "${expr.id}": per-column id is not documented in Desmos API v${DESMOS_API_VERSION} setExpression.`,
      );
    }
    return { value: out, warnings };
  }

  // type === 'expression'
  const out: DesmosExpressionState = {
    id: expr.id,
    type: 'expression',
    latex: expr.latex,
  };
  if (expr.color !== undefined) out.color = expr.color;
  if (expr.hidden !== undefined) out.hidden = expr.hidden;
  if (expr.secret !== undefined) out.secret = expr.secret;
  if (expr.label !== undefined) out.label = expr.label;
  if (expr.showLabel !== undefined) out.showLabel = expr.showLabel;
  if (expr.labelSize !== undefined) out.labelSize = expr.labelSize;
  if (expr.labelOrientation !== undefined) {
    const mappedOrientation = resolveEnum(desmos, 'LabelOrientations', expr.labelOrientation);
    if (
      !DOCUMENTED_LABEL_ORIENTATIONS.has(expr.labelOrientation) &&
      !desmos?.LabelOrientations?.[expr.labelOrientation]
    ) {
      warnings.push(
        `Expression "${expr.id}": labelOrientation "${expr.labelOrientation}" is not listed in Desmos.LabelOrientations; passing "${mappedOrientation}" as-is.`,
      );
    }
    out.labelOrientation = mappedOrientation;
  }
  if (expr.lineStyle !== undefined) out.lineStyle = resolveEnum(desmos, 'Styles', expr.lineStyle);
  if (expr.lineWidth !== undefined) out.lineWidth = expr.lineWidth;
  if (expr.lineOpacity !== undefined) out.lineOpacity = expr.lineOpacity;
  if (expr.pointStyle !== undefined) {
    out.pointStyle = resolveEnum(desmos, 'Styles', expr.pointStyle);
    if (
      (expr.pointStyle === 'OPEN' || expr.pointStyle === 'CROSS') &&
      expr.dragMode !== undefined &&
      expr.dragMode !== 'NONE' &&
      expr.dragMode !== 'AUTO'
    ) {
      warnings.push(
        `Expression "${expr.id}": Desmos requires dragMode "NONE" (or static "AUTO") for pointStyle "${expr.pointStyle}".`,
      );
    }
  }
  if (expr.pointSize !== undefined) out.pointSize = expr.pointSize;
  if (expr.pointOpacity !== undefined) out.pointOpacity = expr.pointOpacity;
  if (expr.points !== undefined) out.points = expr.points;
  if (expr.lines !== undefined) out.lines = expr.lines;
  if (expr.fill !== undefined) out.fill = expr.fill;
  if (expr.fillOpacity !== undefined) out.fillOpacity = expr.fillOpacity;
  if (expr.dragMode !== undefined) out.dragMode = resolveEnum(desmos, 'DragModes', expr.dragMode);
  if (expr.sliderBounds !== undefined) {
    out.sliderBounds = {
      min: expr.sliderBounds.min,
      max: expr.sliderBounds.max,
      ...(expr.sliderBounds.step !== undefined ? { step: expr.sliderBounds.step } : {}),
    };
  }
  if (expr.playing !== undefined) out.playing = expr.playing;
  if (expr.parametricDomain !== undefined) {
    out.parametricDomain = {
      min: expr.parametricDomain.min,
      max: expr.parametricDomain.max,
    };
  }
  if (expr.polarDomain !== undefined) {
    out.polarDomain = {
      min: expr.polarDomain.min,
      max: expr.polarDomain.max,
    };
  }

  // Explicitly warn on fields not supported via documented setExpression
  if (expr.folderId !== undefined) {
    warnings.push(`Expression "${expr.id}": folderId is not supported via documented setExpression.`);
  }
  if (expr.clickableInfo !== undefined) {
    warnings.push(
      `Expression "${expr.id}": clickableInfo is not supported via documented setExpression.`,
    );
  }
  if (expr.animationMode !== undefined) {
    warnings.push(
      `Expression "${expr.id}": animationMode is not supported via documented setExpression.`,
    );
  }
  if (expr.animationSpeed !== undefined) {
    warnings.push(
      `Expression "${expr.id}": animationSpeed is not supported via documented setExpression.`,
    );
  }
  if (expr.readonly !== undefined) {
    warnings.push(`Expression "${expr.id}": readonly is not supported via documented setExpression.`);
  }

  return { value: out, warnings };
}

export function mapExpressionFromDesmos(raw: DesmosExpressionState): GraphExpression | null {
  if (!raw || typeof raw.id !== 'string' || raw.id.trim().length === 0) {
    return null;
  }

  const exprType = raw.type ?? 'expression';

  if (exprType === 'folder') {
    const folder: FolderExpression = {
      id: raw.id,
      type: 'folder',
      title: typeof raw.title === 'string' ? raw.title : '',
    };
    if (typeof raw.collapsed === 'boolean') folder.collapsed = raw.collapsed;
    if (typeof raw.hidden === 'boolean') folder.hidden = raw.hidden;
    if (typeof raw.secret === 'boolean') folder.secret = raw.secret;
    return folder;
  }

  if (exprType === 'text') {
    const text: TextExpression = {
      id: raw.id,
      type: 'text',
      text: typeof raw.text === 'string' ? raw.text : '',
    };
    if (typeof raw.secret === 'boolean') text.secret = raw.secret;
    if (typeof raw.folderId === 'string' && raw.folderId.trim()) text.folderId = raw.folderId;
    return text;
  }

  if (exprType === 'table') {
    const columns =
      Array.isArray(raw.columns) && raw.columns.length > 0
        ? raw.columns.map(mapTableColumnFromDesmos)
        : [{ latex: '', values: [] }];
    const table: TableExpression = {
      id: raw.id,
      type: 'table',
      columns,
    };
    if (typeof raw.secret === 'boolean') table.secret = raw.secret;
    if (typeof raw.folderId === 'string' && raw.folderId.trim()) table.folderId = raw.folderId;
    return table;
  }

  const expr: MathExpression = {
    id: raw.id,
    type: 'expression',
    latex: typeof raw.latex === 'string' ? raw.latex : '',
  };
  if (typeof raw.color === 'string' && raw.color.trim()) expr.color = raw.color;
  if (typeof raw.hidden === 'boolean') expr.hidden = raw.hidden;
  if (typeof raw.secret === 'boolean') expr.secret = raw.secret;
  if (typeof raw.label === 'string') expr.label = raw.label;
  if (typeof raw.showLabel === 'boolean') expr.showLabel = raw.showLabel;
  const labelSize = asLatexString(raw.labelSize);
  if (labelSize !== undefined) expr.labelSize = labelSize;
  const labelOrientation = asKnownEnum(raw.labelOrientation, LABEL_ORIENTATIONS);
  if (labelOrientation !== undefined) expr.labelOrientation = labelOrientation;
  const lineStyle = asKnownEnum(raw.lineStyle, LINE_STYLES);
  if (lineStyle !== undefined) expr.lineStyle = lineStyle;
  const lineWidth = asStrokeOrLatex(raw.lineWidth);
  if (lineWidth !== undefined) expr.lineWidth = lineWidth;
  const lineOpacity = asOpacityOrLatex(raw.lineOpacity);
  if (lineOpacity !== undefined) expr.lineOpacity = lineOpacity;
  const pointStyle = asKnownEnum(raw.pointStyle, POINT_STYLES);
  if (pointStyle !== undefined) expr.pointStyle = pointStyle;
  const pointSize = asStrokeOrLatex(raw.pointSize);
  if (pointSize !== undefined) expr.pointSize = pointSize;
  const pointOpacity = asOpacityOrLatex(raw.pointOpacity);
  if (pointOpacity !== undefined) expr.pointOpacity = pointOpacity;
  if (typeof raw.points === 'boolean') expr.points = raw.points;
  if (typeof raw.lines === 'boolean') expr.lines = raw.lines;
  if (typeof raw.fill === 'boolean') expr.fill = raw.fill;
  const fillOpacity = asOpacityOrLatex(raw.fillOpacity);
  if (fillOpacity !== undefined) expr.fillOpacity = fillOpacity;
  const dragMode = asKnownEnum(raw.dragMode, DRAG_MODES);
  if (dragMode !== undefined) expr.dragMode = dragMode;
  if (raw.sliderBounds && typeof raw.sliderBounds === 'object') {
    const min = asLatexString(raw.sliderBounds.min);
    const max = asLatexString(raw.sliderBounds.max);
    const step = asLatexString(raw.sliderBounds.step);
    if (min !== undefined && max !== undefined) {
      expr.sliderBounds = {
        min,
        max,
        ...(step !== undefined ? { step } : {}),
      };
    }
  }
  if (typeof raw.playing === 'boolean') expr.playing = raw.playing;
  if (raw.parametricDomain && typeof raw.parametricDomain === 'object') {
    const min = asLatexString(raw.parametricDomain.min);
    const max = asLatexString(raw.parametricDomain.max);
    if (min !== undefined && max !== undefined) {
      expr.parametricDomain = { min, max };
    }
  }
  if (raw.polarDomain && typeof raw.polarDomain === 'object') {
    const min = asLatexString(raw.polarDomain.min);
    const max = asLatexString(raw.polarDomain.max);
    if (min !== undefined && max !== undefined) {
      expr.polarDomain = { min, max };
    }
  }
  if (typeof raw.folderId === 'string' && raw.folderId.trim()) {
    expr.folderId = raw.folderId;
  }
  return expr;
}

export function sanitizeFolderRefs(expressions: GraphExpression[]): GraphExpression[] {
  const folderIds = new Set<string>();
  for (const expr of expressions) {
    if (expr.type === 'folder') {
      folderIds.add(expr.id);
    }
  }
  return expressions.map((expr) => {
    if (expr.type !== 'folder' && expr.folderId !== undefined && !folderIds.has(expr.folderId)) {
      const { folderId: _dropped, ...rest } = expr;
      return rest as GraphExpression;
    }
    return expr;
  });
}

const CLEARED_FIELD_DEFAULTS: Partial<Record<keyof DesmosExpressionState, unknown>> = {
  label: '',
  showLabel: false,
  hidden: false,
  secret: false,
  playing: false,
  points: undefined,
  lines: undefined,
  fill: undefined,
};

/**
 * Computes a minimal Desmos setExpression patch containing only fields that
 * actually differ between the current live expression and the target mapped state.
 * Returns null if nothing changed.
 */
export function diffExpressionState(
  current: DesmosExpressionState,
  target: DesmosExpressionState,
  previousTarget?: DesmosExpressionState,
): DesmosExpressionState | null {
  const patch: Record<string, unknown> = { id: target.id };
  let changed = false;

  const targetKeys = Object.keys(target) as Array<keyof DesmosExpressionState>;
  for (const key of targetKeys) {
    if (key === 'id' || key === 'type') continue;
    const targetVal = target[key];
    if (targetVal === undefined) continue;
    const currentVal = current[key];
    if (!deepEqual(currentVal, targetVal)) {
      patch[key] = targetVal;
      changed = true;
    }
  }

  // Handle optional fields that were explicitly removed from the target spec
  // relative to the previous spec we applied (without clobbering unrelated Desmos defaults).
  if (previousTarget) {
    const prevKeys = Object.keys(previousTarget) as Array<keyof DesmosExpressionState>;
    for (const key of prevKeys) {
      if (key === 'id' || key === 'type') continue;
      if (previousTarget[key] !== undefined && target[key] === undefined) {
        if (key in CLEARED_FIELD_DEFAULTS) {
          patch[key] = CLEARED_FIELD_DEFAULTS[key];
          changed = true;
        } else if (key === 'sliderBounds' || key === 'parametricDomain' || key === 'polarDomain') {
          patch[key] = undefined;
          changed = true;
        }
      }
    }
  }

  return changed ? (patch as unknown as DesmosExpressionState) : null;
}

export function mapAnalysis(
  raw: Record<string, DesmosExpressionAnalysis> | undefined,
  extraDiagnostics?: Record<string, ExpressionAnalysisEntry>,
): Record<string, ExpressionAnalysisEntry> {
  const out: Record<string, ExpressionAnalysisEntry> = {};

  if (raw && typeof raw === 'object') {
    for (const [id, entry] of Object.entries(raw)) {
      if (!entry || typeof entry !== 'object') continue;
      const mapped: ExpressionAnalysisEntry = {
        isError: Boolean(entry.isError),
      };
      if (typeof entry.errorMessage === 'string') {
        mapped.errorMessage = entry.errorMessage;
      }
      if (typeof entry.isGraphable === 'boolean') {
        mapped.isGraphable = entry.isGraphable;
      }
      out[id] = mapped;
    }
  }

  if (extraDiagnostics) {
    for (const [id, entry] of Object.entries(extraDiagnostics)) {
      const mapped: ExpressionAnalysisEntry = {
        isError: Boolean(entry.isError),
      };
      if (typeof entry.errorMessage === 'string') {
        mapped.errorMessage = entry.errorMessage;
      }
      if (typeof entry.isGraphable === 'boolean') {
        mapped.isGraphable = entry.isGraphable;
      }
      out[id] = mapped;
    }
  }

  return out;
}

export function operationsInclude(operations: Operation[], opName: Operation['op']): boolean {
  return operations.some((op) => op.op === opName);
}

export function touchedExpressionIds(operations: Operation[]): Set<string> {
  const ids = new Set<string>();
  for (const op of operations) {
    switch (op.op) {
      case 'add_expression':
      case 'upsert_expression':
        ids.add(op.expression.id);
        break;
      case 'set_expression':
        ids.add(op.id);
        break;
      case 'update_expression':
      case 'remove_expression':
      case 'set_slider':
      case 'set_color':
        ids.add(op.expressionId);
        break;
      default:
        break;
    }
  }
  return ids;
}

export function cloneTicker(ticker: Ticker | undefined): Ticker | undefined {
  if (!ticker) return undefined;
  return {
    handlerLatex: ticker.handlerLatex,
    minStepLatex: ticker.minStepLatex,
    playing: ticker.playing,
    open: ticker.open,
  };
}

export function extractGraphMeta(
  spec: GraphSpec,
): Pick<GraphSpec, 'schemaVersion' | 'id' | 'title' | 'description' | 'calculatorType' | 'metadata'> {
  return {
    schemaVersion: '1.0',
    id: spec.id,
    title: spec.title,
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    calculatorType: '2d',
    ...(spec.metadata !== undefined ? { metadata: structuredClone(spec.metadata) } : {}),
  };
}

// ---------------------------------------------------------------------------
// Host-side ticker parser (simple single action assignment via HelperExpression)
// ---------------------------------------------------------------------------

const GREEK_COMMAND =
  '\\\\(?:alpha|beta|gamma|delta|epsilon|varepsilon|zeta|eta|theta|vartheta|iota|kappa|lambda|mu|nu|xi|omicron|rho|varrho|sigma|varsigma|upsilon|phi|varphi|chi|psi|omega|Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Upsilon|Phi|Psi|Omega)';
const SUBSCRIPT = '_(?:\\{[a-zA-Z0-9]+\\}|[a-zA-Z0-9])';
const SCALAR_LHS_PATTERN = `(?:(?:${GREEK_COMMAND}|[a-zA-Z])${SUBSCRIPT}|${GREEK_COMMAND}|\\\\(?:pi|tau)(?=${SUBSCRIPT})${SUBSCRIPT}|[a-df-wzA-Z])`;
const SCALAR_TARGET_RE = new RegExp(`^${SCALAR_LHS_PATTERN}$`);
const ACTION_ARROW_RE = /\\rightarrow|\\to|→|->/g;

export interface ParsedSimpleAction {
  target: string;
  rhsLatex: string;
}

/**
 * Normalizes single-character braced subscripts (e.g. `t_{1}` -> `t_1`) so
 * matching ticker target identifiers against expression definitions is resilient.
 */
export function normalizeIdentifier(identifier: string): string {
  return identifier.trim().replace(/_\{\s*([A-Za-z0-9])\s*\}/g, '_$1');
}

function hasTopLevelDelimiter(latex: string, chars: Set<string>): boolean {
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < latex.length; i += 1) {
    const ch = latex[i];
    if (ch === '\\') {
      // Escaped braces delimit Desmos piecewise expressions.
      if (latex[i + 1] === '{') braceDepth += 1;
      if (latex[i + 1] === '}') braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && chars.has(ch)) {
      return true;
    }
  }
  return false;
}

/**
 * Parses a single simple Desmos Action assignment such as `t \to t + 0.1` or `t -> t + 0.1`.
 * Throws CalculatorError('INVALID_TICKER', ...) for unsupported or malformed action syntax.
 */
export function parseSimpleAction(handlerLatex: string): ParsedSimpleAction {
  const trimmed = handlerLatex.trim();
  if (!trimmed) {
    throw new CalculatorError(
      'INVALID_TICKER',
      'Ticker handlerLatex is empty. Expected a single simple assignment such as "t \\to t + 0.1".',
    );
  }
  if (trimmed.length > MAX_ACTION_LATEX_LENGTH) {
    throw new CalculatorError(
      'INVALID_TICKER',
      `Ticker handlerLatex exceeds maximum length of ${MAX_ACTION_LATEX_LENGTH} characters.`,
    );
  }

  if (hasTopLevelDelimiter(trimmed, new Set([',', ';']))) {
    throw new CalculatorError(
      'INVALID_TICKER',
      'Host-side ticker supports only a single simple action assignment (e.g. "t \\to t + 0.1"); multi-action lists are unsupported.',
    );
  }

  ACTION_ARROW_RE.lastIndex = 0;
  const matches = Array.from(trimmed.matchAll(ACTION_ARROW_RE));
  if (matches.length !== 1 || matches[0].index === undefined) {
    throw new CalculatorError(
      'INVALID_TICKER',
      `Unsupported ticker handler "${trimmed}". Host-side ticker requires exactly one action arrow (\\to, \\rightarrow, →, or ->), e.g. "t \\to t + 0.1".`,
    );
  }

  const arrow = matches[0][0];
  const arrowIndex = matches[0].index;
  const target = trimmed.slice(0, arrowIndex).trim();
  const rhsLatex = trimmed.slice(arrowIndex + arrow.length).trim();

  if (!SCALAR_TARGET_RE.test(target)) {
    throw new CalculatorError(
      'INVALID_TICKER',
      `Unsupported ticker target "${target}". Target must be a single mutable scalar identifier (not x, y, e, \\pi, or \\tau).`,
    );
  }
  if (!rhsLatex) {
    throw new CalculatorError(
      'INVALID_TICKER',
      `Ticker action "${trimmed}" is missing its right-hand side expression.`,
    );
  }
  if (hasTopLevelDelimiter(rhsLatex, new Set(['=']))) {
    throw new CalculatorError(
      'INVALID_TICKER',
      `Unsupported ticker right-hand side "${rhsLatex}". Assignments and equations are not allowed inside the action expression.`,
    );
  }
  if (/:=/.test(rhsLatex)) {
    throw new CalculatorError('INVALID_TICKER', `Unsupported ticker right-hand side "${rhsLatex}".`);
  }

  return { target, rhsLatex };
}

/**
 * Finds the unique scalar assignment expression defining `target` in the calculator.
 */
export function findScalarExpressionByTarget(
  expressions: DesmosExpressionState[],
  target: string,
): { id: string; latex: string } {
  const normalizedTarget = normalizeIdentifier(target);
  const assignRe = new RegExp(`^\\s*(${SCALAR_LHS_PATTERN})\\s*=\\s*(.+)$`);
  const matches: Array<{ id: string; latex: string }> = [];

  for (const expr of expressions) {
    if ((expr.type ?? 'expression') !== 'expression' || typeof expr.latex !== 'string') {
      continue;
    }
    const m = assignRe.exec(expr.latex);
    if (!m) continue;
    // Reject relational/comparison formulas like a = b = c? Keep simple lhs check.
    if (normalizeIdentifier(m[1]) === normalizedTarget) {
      matches.push({ id: expr.id, latex: expr.latex });
    }
  }

  if (matches.length === 0) {
    throw new CalculatorError(
      'INVALID_TICKER',
      `Host-side ticker target "${target}" is not defined as a scalar expression (e.g. "${target}=0").`,
    );
  }
  if (matches.length > 1) {
    throw new CalculatorError(
      'INVALID_TICKER',
      `Host-side ticker target "${target}" is ambiguous (${matches.length} matching scalar expressions found).`,
    );
  }

  return matches[0];
}

/**
 * Normalizes a ticker interval in milliseconds, enforcing the 16ms floor and upper bound.
 */
export function normalizeTickerIntervalMs(
  rawMs: number,
  sourceLatex: string,
): { intervalMs: number; clamped: boolean } {
  if (!Number.isFinite(rawMs) || rawMs < 0) {
    throw new CalculatorError(
      'INVALID_TICKER',
      `Invalid ticker minStepLatex "${sourceLatex}": expected a non-negative finite number of milliseconds.`,
    );
  }
  if (rawMs > MAX_TICKER_INTERVAL_MS) {
    throw new CalculatorError(
      'INVALID_TICKER',
      `Ticker minStepLatex "${sourceLatex}" (${rawMs}ms) exceeds maximum allowed interval of ${MAX_TICKER_INTERVAL_MS}ms.`,
    );
  }
  if (rawMs < MIN_TICKER_INTERVAL_MS) {
    return { intervalMs: MIN_TICKER_INTERVAL_MS, clamped: true };
  }
  return { intervalMs: Math.round(rawMs), clamped: false };
}
