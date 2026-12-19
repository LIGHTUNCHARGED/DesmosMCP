import type { AnimationMode, GraphExpression, MathExpression } from '../src/domain.js';
import { CalculatorError, formatLatexNumber, parsePlainFiniteNumber } from './helpers.js';

const BASE_MS = 4000;
const TICK_MS = 50;
const MODES = new Set<AnimationMode>([
  'LOOP_FORWARD_REVERSE',
  'LOOP_FORWARD',
  'PLAY_ONCE',
  'PLAY_INDEFINITELY',
]);
const GREEK =
  '\\\\(?:alpha|beta|gamma|delta|epsilon|varepsilon|zeta|eta|theta|vartheta|iota|kappa|lambda|mu|nu|xi|omicron|rho|varrho|sigma|varsigma|upsilon|phi|varphi|chi|psi|omega|Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Upsilon|Phi|Psi|Omega)';
const SUB = '_(?:\\{[a-zA-Z0-9]+\\}|[a-zA-Z0-9])';
const ASSIGN_RE = new RegExp(
  `^\\s*((?:(?:${GREEK}|[a-zA-Z])${SUB}|${GREEK}|\\\\(?:pi|tau)(?=${SUB})${SUB}|[a-df-wzA-Z]))\\s*=\\s*(.+?)\\s*$`,
);
const SCI_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))\s*\\(?:cdot|times)\s*10\^\{\s*([+-]?\d+)\s*\}$/;

type Entry = {
  target: string;
  min: number;
  max: number;
  span: number;
  step: number;
  mode: AnimationMode;
  speed: number;
  animationMode?: AnimationMode;
  animationSpeed?: number;
  playing: boolean;
  phase: number;
  lastValue: number;
  dir: 1 | -1;
  lastAt: number;
};

const isCustom = (expr: GraphExpression): boolean =>
  (expr as { animationMode?: unknown }).animationMode !== undefined ||
  (expr as { animationSpeed?: unknown }).animationSpeed !== undefined;

function fail(msg: string): never {
  throw new CalculatorError('UNSUPPORTED_CAPABILITY', msg);
}

function parseNum(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  const plain = parsePlainFiniteNumber(s);
  if (plain !== null) return Object.is(plain, -0) ? 0 : plain;
  const sci = SCI_RE.exec(s);
  const num = sci ? Number(`${sci[1]}e${sci[2]}`) : NaN;
  return Number.isFinite(num) ? (Object.is(num, -0) ? 0 : num) : null;
}

function parseSlider(expr: MathExpression, now: number): Entry {
  const {
    animationMode: m,
    animationSpeed: sp,
    playing: p,
  } = expr as { animationMode?: unknown; animationSpeed?: unknown; playing?: unknown };
  if (m !== undefined && (typeof m !== 'string' || !MODES.has(m as AnimationMode)))
    fail(`Expression "${expr.id}": unsupported animationMode "${String(m)}".`);
  if (sp !== undefined && (typeof sp !== 'number' || !Number.isFinite(sp) || sp <= 0 || sp > 100))
    fail(`Expression "${expr.id}": animationSpeed must be in (0, 100].`);
  if (p !== undefined && typeof p !== 'boolean')
    fail(`Expression "${expr.id}": playing must be a boolean.`);
  const match = typeof expr.latex === 'string' ? ASSIGN_RE.exec(expr.latex) : null;
  const value = match ? parseNum(match[2]) : null;
  if (!match || value === null)
    fail(`Expression "${expr.id}": custom playback requires a numeric scalar slider assignment.`);
  const min = expr.sliderBounds ? parseNum(expr.sliderBounds.min) : -10;
  const max = expr.sliderBounds ? parseNum(expr.sliderBounds.max) : 10;
  if (min === null || max === null || !(min < max))
    fail(
      `Expression "${expr.id}": custom playback requires finite numeric sliderBounds with min < max.`,
    );
  const span = max - min;
  const speed = expr.animationSpeed ?? 1;
  if (!Number.isFinite(span) || span <= 0 || !Number.isFinite((span * speed) / BASE_MS))
    fail(`Expression "${expr.id}": sliderBounds span or speed exceeds numeric range.`);
  const rawStep = expr.sliderBounds?.step;
  const step =
    rawStep === undefined || (typeof rawStep === 'string' && rawStep.trim() === '')
      ? 0
      : parseNum(rawStep);
  if (step === null || step < 0)
    fail(`Expression "${expr.id}": custom playback requires a non-negative numeric sliderBounds.step.`);
  return {
    target: match[1],
    min,
    max,
    span,
    step,
    speed,
    mode: expr.animationMode ?? 'LOOP_FORWARD_REVERSE',
    animationMode: expr.animationMode,
    animationSpeed: expr.animationSpeed,
    playing: expr.playing === true,
    phase: value,
    lastValue: value,
    dir: 1,
    lastAt: now,
  };
}

function quantize(e: Entry, raw: number): number {
  let val = e.step > 0 ? e.min + Math.round((raw - e.min) / e.step) * e.step : raw;
  if (e.mode !== 'PLAY_INDEFINITELY') val = Math.min(e.max, Math.max(e.min, val));
  const scale = Math.max(Math.abs(val), Math.abs(e.min), Math.abs(e.max), e.span);
  if (scale > 0 && e.span / scale >= 1e-9) val = Number(val.toPrecision(12));
  return Object.is(val, -0) ? 0 : val;
}

function advance(e: Entry, dtMs: number): void {
  const delta = (e.span * e.speed * dtMs) / BASE_MS;
  if (e.mode === 'PLAY_ONCE') {
    const next = e.phase + delta;
    e.phase = next >= e.max ? e.max : next;
    if (next >= e.max) e.playing = false;
  } else if (e.mode === 'LOOP_FORWARD') {
    e.phase = e.min + ((((e.phase + delta - e.min) % e.span) + e.span) % e.span);
  } else if (e.mode === 'PLAY_INDEFINITELY') {
    const next = e.phase + delta;
    if (!Number.isFinite(next) || Math.abs(next) > 1e100) e.playing = false;
    else e.phase = next;
  } else {
    const period = 2 * e.span;
    const clamped = Math.min(e.max, Math.max(e.min, e.phase));
    const u = e.dir === 1 ? clamped - e.min : period - (clamped - e.min);
    const nextU = (((u + delta) % period) + period) % period;
    e.dir = nextU <= e.span ? 1 : -1;
    e.phase = nextU <= e.span ? e.min + nextU : e.max - (nextU - e.span);
  }
}

export function forDesmos(expr: GraphExpression): GraphExpression {
  if (expr.type !== 'expression' || !isCustom(expr)) return expr;
  const { animationMode: _m, animationSpeed: _s, ...rest } = expr;
  return { ...rest, playing: false };
}

export class Playback {
  private readonly entries = new Map<string, Entry>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private epoch = 0;

  constructor(
    private readonly write: (patches: { id: string; latex: string }[]) => void,
    private readonly changed: () => void,
  ) {}

  configure(expressions: GraphExpression[]): void {
    const now = Date.now(),
      parsed = new Map<string, Entry>(),
      next = new Map<string, Entry>();
    for (const expr of expressions) {
      if (!isCustom(expr)) continue;
      if (expr.type !== 'expression')
        fail(`Expression "${expr.id}": custom playback only supports math expressions.`);
      if (parsed.has(expr.id)) fail(`Expression "${expr.id}": duplicate custom slider id.`);
      parsed.set(expr.id, parseSlider(expr, now));
    }
    for (const [id, spec] of parsed) {
      const prev = this.entries.get(id);
      const same =
        prev &&
        prev.target === spec.target &&
        prev.min === spec.min &&
        prev.max === spec.max &&
        prev.step === spec.step &&
        prev.mode === spec.mode &&
        prev.speed === spec.speed;
      if (prev && same && prev.playing && spec.playing) {
        if (spec.lastValue !== prev.lastValue) {
          prev.phase = spec.lastValue;
          prev.lastValue = spec.lastValue;
          prev.lastAt = now;
        }
        prev.animationMode = spec.animationMode;
        prev.animationSpeed = spec.animationSpeed;
        next.set(id, prev);
      } else {
        if (spec.playing && spec.mode === 'PLAY_ONCE' && spec.phase >= spec.max) spec.phase = spec.min;
        next.set(id, spec);
      }
    }
    this.entries.clear();
    for (const [id, entry] of next) this.entries.set(id, entry);
    this.syncTimer();
  }

  project(expr: GraphExpression): GraphExpression {
    const entry = expr.type === 'expression' ? this.entries.get(expr.id) : undefined;
    if (!entry || expr.type !== 'expression') return expr;
    const { animationMode: _m, animationSpeed: _s, ...rest } = expr;
    return {
      ...rest,
      ...(entry.animationMode !== undefined ? { animationMode: entry.animationMode } : {}),
      ...(entry.animationSpeed !== undefined ? { animationSpeed: entry.animationSpeed } : {}),
      playing: entry.playing,
    };
  }

  stop(): void {
    this.epoch += 1;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.entries.clear();
  }

  private syncTimer(): void {
    const anyPlaying = Array.from(this.entries.values()).some((e) => e.playing);
    if (anyPlaying && this.timer === undefined) this.timer = setInterval(() => this.tick(), TICK_MS);
    else if (!anyPlaying && this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private tick(): void {
    const now = Date.now(),
      epoch = this.epoch,
      patches: { id: string; latex: string }[] = [];
    let stoppedAny = false;
    for (const [id, e] of this.entries) {
      if (!e.playing) continue;
      const dt = Math.max(0, now - e.lastAt);
      e.lastAt = now;
      advance(e, dt);
      if (!e.playing) stoppedAny = true;
      const value = quantize(e, e.phase);
      if (value !== e.lastValue) {
        e.lastValue = value;
        patches.push({ id, latex: `${e.target}=${formatLatexNumber(value)}` });
      }
    }
    if (stoppedAny) this.syncTimer();
    if (patches.length > 0) this.write(patches);
    if (epoch === this.epoch && (patches.length > 0 || stoppedAny)) this.changed();
  }
}
