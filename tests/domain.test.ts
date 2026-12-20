import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  Bounds,
  DEFAULT_SETTINGS,
  DEFAULT_VIEWPORT,
  DomainBounds,
  DomainError,
  ErrorCode,
  EvaluateLatex,
  ExportDocument,
  FolderExpression,
  GraphExpression,
  GraphSpec,
  IdempotencyKey,
  LIMITS,
  MathExpression,
  Operation,
  OperationList,
  Settings,
  SliderBounds,
  SnapshotId,
  SnapshotLabel,
  TableExpression,
  TextExpression,
  Ticker,
  applyOperations,
  canonicalJson,
  formatZodIssues,
  isScalarSliderLatex,
  normalizeTickerMinStep,
  validateBatchSize,
  validateNativeState,
  validateSpecSize,
} from '../src/domain.js';

function makeBaseSpec(overrides: Partial<GraphSpec> = {}): GraphSpec {
  return {
    schemaVersion: '1.0',
    id: 'graph_test_1',
    title: 'Test graph',
    calculatorType: '2d',
    expressions: [
      {
        id: 'slider_a',
        type: 'expression',
        latex: 'a=1',
        color: '#2563eb',
        sliderBounds: { min: '-5', max: '5', step: '0.1' },
        playing: false,
        animationMode: 'LOOP_FORWARD_REVERSE',
        animationSpeed: 1,
      },
      {
        id: 'curve_1',
        type: 'expression',
        latex: 'y=ax^2',
        color: '#c74440',
        lineStyle: 'SOLID',
        lineWidth: 2.5,
        lineOpacity: 0.9,
        dependencies: ['slider_a'],
      },
    ],
    viewport: { ...DEFAULT_VIEWPORT },
    settings: { ...DEFAULT_SETTINGS },
    ...overrides,
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

describe('domain module boundaries', () => {
  it('has no Node.js built-in imports', () => {
    const source = readFileSync(new URL('../src/domain.ts', import.meta.url), 'utf8');
    assert.equal(/from\s+['"]node:/.test(source), false);
    assert.equal(/require\(['"]/.test(source), false);
  });
});

describe('domain schemas', () => {
  it('validates Bounds and enforces ordering, finiteness, limits, and strict keys', () => {
    assert.deepEqual(Bounds.parse({ left: -10, right: 10, bottom: -5, top: 5 }), {
      left: -10,
      right: 10,
      bottom: -5,
      top: 5,
    });

    assert.equal(Bounds.safeParse({ left: 10, right: 10, bottom: -5, top: 5 }).success, false);
    assert.equal(Bounds.safeParse({ left: 10, right: -10, bottom: -5, top: 5 }).success, false);
    assert.equal(Bounds.safeParse({ left: -10, right: 10, bottom: 5, top: 5 }).success, false);
    assert.equal(Bounds.safeParse({ left: -10, right: 10, bottom: 6, top: 5 }).success, false);
    assert.equal(Bounds.safeParse({ left: Number.NaN, right: 10, bottom: -5, top: 5 }).success, false);
    assert.equal(Bounds.safeParse({ left: -Infinity, right: 10, bottom: -5, top: 5 }).success, false);
    assert.equal(
      Bounds.safeParse({ left: -LIMITS.maxAbsBound - 1, right: 10, bottom: -5, top: 5 }).success,
      false,
    );
    assert.equal(
      Bounds.safeParse({ left: -10, right: 10, bottom: -5, top: 5, extra: true }).success,
      false,
    );
  });

  it('validates SliderBounds and DomainBounds', () => {
    assert.equal(SliderBounds.safeParse({ min: '-5', max: '5', step: '0.1' }).success, true);
    assert.equal(SliderBounds.safeParse({ min: '-\\pi', max: '\\pi' }).success, true);
    assert.equal(SliderBounds.safeParse({ min: '0', max: '10', step: '' }).success, true);
    assert.equal(SliderBounds.safeParse({ min: '5', max: '-5' }).success, false);
    assert.equal(SliderBounds.safeParse({ min: '0', max: '10', step: '-1' }).success, false);
    assert.equal(SliderBounds.safeParse({ min: 0, max: 10 }).success, false);

    assert.equal(DomainBounds.safeParse({ min: '0', max: '2\\pi' }).success, true);
    assert.equal(DomainBounds.safeParse({ min: '10', max: '2' }).success, false);
  });

  it('validates all GraphExpression variants', () => {
    const math = MathExpression.parse({
      id: 'm1',
      type: 'expression',
      latex: '(cos(t), sin(t))',
      color: 'rgb(37, 99, 235)',
      lineStyle: 'DASHED',
      lineWidth: '2.5',
      lineOpacity: 0.75,
      pointStyle: 'OPEN',
      pointSize: 8,
      pointOpacity: '0.8',
      points: true,
      lines: true,
      fill: false,
      fillOpacity: 0.2,
      label: 'P',
      showLabel: true,
      labelSize: '1.2',
      labelOrientation: 'ABOVE_RIGHT',
      dragMode: 'XY',
      parametricDomain: { min: '0', max: '2\\pi' },
      polarDomain: { min: '0', max: '\\pi' },
      folderId: 'f1',
      dependencies: ['a'],
      clickableInfo: { enabled: true, latex: 'a \\to a + 1', description: 'Step a' },
      playing: true,
      animationMode: 'PLAY_ONCE',
      animationSpeed: 2,
      readonly: false,
      secret: false,
      hidden: false,
    });
    assert.equal(math.type, 'expression');

    assert.equal(MathExpression.safeParse({ id: ' ', type: 'expression', latex: 'y=x' }).success, false);
    assert.equal(
      MathExpression.safeParse({ id: 'bad\nid', type: 'expression', latex: 'y=x' }).success,
      false,
    );
    assert.equal(
      MathExpression.safeParse({
        id: 'm2',
        type: 'expression',
        latex: 'y=x',
        color: 'red; background:url(x)',
      }).success,
      false,
    );
    assert.equal(
      MathExpression.safeParse({
        id: 'm3',
        type: 'expression',
        latex: 'y=x',
        lineOpacity: 1.5,
      }).success,
      false,
    );
    assert.equal(
      MathExpression.safeParse({
        id: 'm4',
        type: 'expression',
        latex: 'y=x',
        unknownField: 1,
      }).success,
      false,
    );

    const table = TableExpression.parse({
      id: 't1',
      type: 'table',
      columns: [
        { id: 'c1', latex: 'x_1', values: ['1', '2', '3'] },
        { id: 'c2', latex: 'y_1', values: ['2', '4', '6'], color: '#388c46', lines: true },
      ],
    });
    assert.equal(table.columns.length, 2);

    assert.equal(
      TableExpression.safeParse({ id: 't_empty', type: 'table', columns: [] }).success,
      false,
    );
    assert.equal(
      TableExpression.safeParse({
        id: 't_dup',
        type: 'table',
        columns: [
          { id: 'dup', latex: 'x_1', values: ['1'] },
          { id: 'dup', latex: 'y_1', values: ['2'] },
        ],
      }).success,
      false,
    );
    assert.equal(
      TableExpression.safeParse({
        id: 't_cols',
        type: 'table',
        columns: Array.from({ length: LIMITS.maxTableColumns + 1 }, (_, i) => ({
          latex: `x_${i}`,
          values: [],
        })),
      }).success,
      false,
    );
    assert.equal(
      TableExpression.safeParse({
        id: 't_rows',
        type: 'table',
        columns: [
          {
            latex: 'x_1',
            values: Array.from({ length: LIMITS.maxTableRows + 1 }, (_, i) => String(i)),
          },
        ],
      }).success,
      false,
    );
    assert.equal(
      TableExpression.safeParse({
        id: 't_cells',
        type: 'table',
        columns: Array.from({ length: 11 }, (_, i) => ({
          latex: `x_${i}`,
          values: Array.from({ length: 1000 }, () => '1'),
        })),
      }).success,
      false,
    );

    const text = TextExpression.parse({ id: 'note1', type: 'text', text: 'Projectile motion note' });
    assert.equal(text.type, 'text');
    assert.equal(
      TextExpression.safeParse({
        id: 'note2',
        type: 'text',
        text: 'a'.repeat(LIMITS.maxTextLength + 1),
      }).success,
      false,
    );

    const folder = FolderExpression.parse({
      id: 'f1',
      type: 'folder',
      title: 'Parameters',
      collapsed: true,
    });
    assert.equal(folder.type, 'folder');
    assert.equal(
      FolderExpression.safeParse({ id: 'f2', type: 'folder', title: 'Nested', folderId: 'f1' }).success,
      false,
    );

    assert.equal(GraphExpression.safeParse({ id: 'x', type: 'image', url: 'x' }).success, false);
  });

  it('validates Settings, Ticker, GraphSpec, ExportDocument, and ErrorCode', () => {
    assert.equal(
      Settings.safeParse({
        angleMode: 'degrees',
        showGrid: true,
        showXAxis: true,
        showYAxis: true,
        xAxisLabel: 'Time (s)',
        yAxisLabel: 'Height (m)',
        xAxisStep: 1,
        yAxisStep: 5,
        xAxisArrowMode: 'POSITIVE',
        yAxisArrowMode: 'BOTH',
        xAxisMinorSubdivisions: 4,
        yAxisMinorSubdivisions: 2,
        xAxisNumbers: true,
        yAxisNumbers: true,
        polarMode: false,
        polarNumbers: true,
        lockViewport: false,
        fontSize: 16,
        projectorMode: false,
        invertedColors: false,
        squareAxes: true,
      }).success,
      true,
    );
    assert.equal(Settings.safeParse({ angleMode: 'gradians' }).success, false);
    assert.equal(Settings.safeParse({ degreeMode: true }).success, false);

    assert.equal(
      Ticker.safeParse({ handlerLatex: 't \\to t + 0.1', minStepLatex: '16', playing: true, open: true })
        .success,
      true,
    );
    assert.equal(
      Ticker.safeParse({
        handlerLatex: 't \\to t + 0.1',
        minStepLatex: '0',
        playing: false,
        open: false,
      }).success,
      true,
    );
    assert.equal(
      Ticker.safeParse({ handlerLatex: 't \\to t + 0.1', minStepLatex: '', playing: false, open: false })
        .success,
      true,
    );
    assert.equal(
      Ticker.safeParse({
        handlerLatex: 't \\to t + 0.1',
        minStepLatex: '-5',
        playing: false,
        open: false,
      }).success,
      false,
    );

    const spec = makeBaseSpec({
      description: 'Quadratic explorer',
      expressions: [
        { id: 'folder_1', type: 'folder', title: 'Setup' },
        { id: 'note_1', type: 'text', text: 'Adjust a', folderId: 'folder_1' },
        { id: 'slider_a', type: 'expression', latex: 'a=1', folderId: 'folder_1' },
        {
          id: 'tbl_1',
          type: 'table',
          folderId: 'folder_1',
          columns: [
            { latex: 'x_1', values: ['0', '1'] },
            { latex: 'y_1', values: ['0', '1'] },
          ],
        },
      ],
      ticker: { handlerLatex: 'a \\to a + 0.1', minStepLatex: '50', playing: false, open: true },
      metadata: { tags: ['algebra'], simulationType: 'quadratic' },
    });
    assert.equal(GraphSpec.safeParse(spec).success, true);

    assert.equal(GraphSpec.safeParse({ ...spec, schemaVersion: '2.0' }).success, false);
    assert.equal(GraphSpec.safeParse({ ...spec, calculatorType: '3d' }).success, false);
    assert.equal(
      GraphSpec.safeParse({
        ...spec,
        expressions: [
          { id: 'dup', type: 'expression', latex: 'y=x' },
          { id: 'dup', type: 'expression', latex: 'y=2x' },
        ],
      }).success,
      false,
    );
    assert.equal(
      GraphSpec.safeParse({
        ...spec,
        expressions: [{ id: 'orphan', type: 'expression', latex: 'y=x', folderId: 'missing' }],
      }).success,
      false,
    );
    assert.equal(
      GraphSpec.safeParse({
        ...spec,
        expressions: [
          { id: 'not_folder', type: 'expression', latex: 'a=1' },
          { id: 'child', type: 'expression', latex: 'y=ax', folderId: 'not_folder' },
        ],
      }).success,
      false,
    );
    assert.equal(
      GraphSpec.safeParse({
        ...spec,
        expressions: Array.from({ length: LIMITS.maxExpressions + 1 }, (_, i) => ({
          id: `e_${i}`,
          type: 'expression' as const,
          latex: `y=${i}`,
        })),
      }).success,
      false,
    );

    assert.equal(
      ExportDocument.safeParse({
        schemaVersion: '1.0',
        spec,
        nativeState: { version: 11 },
        title: 'Exported',
        createdAt: '2026-12-19T15:30:00Z',
        apiVersion: '1.12',
      }).success,
      true,
    );
    assert.equal(
      ExportDocument.safeParse({ schemaVersion: '1.0', spec, nativeState: null }).success,
      true,
    );
    assert.equal(
      ExportDocument.safeParse({ schemaVersion: '1.0', spec, nativeState: 'invalid' }).success,
      false,
    );
    assert.equal(
      ExportDocument.safeParse({ schemaVersion: '1.0', spec, nativeState: [1, 2] }).success,
      false,
    );

    assert.equal(ErrorCode.safeParse('REVISION_CONFLICT').success, true);
    assert.equal(ErrorCode.safeParse('UNKNOWN').success, false);
    const err = new DomainError('GRAPH_NOT_FOUND', 'missing');
    assert.equal(err.code, 'GRAPH_NOT_FOUND');
    assert.equal(err.name, 'DomainError');
  });

  it('validates all 10 Operation variants and batch limit', () => {
    const ops: Operation[] = [
      { op: 'upsert_expression', expression: { id: 'e1', type: 'expression', latex: 'y=x' } },
      { op: 'set_expression', id: 'e2', latex: 'y=x^2', color: '#000000' },
      { op: 'remove_expression', expressionId: 'e1' },
      { op: 'set_slider', expressionId: 'a', value: 2 },
      { op: 'set_color', expressionId: 'e2', color: '#2563eb' },
      { op: 'set_viewport', bounds: { left: -5, right: 5, bottom: -5, top: 5 } },
      { op: 'update_settings', settings: { angleMode: 'degrees' } },
      {
        op: 'configure_ticker',
        ticker: { handlerLatex: 'a \\to a + 1', minStepLatex: '100', playing: true, open: true },
      },
      { op: 'add_expression', expression: { id: 'e3', type: 'text', text: 'hi' } },
      { op: 'update_expression', expressionId: 'e3', patch: { text: 'updated' } },
    ];
    assert.equal(OperationList.parse(ops).length, 10);
    assert.equal(Operation.safeParse({ op: 'eval_js', code: '1+1' }).success, false);
    assert.equal(
      Operation.safeParse({ op: 'remove_expression', expressionId: 'a', extra: 1 }).success,
      false,
    );
    assert.equal(
      OperationList.safeParse(
        Array.from({ length: LIMITS.maxOperationsPerBatch + 1 }, () => ({
          op: 'set_viewport',
          bounds: DEFAULT_VIEWPORT,
        })),
      ).success,
      false,
    );
  });
});

describe('pure helpers', () => {
  it('normalizes ticker minStepLatex with >= 16 ms floor', () => {
    assert.equal(normalizeTickerMinStep(''), '16');
    assert.equal(normalizeTickerMinStep('   '), '16');
    assert.equal(normalizeTickerMinStep('0'), '16');
    assert.equal(normalizeTickerMinStep('10'), '16');
    assert.equal(normalizeTickerMinStep('15.9'), '16');
    assert.equal(normalizeTickerMinStep('16'), '16');
    assert.equal(normalizeTickerMinStep('100'), '100');
    assert.equal(normalizeTickerMinStep('\\Delta t'), '\\Delta t');
    assert.throws(
      () => normalizeTickerMinStep('-1'),
      (err: unknown) => err instanceof DomainError && err.code === 'INVALID_INPUT',
    );
  });

  it('recognizes scalar slider LaTeX strictly', () => {
    assert.equal(isScalarSliderLatex('a=1'), true);
    assert.equal(isScalarSliderLatex('a = -2.5'), true);
    assert.equal(isScalarSliderLatex('x_{0} = 3'), true);
    assert.equal(isScalarSliderLatex('v_1 = 4.2e-3'), true);
    assert.equal(isScalarSliderLatex('\\theta = 0.5'), true);
    assert.equal(isScalarSliderLatex('c = 1\\cdot 10^{-7}'), true);
    assert.equal(isScalarSliderLatex('e_{0} = 2'), true);

    assert.equal(isScalarSliderLatex('y=ax^2'), false);
    assert.equal(isScalarSliderLatex('x=3'), false);
    assert.equal(isScalarSliderLatex('y=3'), false);
    assert.equal(isScalarSliderLatex('e=2'), false);
    assert.equal(isScalarSliderLatex('\\pi=3'), false);
    assert.equal(isScalarSliderLatex('\\tau=6'), false);
    assert.equal(isScalarSliderLatex('a=b+1'), false);
    assert.equal(isScalarSliderLatex('f(x)=x^2'), false);
    assert.equal(isScalarSliderLatex('a=[1,2,3]'), false);
  });
});

describe('applyOperations', () => {
  it('is pure and does not mutate frozen inputs', () => {
    const base = deepFreeze(makeBaseSpec());
    const ops: Operation[] = deepFreeze([
      { op: 'set_slider', expressionId: 'slider_a', value: 2.5 },
      { op: 'set_color', expressionId: 'curve_1', color: '#388c46' },
      { op: 'update_settings', settings: { angleMode: 'degrees' } },
      { op: 'set_viewport', bounds: { left: -2, right: 2, bottom: -1, top: 9 } },
    ]) as Operation[];

    const next = applyOperations(base, ops);

    assert.notEqual(next, base);
    assert.equal(base.expressions[0].type === 'expression' && base.expressions[0].latex, 'a=1');
    assert.equal(next.expressions[0].type === 'expression' && next.expressions[0].latex, 'a=2.5');
    assert.equal(next.expressions[1].type === 'expression' && next.expressions[1].color, '#388c46');
    assert.deepEqual(next.settings, { angleMode: 'degrees', showGrid: true });
    assert.deepEqual(next.viewport, { left: -2, right: 2, bottom: -1, top: 9 });
  });

  it('handles add_expression and upsert_expression semantics', () => {
    const base = makeBaseSpec();
    const added = applyOperations(base, [
      { op: 'add_expression', expression: { id: 'note', type: 'text', text: 'hello' } },
    ]);
    assert.equal(added.expressions.length, 3);
    assert.equal(added.expressions[2].id, 'note');

    assert.throws(
      () =>
        applyOperations(base, [
          { op: 'add_expression', expression: { id: 'slider_a', type: 'expression', latex: 'a=9' } },
        ]),
      (err: unknown) => err instanceof DomainError && err.code === 'INVALID_INPUT',
    );

    const upserted = applyOperations(base, [
      {
        op: 'upsert_expression',
        expression: { id: 'slider_a', type: 'expression', latex: 'a=3' },
      },
      {
        op: 'upsert_expression',
        expression: { id: 'new_expr', type: 'expression', latex: 'y=x' },
      },
    ]);
    assert.equal(upserted.expressions.length, 3);
    assert.equal(upserted.expressions[0].id, 'slider_a');
    assert.equal(upserted.expressions[0].type === 'expression' && upserted.expressions[0].latex, 'a=3');
    assert.equal(
      upserted.expressions[0].type === 'expression' && upserted.expressions[0].color,
      undefined,
    );
    assert.equal(upserted.expressions[2].id, 'new_expr');
  });

  it('handles set_expression creating new or merging onto existing math expression', () => {
    const base = makeBaseSpec();
    const next = applyOperations(base, [
      { op: 'set_expression', id: 'slider_a', latex: 'a=4' },
      { op: 'set_expression', id: 'line_1', latex: 'y=2x+1', color: '#6042a6' },
    ]);
    const slider = next.expressions[0];
    assert.equal(slider.type, 'expression');
    if (slider.type === 'expression') {
      assert.equal(slider.latex, 'a=4');
      assert.equal(slider.color, '#2563eb');
      assert.deepEqual(slider.sliderBounds, { min: '-5', max: '5', step: '0.1' });
    }

    const created = next.expressions[2];
    assert.deepEqual(created, {
      id: 'line_1',
      type: 'expression',
      latex: 'y=2x+1',
      color: '#6042a6',
    });

    const withNote = applyOperations(base, [
      { op: 'add_expression', expression: { id: 'n1', type: 'text', text: 'note' } },
    ]);
    assert.throws(
      () => applyOperations(withNote, [{ op: 'set_expression', id: 'n1', latex: 'y=x' }]),
      (err: unknown) => err instanceof DomainError && err.code === 'INVALID_INPUT',
    );
  });

  it('handles update_expression across types and rejects mismatched patches', () => {
    const spec = makeBaseSpec({
      expressions: [
        { id: 'f1', type: 'folder', title: 'Old' },
        { id: 'n1', type: 'text', text: 'old note', folderId: 'f1' },
        {
          id: 't1',
          type: 'table',
          columns: [{ latex: 'x_1', values: ['1'] }],
        },
        { id: 'e1', type: 'expression', latex: 'y=x', color: '#000000' },
      ],
    });

    const updated = applyOperations(spec, [
      { op: 'update_expression', expressionId: 'f1', patch: { title: 'New', collapsed: true } },
      { op: 'update_expression', expressionId: 'n1', patch: { text: 'new note' } },
      {
        op: 'update_expression',
        expressionId: 't1',
        patch: { columns: [{ latex: 'x_1', values: ['1', '2'] }] },
      },
      { op: 'update_expression', expressionId: 'e1', patch: { lineStyle: 'DOTTED' } },
    ]);
    assert.equal(updated.expressions[0].type === 'folder' && updated.expressions[0].title, 'New');
    assert.equal(updated.expressions[1].type === 'text' && updated.expressions[1].text, 'new note');
    assert.equal(
      updated.expressions[2].type === 'table' && updated.expressions[2].columns[0].values.length,
      2,
    );
    assert.equal(
      updated.expressions[3].type === 'expression' && updated.expressions[3].lineStyle,
      'DOTTED',
    );
    assert.equal(
      updated.expressions[3].type === 'expression' && updated.expressions[3].color,
      '#000000',
    );

    assert.throws(
      () =>
        applyOperations(spec, [
          {
            op: 'update_expression',
            expressionId: 'e1',
            patch: { columns: [{ latex: 'x_1', values: ['1'] }] },
          },
        ]),
      (err: unknown) => err instanceof DomainError && err.code === 'INVALID_INPUT',
    );
    assert.throws(
      () =>
        applyOperations(spec, [
          { op: 'update_expression', expressionId: 'f1', patch: { folderId: 'f1' } },
        ]),
      (err: unknown) => err instanceof DomainError && err.code === 'INVALID_INPUT',
    );
    assert.throws(
      () =>
        applyOperations(spec, [
          { op: 'update_expression', expressionId: 'missing', patch: { color: '#000' } },
        ]),
      (err: unknown) => err instanceof DomainError && err.code === 'INVALID_INPUT',
    );
  });

  it('removes expressions, ungroups deleted folder children, and prunes dependencies', () => {
    const spec = makeBaseSpec({
      expressions: [
        { id: 'f1', type: 'folder', title: 'Group' },
        { id: 'a', type: 'expression', latex: 'a=1', folderId: 'f1' },
        { id: 'c', type: 'expression', latex: 'y=ax', folderId: 'f1', dependencies: ['a'] },
      ],
    });

    const withoutFolder = applyOperations(spec, [{ op: 'remove_expression', expressionId: 'f1' }]);
    assert.equal(withoutFolder.expressions.length, 2);
    assert.equal(
      withoutFolder.expressions[0].type === 'expression' && withoutFolder.expressions[0].folderId,
      undefined,
    );
    assert.equal(
      withoutFolder.expressions[1].type === 'expression' && withoutFolder.expressions[1].folderId,
      undefined,
    );

    const withoutA = applyOperations(withoutFolder, [{ op: 'remove_expression', expressionId: 'a' }]);
    assert.equal(withoutA.expressions.length, 1);
    assert.deepEqual(
      withoutA.expressions[0].type === 'expression' && withoutA.expressions[0].dependencies,
      [],
    );

    assert.throws(
      () => applyOperations(spec, [{ op: 'remove_expression', expressionId: 'nonexistent' }]),
      (err: unknown) => err instanceof DomainError && err.code === 'INVALID_INPUT',
    );
  });

  it('updates sliders cleanly and rejects non-slider targets', () => {
    const spec = makeBaseSpec({
      expressions: [
        { id: 'a', type: 'expression', latex: 'a = -2.5', sliderBounds: { min: '-5', max: '5' } },
        { id: 'theta', type: 'expression', latex: '\\theta = 1' },
        { id: 'curve', type: 'expression', latex: 'y = ax' },
        { id: 'note', type: 'text', text: 'a=1' },
      ],
    });

    const next = applyOperations(spec, [
      { op: 'set_slider', expressionId: 'a', value: -0 },
      { op: 'set_slider', expressionId: 'theta', value: 1e-7 },
      { op: 'set_slider', expressionId: 'theta', value: 3.14 },
    ]);
    assert.equal(next.expressions[0].type === 'expression' && next.expressions[0].latex, 'a = 0');
    assert.deepEqual(next.expressions[0].type === 'expression' && next.expressions[0].sliderBounds, {
      min: '-5',
      max: '5',
    });
    assert.equal(
      next.expressions[1].type === 'expression' && next.expressions[1].latex,
      '\\theta = 3.14',
    );

    const sci = applyOperations(spec, [{ op: 'set_slider', expressionId: 'theta', value: 1e-7 }]);
    assert.equal(
      sci.expressions[1].type === 'expression' && sci.expressions[1].latex,
      '\\theta = 1\\cdot 10^{-7}',
    );

    assert.throws(
      () => applyOperations(spec, [{ op: 'set_slider', expressionId: 'curve', value: 2 }]),
      (err: unknown) => err instanceof DomainError && err.code === 'INVALID_INPUT',
    );
    assert.throws(
      () => applyOperations(spec, [{ op: 'set_slider', expressionId: 'note', value: 2 }]),
      (err: unknown) => err instanceof DomainError && err.code === 'INVALID_INPUT',
    );
    assert.throws(
      () => applyOperations(spec, [{ op: 'set_slider', expressionId: 'missing', value: 2 }]),
      (err: unknown) => err instanceof DomainError && err.code === 'INVALID_INPUT',
    );
    assert.throws(
      () => applyOperations(spec, [{ op: 'set_slider', expressionId: 'a', value: Infinity }]),
      (err: unknown) => err instanceof DomainError && err.code === 'INVALID_INPUT',
    );
  });

  it('enforces set_color targets, ticker floor, and end-of-batch folder invariants', () => {
    const base = makeBaseSpec();
    const withTicker = applyOperations(base, [
      {
        op: 'configure_ticker',
        ticker: { handlerLatex: 'a \\to a + 0.1', minStepLatex: '5', playing: true, open: true },
      },
    ]);
    assert.deepEqual(withTicker.ticker, {
      handlerLatex: 'a \\to a + 0.1',
      minStepLatex: '16',
      playing: true,
      open: true,
    });

    const withFolderBatch = applyOperations(base, [
      {
        op: 'add_expression',
        expression: { id: 'child', type: 'expression', latex: 'y=x', folderId: 'late_folder' },
      },
      { op: 'add_expression', expression: { id: 'late_folder', type: 'folder', title: 'Late' } },
    ]);
    assert.equal(withFolderBatch.expressions.length, 4);

    assert.throws(
      () =>
        applyOperations(base, [
          {
            op: 'add_expression',
            expression: { id: 'dangling', type: 'expression', latex: 'y=x', folderId: 'nope' },
          },
        ]),
      (err: unknown) => err instanceof DomainError && err.code === 'INVALID_INPUT',
    );

    const withTable = applyOperations(base, [
      {
        op: 'add_expression',
        expression: { id: 'tbl', type: 'table', columns: [{ latex: 'x_1', values: ['1'] }] },
      },
    ]);
    assert.throws(
      () => applyOperations(withTable, [{ op: 'set_color', expressionId: 'tbl', color: '#000000' }]),
      (err: unknown) => err instanceof DomainError && err.code === 'INVALID_INPUT',
    );
  });
});

describe('guardrails and workload bounds', () => {
  it('enforces spec size, spec node count, and batch size limits before mutation', () => {
    const hugeExprs = Array.from({ length: 240 }, (_, i) => ({
      id: `e_${i}`,
      type: 'expression' as const,
      latex: 'x'.repeat(9_500),
    }));
    const oversizedSpec = makeBaseSpec({ expressions: hugeExprs });
    assert.ok(validateSpecSize(oversizedSpec)?.includes('size'));
    assert.equal(GraphSpec.safeParse(oversizedSpec).success, false);

    const manyCells = makeBaseSpec({
      expressions: Array.from({ length: 12 }, (_, t) => ({
        id: `t_${t}`,
        type: 'table' as const,
        columns: Array.from({ length: 9 }, (_, c) => ({
          latex: `c_${c}`,
          values: Array.from({ length: 1_000 }, () => '1'),
        })),
      })),
    });
    assert.ok(validateSpecSize(manyCells)?.includes('node'));
    assert.equal(GraphSpec.safeParse(manyCells).success, false);

    const oversizedOps: Operation[] = Array.from({ length: 10 }, (_, i) => ({
      op: 'upsert_expression',
      expression: {
        id: `t_${i}`,
        type: 'table',
        columns: Array.from({ length: 10 }, (_, c) => ({
          latex: `c_${c}`,
          values: Array.from({ length: 1_000 }, () => '1'.repeat(50)),
        })),
      },
    }));
    assert.ok(validateBatchSize(oversizedOps)?.includes('size'));
    assert.throws(
      () => applyOperations(makeBaseSpec(), oversizedOps),
      (err: unknown) => err instanceof DomainError && err.code === 'INVALID_INPUT',
    );

    const base = makeBaseSpec();
    const pushesOverSpecCap: Operation[] = Array.from({ length: 120 }, (_, i) => ({
      op: 'upsert_expression',
      expression: { id: `big_${i}`, type: 'expression', latex: 'a'.repeat(9_500) },
    }));
    const pushesOverMore: Operation[] = Array.from({ length: 120 }, (_, i) => ({
      op: 'upsert_expression',
      expression: { id: `big2_${i}`, type: 'expression', latex: 'b'.repeat(9_500) },
    }));
    const mid = applyOperations(base, pushesOverSpecCap);
    assert.throws(
      () => applyOperations(mid, pushesOverMore),
      (err: unknown) => err instanceof DomainError && err.code === 'INVALID_INPUT',
    );
  });

  it('validates opaque nativeState without mutating fields or leaking data', () => {
    const spec = makeBaseSpec();
    const opaque = { version: 11, expressions: { list: [{ id: '1', customUndocumented: 'keep' }] } };
    assert.equal(validateNativeState(opaque), null);
    assert.equal(
      ExportDocument.safeParse({ schemaVersion: '1.0', spec, nativeState: opaque }).success,
      true,
    );
    assert.equal(opaque.expressions.list[0].customUndocumented, 'keep');

    const withProto = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
    const protoErr = validateNativeState(withProto);
    assert.ok(protoErr && !protoErr.includes('polluted') && !protoErr.includes('__proto__'));
    assert.equal(
      ExportDocument.safeParse({ schemaVersion: '1.0', spec, nativeState: withProto }).success,
      false,
    );
    const nestedProto = {
      nested: JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>,
    };
    assert.equal(
      ExportDocument.safeParse({ schemaVersion: '1.0', spec, nativeState: nestedProto }).success,
      false,
    );

    assert.ok(validateNativeState(new Date())?.includes('plain object'));
    assert.ok(validateNativeState({ secret_x: Number.NaN })?.includes('non-finite'));
    assert.ok(validateNativeState({ secret_y: 1n })?.includes('non-JSON'));

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    assert.ok(validateNativeState(cyclic)?.includes('circular'));

    // Iterative depth check survives depth well past normal recursion comfort.
    let deep: Record<string, unknown> = { leaf: 'secret_leaf' };
    for (let i = 0; i < 200; i += 1) {
      deep = { child: deep };
    }
    const deepErr = validateNativeState(deep);
    assert.ok(deepErr?.includes('depth'));
    assert.ok(!deepErr?.includes('secret_leaf'));

    // DAG expansion bomb is caught by node/byte limits without hanging.
    let bomb: unknown[] = ['x'];
    for (let i = 0; i < 25; i += 1) {
      bomb = [bomb, bomb];
    }
    assert.ok(validateNativeState({ secret: bomb }) !== null);

    const bigNative = { blob: 'z'.repeat(LIMITS.maxNativeStateBytes + 1) };
    assert.ok(validateNativeState(bigNative)?.includes('size'));
    assert.equal(
      ExportDocument.safeParse({ schemaVersion: '1.0', spec, nativeState: bigNative }).success,
      false,
    );
  });

  it('validates shared key, snapshot, and latex primitives and canonicalJson', () => {
    assert.equal(IdempotencyKey.safeParse('retry-1').success, true);
    assert.equal(IdempotencyKey.safeParse('   ').success, false);
    assert.equal(IdempotencyKey.safeParse('k\n1').success, false);
    assert.equal(
      IdempotencyKey.safeParse('k'.repeat(LIMITS.maxIdempotencyKeyLength + 1)).success,
      false,
    );

    assert.equal(SnapshotId.safeParse('snap-1').success, true);
    assert.equal(SnapshotId.safeParse('snap\u0000id').success, false);
    assert.equal(SnapshotLabel.safeParse('checkpoint').success, true);
    assert.equal(SnapshotLabel.safeParse('bad\nlabel').success, false);
    assert.equal(EvaluateLatex.safeParse('1+1').success, true);
    assert.equal(EvaluateLatex.safeParse('   ').success, false);
    assert.equal(EvaluateLatex.safeParse('x'.repeat(LIMITS.maxEvaluateLatexLength + 1)).success, false);

    assert.equal(
      canonicalJson({ b: 2, a: 1, omitted: undefined, nested: { y: true, x: -0 } }),
      canonicalJson({ nested: { x: 0, y: true }, a: 1, b: 2 }),
    );
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    assert.throws(
      () => canonicalJson(cyclic),
      (err: unknown) => err instanceof DomainError && err.code === 'INVALID_INPUT',
    );
    assert.throws(
      () => canonicalJson({ fn: () => 1 }),
      (err: unknown) => err instanceof DomainError && err.code === 'INVALID_INPUT',
    );
  });

  it('bounds and sanitizes Zod diagnostic messages without leaking keys', () => {
    const parsed = ExportDocument.safeParse({
      schemaVersion: '1.0',
      spec: makeBaseSpec(),
      super_secret_key: 'top_secret_val',
      nativeState: { nested_secret: { deep_secret: 123 } },
    });
    assert.equal(parsed.success, false);
    const formatted = formatZodIssues(parsed.error);
    assert.ok(!formatted.includes('super_secret_key'));
    assert.ok(!formatted.includes('top_secret_val'));
    assert.ok(formatted.includes('Unrecognized field(s)'));
    assert.ok(formatted.length <= LIMITS.maxDiagnosticLength);

    const manyErrors = GraphSpec.safeParse({
      ...makeBaseSpec(),
      expressions: Array.from({ length: 30 }, (_, i) => ({
        id: `e_${i}`,
        type: 'expression',
        latex: 'y=x',
        [`secret_field_${i}`]: 'val',
      })),
    });
    assert.equal(manyErrors.success, false);
    const compact = formatZodIssues(manyErrors.error);
    assert.ok(compact.length <= LIMITS.maxDiagnosticLength);
    assert.ok(compact.includes('more'));
    assert.ok(!compact.includes('secret_field_'));
  });
});
