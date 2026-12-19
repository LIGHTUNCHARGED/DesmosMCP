import type { GraphExpression, GraphSpec, MathExpression } from '../src/domain.js';
import {
  CalculatorError,
  type DesmosCalculatorInstance,
  findScalarExpressionByTarget,
  formatLatexNumber,
  parseSimpleAction,
} from './helpers.js';
import { Playback, forDesmos } from './playback.js';

// The host owns these semantics. Only documented expression fields are passed
// to setExpressions. The native snapshot remains opaque in both directions.
export class Controls {
  private metadata = new Map<string, GraphExpression>();
  private playback: Playback;
  private epoch = 0;
  private clicks: { id: string; action: ReturnType<typeof parseSimpleAction> }[] = [];
  private busy = false;
  constructor(
    private element: HTMLElement,
    private calc: DesmosCalculatorInstance,
    private evaluate: (latex: string) => Promise<number | number[] | null>,
    private write: (updates: { id: string; latex: string }[]) => void,
    private change: (animation?: boolean) => void,
  ) {
    this.playback = new Playback(
      (patches) => {
        // Native edits can remove or redefine a slider between timer ticks.
        const current = new Map(this.calc.getExpressions().map((e) => [e.id, e]));
        const safe = patches.filter((p) => {
          const prev = this.metadata.get(p.id);
          if (prev?.type !== 'expression' || current.get(p.id)?.latex !== prev.latex) return false;
          this.metadata.set(p.id, { ...prev, latex: p.latex });
          return true;
        });
        if (safe.length) write(safe);
        if (safe.length !== patches.length) this.playback.stop();
      },
      () => change(true),
    );
    element.addEventListener?.('click', this.onClick, true);
  }
  prepare(spec: GraphSpec): GraphSpec {
    this.epoch++;
    this.playback.stop();
    this.clicks = [];
    this.metadata = new Map(spec.expressions.map((e) => [e.id, e]));
    const expressions = spec.expressions.map((e): GraphExpression => {
      if (e.type === 'folder') {
        if (e.collapsed || e.hidden)
          throw new CalculatorError(
            'UNSUPPORTED_CAPABILITY',
            'The embedded host supports visible folder headings only',
          );
        return { id: e.id, type: 'text', text: e.title, secret: e.secret };
      }
      const mapped = forDesmos(e);
      if (mapped.type === 'expression') {
        const { folderId, clickableInfo, ...plain } = mapped;
        if (clickableInfo?.enabled) {
          if (this.clicks.length >= 16 || !clickableInfo.latex)
            throw new CalculatorError(
              'UNSUPPORTED_CAPABILITY',
              'Use up to 16 clickable points with scalar action bindings',
            );
          this.clicks.push({ id: e.id, action: parseSimpleAction(clickableInfo.latex) });
        }
        return plain;
      }
      if (mapped.type === 'table')
        return {
          ...mapped,
          folderId: undefined,
          columns: mapped.columns.map(({ id, ...column }) => column),
        };
      return { ...e, folderId: undefined };
    });
    return { ...spec, expressions };
  }
  async start(spec: GraphSpec) {
    for (const { action } of this.clicks)
      findScalarExpressionByTarget(this.calc.getExpressions(), action.target);
    const points = spec.expressions.filter(
      (e): e is MathExpression => e.type === 'expression' && !!e.clickableInfo?.enabled,
    );
    if (points.length) {
      const values = await this.positions(points);
      if (!Array.isArray(values) || values.length !== 2 * points.length)
        throw new CalculatorError(
          'UNSUPPORTED_CAPABILITY',
          'Click bindings require explicit finite 2D point expressions',
        );
    }
    this.playback.configure(spec.expressions);
  }
  project(e: GraphExpression): GraphExpression {
    const meta = this.metadata.get(e.id);
    if (!meta) return e;
    if (meta.type === 'folder' && e.type === 'text' && e.text.length <= 200)
      return { ...meta, title: e.text };
    if (e.type === 'folder' || meta.type === 'folder') return e;
    if (meta.folderId) e.folderId = meta.folderId;
    if (meta.type === 'expression' && e.type === 'expression') {
      if (meta.dependencies) e.dependencies = meta.dependencies;
      if (meta.clickableInfo) e.clickableInfo = meta.clickableInfo;
    }
    if (meta.type === 'table' && e.type === 'table')
      e.columns.forEach((c, i) => {
        if (meta.columns[i]?.id) c.id = meta.columns[i].id;
      });
    return this.playback.project(e);
  }
  private positions(points: { latex: string }[]) {
    const coords = points.flatMap((p) =>
      ['x', 'y'].map((axis) => '\\left(' + p.latex + '\\right).' + axis),
    );
    return this.evaluate('\\left[' + coords.join(',') + '\\right]');
  }
  private onClick = (event: MouseEvent) => {
    if (!this.clicks.length || this.busy || event.button !== 0) return;
    const rect = this.element.getBoundingClientRect();
    const x = event.clientX - rect.left,
      y = event.clientY - rect.top;
    const bounds = this.calc.graphpaperBounds?.pixelCoordinates;
    if (!bounds || x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return;
    this.busy = true;
    void this.activate(x, y, this.epoch)
      .catch(() => {
        /* A point can become undefined after a human edit. */
      })
      .finally(() => {
        this.busy = false;
      });
  };
  private async activate(x: number, y: number, epoch: number) {
    const raw = this.calc.getExpressions();
    const points = this.clicks.flatMap((c) => {
      const e = raw.find((e) => e.id === c.id);
      return e?.latex && !e.hidden ? [{ ...c, latex: e.latex }] : [];
    });
    if (!points.length) return;
    const values = await this.positions(points);
    if (!Array.isArray(values) || this.epoch !== epoch) return;
    for (let i = points.length - 1; i >= 0; i--) {
      const p = this.calc.mathToPixels?.({ x: values[2 * i], y: values[2 * i + 1] });
      if (!p || !(Math.hypot(p.x - x, p.y - y) <= 12)) continue;
      const { target, rhsLatex } = points[i].action;
      const before = findScalarExpressionByTarget(raw, target);
      const value = await this.evaluate(rhsLatex);
      if (this.epoch !== epoch || typeof value !== 'number' || !Number.isFinite(value)) return;
      const current = findScalarExpressionByTarget(this.calc.getExpressions(), target);
      if (current.id !== before.id || current.latex !== before.latex) return;
      this.write([{ id: current.id, latex: target + '=' + formatLatexNumber(value) }]);
      this.change();
      return;
    }
  }
  destroy() {
    this.epoch++;
    this.playback.stop();
    this.element.removeEventListener?.('click', this.onClick, true);
  }
}
