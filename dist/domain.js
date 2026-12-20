import * as z from 'zod/v4';
/**
 * Shared resource limits enforced across domain validation, tools, daemon, and browser.
 */
export const LIMITS = {
    maxIdLength: 128,
    maxTitleLength: 200,
    maxDescriptionLength: 2000,
    maxLatexLength: 10_000,
    maxTextLength: 10_000,
    maxLabelLength: 500,
    maxColorLength: 64,
    maxAxisLabelLength: 200,
    maxExpressions: 500,
    maxTableColumns: 32,
    maxTableRows: 1_000,
    maxTableCells: 10_000,
    maxOperationsPerBatch: 200,
    maxAbsBound: 1e9,
    maxMetadataTags: 32,
    maxTagLength: 64,
    maxMetaStringLength: 64,
    minTickerIntervalMs: 16,
    maxEvaluateLatexLength: 16_384,
    maxScreenshotPixels: 16_000_000,
    maxIdempotencyKeyLength: 200,
    maxSnapshotIdLength: 200,
    maxSpecBytes: 2 * 1024 * 1024,
    maxSpecNodes: 100_000,
    maxBatchBytes: 4 * 1024 * 1024,
    maxBatchNodes: 150_000,
    maxNativeStateBytes: 4 * 1024 * 1024,
    maxNativeStateDepth: 64,
    maxNativeStateNodes: 100_000,
    maxJsonDepth: 32,
    maxDiagnosticLength: 500,
    maxDiagnosticIssues: 5,
};
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const COLOR_RE = /^[#a-zA-Z0-9(),.%\s-]+$/;
const PLAIN_NUMBER_BODY = '(?:[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?)';
const SCALAR_RHS_BODY = '[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+|\\s*\\\\(?:cdot|times)\\s*10\\^\\{\\s*[+-]?\\d+\\s*\\})?';
const PLAIN_NUMBER_RE = new RegExp(`^${PLAIN_NUMBER_BODY}$`);
const SCIENTIFIC_RE = /^([+-]?\d+(?:\.\d+)?)[eE]([+-]?\d+)$/;
const GREEK_COMMAND = '\\\\(?:alpha|beta|gamma|delta|epsilon|varepsilon|zeta|eta|theta|vartheta|iota|kappa|lambda|mu|nu|xi|omicron|rho|varrho|sigma|varsigma|upsilon|phi|varphi|chi|psi|omega|Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Upsilon|Phi|Psi|Omega)';
const SUBSCRIPT = '_(?:\\{[a-zA-Z0-9]+\\}|[a-zA-Z0-9])';
// Exclude bare x, y, e, \pi, and \tau (lines or built-in constants in Desmos) while allowing subscripted names like x_0 or e_{0}.
const SCALAR_LHS = `(?:(?:${GREEK_COMMAND}|[a-zA-Z])${SUBSCRIPT}|${GREEK_COMMAND}|\\\\(?:pi|tau)(?=${SUBSCRIPT})${SUBSCRIPT}|[a-df-wzA-Z])`;
const SCALAR_ASSIGNMENT_RE = new RegExp(`^(\\s*${SCALAR_LHS}\\s*=\\s*)${SCALAR_RHS_BODY}(\\s*)$`);
function parsePlainFiniteNumber(value) {
    const trimmed = value.trim();
    if (!PLAIN_NUMBER_RE.test(trimmed)) {
        return null;
    }
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : null;
}
function hasValidDomainOrder(bounds) {
    const minVal = parsePlainFiniteNumber(bounds.min);
    const maxVal = parsePlainFiniteNumber(bounds.max);
    if (minVal !== null && maxVal !== null) {
        return minVal <= maxVal;
    }
    return true;
}
// ---------------------------------------------------------------------------
// Core primitives & error codes
// ---------------------------------------------------------------------------
export const SchemaVersion = z.literal('1.0');
export const CalculatorType = z.literal('2d');
export const ErrorCode = z.enum([
    'INVALID_INPUT',
    'UNAUTHORIZED',
    'GRAPH_NOT_FOUND',
    'SESSION_NOT_READY',
    'GRAPH_BUSY',
    'REVISION_CONFLICT',
    'IDEMPOTENCY_CONFLICT',
    'UNSUPPORTED_CAPABILITY',
    'EXPRESSION_ERROR',
    'EVALUATION_TIMEOUT',
    'BRIDGE_TIMEOUT',
    'EXECUTION_UNCERTAIN',
    'PERSISTENCE_ERROR',
]);
export class DomainError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = 'DomainError';
        this.code = code;
    }
}
export const ExpressionId = z
    .string()
    .min(1)
    .max(LIMITS.maxIdLength)
    .refine((value) => value.trim().length > 0, {
    message: 'ID must not be whitespace-only',
})
    .refine((value) => !CONTROL_CHAR_RE.test(value), {
    message: 'ID must not contain control characters',
});
export const IdempotencyKey = z
    .string()
    .min(1)
    .max(LIMITS.maxIdempotencyKeyLength)
    .refine((value) => value.trim().length > 0, {
    message: 'idempotencyKey must not be whitespace-only',
})
    .refine((value) => !CONTROL_CHAR_RE.test(value), {
    message: 'idempotencyKey must not contain control characters',
});
export const SnapshotId = z
    .string()
    .min(1)
    .max(LIMITS.maxSnapshotIdLength)
    .refine((value) => value.trim().length > 0, {
    message: 'snapshotId must not be whitespace-only',
})
    .refine((value) => !CONTROL_CHAR_RE.test(value), {
    message: 'snapshotId must not contain control characters',
});
export const SnapshotLabel = z
    .string()
    .trim()
    .min(1)
    .max(LIMITS.maxTitleLength)
    .refine((value) => !CONTROL_CHAR_RE.test(value), {
    message: 'label must not contain control characters',
});
export const EvaluateLatex = z
    .string()
    .min(1)
    .max(LIMITS.maxEvaluateLatexLength)
    .refine((value) => value.trim().length > 0, {
    message: 'latex must not be whitespace-only',
});
export const LatexString = z.string().max(LIMITS.maxLatexLength);
export const Color = z
    .string()
    .min(1)
    .max(LIMITS.maxColorLength)
    .refine((value) => COLOR_RE.test(value) && value.trim().length > 0, {
    message: 'Invalid CSS color string',
});
const StrokeSize = z.union([z.number().finite().nonnegative().max(100), LatexString]);
const Opacity = z.union([z.number().finite().min(0).max(1), LatexString]);
// ---------------------------------------------------------------------------
// Geometry, styling, sliders, domains & interactivity
// ---------------------------------------------------------------------------
export const Bounds = z
    .object({
    left: z.number().finite().min(-LIMITS.maxAbsBound).max(LIMITS.maxAbsBound),
    right: z.number().finite().min(-LIMITS.maxAbsBound).max(LIMITS.maxAbsBound),
    bottom: z.number().finite().min(-LIMITS.maxAbsBound).max(LIMITS.maxAbsBound),
    top: z.number().finite().min(-LIMITS.maxAbsBound).max(LIMITS.maxAbsBound),
})
    .strict()
    .refine((bounds) => bounds.left < bounds.right, {
    message: 'viewport left must be less than right',
    path: ['right'],
})
    .refine((bounds) => bounds.bottom < bounds.top, {
    message: 'viewport bottom must be less than top',
    path: ['top'],
});
export const LineStyle = z.enum(['SOLID', 'DASHED', 'DOTTED']);
export const PointStyle = z.enum(['POINT', 'OPEN', 'CROSS']);
export const DragMode = z.enum(['AUTO', 'NONE', 'XY', 'X', 'Y']);
export const LabelOrientation = z.enum([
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
export const AnimationMode = z.enum([
    'LOOP_FORWARD_REVERSE',
    'LOOP_FORWARD',
    'PLAY_ONCE',
    'PLAY_INDEFINITELY',
]);
export const AxisArrowMode = z.enum(['NONE', 'POSITIVE', 'BOTH']);
export const AngleMode = z.enum(['degrees', 'radians']);
export const SliderBounds = z
    .object({
    min: LatexString,
    max: LatexString,
    step: LatexString.optional(),
})
    .strict()
    .refine(hasValidDomainOrder, {
    message: 'sliderBounds min must be less than or equal to max',
    path: ['max'],
})
    .refine((bounds) => {
    if (bounds.step === undefined || bounds.step.trim() === '') {
        return true;
    }
    const stepVal = parsePlainFiniteNumber(bounds.step);
    return stepVal === null || stepVal >= 0;
}, {
    message: 'sliderBounds step must be non-negative',
    path: ['step'],
});
export const DomainBounds = z
    .object({
    min: LatexString,
    max: LatexString,
})
    .strict()
    .refine(hasValidDomainOrder, {
    message: 'domain min must be less than or equal to max',
    path: ['max'],
});
export const ClickableInfo = z
    .object({
    enabled: z.boolean(),
    latex: LatexString.optional(),
    description: z.string().max(LIMITS.maxLabelLength).optional(),
})
    .strict();
// ---------------------------------------------------------------------------
// Graph expressions (discriminated union)
// ---------------------------------------------------------------------------
const MathExpressionFields = {
    latex: LatexString,
    color: Color.optional(),
    hidden: z.boolean().optional(),
    secret: z.boolean().optional(),
    readonly: z.boolean().optional(),
    label: z.string().max(LIMITS.maxLabelLength).optional(),
    showLabel: z.boolean().optional(),
    labelSize: LatexString.optional(),
    labelOrientation: LabelOrientation.optional(),
    lineStyle: LineStyle.optional(),
    lineWidth: StrokeSize.optional(),
    lineOpacity: Opacity.optional(),
    pointStyle: PointStyle.optional(),
    pointSize: StrokeSize.optional(),
    pointOpacity: Opacity.optional(),
    points: z.boolean().optional(),
    lines: z.boolean().optional(),
    fill: z.boolean().optional(),
    fillOpacity: Opacity.optional(),
    dragMode: DragMode.optional(),
    sliderBounds: SliderBounds.optional(),
    playing: z.boolean().optional(),
    animationMode: AnimationMode.optional(),
    animationSpeed: z.number().finite().positive().max(100).optional(),
    parametricDomain: DomainBounds.optional(),
    polarDomain: DomainBounds.optional(),
    folderId: ExpressionId.optional(),
    dependencies: z.array(ExpressionId).max(LIMITS.maxExpressions).optional(),
    clickableInfo: ClickableInfo.optional(),
};
export const MathExpression = z
    .object({
    id: ExpressionId,
    type: z.literal('expression'),
    ...MathExpressionFields,
})
    .strict();
export const TableColumn = z
    .object({
    id: ExpressionId.optional(),
    latex: LatexString,
    values: z.array(LatexString).max(LIMITS.maxTableRows),
    color: Color.optional(),
    hidden: z.boolean().optional(),
    points: z.boolean().optional(),
    lines: z.boolean().optional(),
    pointStyle: PointStyle.optional(),
    lineStyle: LineStyle.optional(),
    pointSize: StrokeSize.optional(),
    pointOpacity: Opacity.optional(),
    lineWidth: StrokeSize.optional(),
    lineOpacity: Opacity.optional(),
    dragMode: DragMode.optional(),
})
    .strict();
export const TableExpression = z
    .object({
    id: ExpressionId,
    type: z.literal('table'),
    columns: z.array(TableColumn).min(1).max(LIMITS.maxTableColumns),
    folderId: ExpressionId.optional(),
    hidden: z.boolean().optional(),
    secret: z.boolean().optional(),
    readonly: z.boolean().optional(),
    dependencies: z.array(ExpressionId).max(LIMITS.maxExpressions).optional(),
})
    .strict()
    .superRefine((table, ctx) => {
    const seenColumnIds = new Set();
    let totalCells = 0;
    for (let i = 0; i < table.columns.length; i += 1) {
        const column = table.columns[i];
        totalCells += column.values.length;
        if (column.id !== undefined) {
            if (seenColumnIds.has(column.id)) {
                ctx.addIssue({
                    code: 'custom',
                    message: `Duplicate table column ID "${column.id}"`,
                    path: ['columns', i, 'id'],
                });
            }
            else {
                seenColumnIds.add(column.id);
            }
        }
    }
    if (totalCells > LIMITS.maxTableCells) {
        ctx.addIssue({
            code: 'custom',
            message: `Table exceeds maximum cell count of ${LIMITS.maxTableCells}`,
            path: ['columns'],
        });
    }
});
export const TextExpression = z
    .object({
    id: ExpressionId,
    type: z.literal('text'),
    text: z.string().max(LIMITS.maxTextLength),
    folderId: ExpressionId.optional(),
    hidden: z.boolean().optional(),
    secret: z.boolean().optional(),
    readonly: z.boolean().optional(),
})
    .strict();
export const FolderExpression = z
    .object({
    id: ExpressionId,
    type: z.literal('folder'),
    title: z.string().max(LIMITS.maxTitleLength),
    collapsed: z.boolean().optional(),
    hidden: z.boolean().optional(),
    secret: z.boolean().optional(),
})
    .strict();
export const GraphExpression = z.discriminatedUnion('type', [
    MathExpression,
    TableExpression,
    TextExpression,
    FolderExpression,
]);
// ---------------------------------------------------------------------------
// Settings, ticker, metadata, GraphSpec & export envelope
// ---------------------------------------------------------------------------
export const Settings = z
    .object({
    angleMode: AngleMode.optional(),
    showGrid: z.boolean().optional(),
    showXAxis: z.boolean().optional(),
    showYAxis: z.boolean().optional(),
    xAxisLabel: z.string().max(LIMITS.maxAxisLabelLength).optional(),
    yAxisLabel: z.string().max(LIMITS.maxAxisLabelLength).optional(),
    xAxisStep: z.number().finite().nonnegative().max(LIMITS.maxAbsBound).optional(),
    yAxisStep: z.number().finite().nonnegative().max(LIMITS.maxAbsBound).optional(),
    xAxisArrowMode: AxisArrowMode.optional(),
    yAxisArrowMode: AxisArrowMode.optional(),
    xAxisMinorSubdivisions: z.number().int().min(0).max(100).optional(),
    yAxisMinorSubdivisions: z.number().int().min(0).max(100).optional(),
    xAxisNumbers: z.boolean().optional(),
    yAxisNumbers: z.boolean().optional(),
    polarMode: z.boolean().optional(),
    polarNumbers: z.boolean().optional(),
    lockViewport: z.boolean().optional(),
    fontSize: z.number().finite().min(6).max(64).optional(),
    projectorMode: z.boolean().optional(),
    invertedColors: z.boolean().optional(),
    squareAxes: z.boolean().optional(),
})
    .strict();
/**
 * Ticker configuration. Allows blank or "0" minStepLatex so Desmos readback
 * remains valid; negative numeric literals are rejected, and applyOperations
 * clamps blank or plain numeric intervals below LIMITS.minTickerIntervalMs.
 */
export const Ticker = z
    .object({
    handlerLatex: LatexString,
    minStepLatex: LatexString,
    playing: z.boolean(),
    open: z.boolean(),
})
    .strict()
    .refine((ticker) => {
    const value = parsePlainFiniteNumber(ticker.minStepLatex);
    return value === null || value >= 0;
}, {
    message: 'ticker minStepLatex must not be negative',
    path: ['minStepLatex'],
});
export const GraphMetadata = z
    .object({
    tags: z.array(z.string().min(1).max(LIMITS.maxTagLength)).max(LIMITS.maxMetadataTags).optional(),
    simulationType: z.string().min(1).max(LIMITS.maxTagLength).optional(),
})
    .strict();
export const GraphSpec = z
    .object({
    schemaVersion: SchemaVersion,
    id: ExpressionId,
    title: z.string().min(1).max(LIMITS.maxTitleLength),
    description: z.string().max(LIMITS.maxDescriptionLength).optional(),
    calculatorType: CalculatorType,
    expressions: z.array(GraphExpression).max(LIMITS.maxExpressions),
    viewport: Bounds,
    settings: Settings,
    ticker: Ticker.optional(),
    metadata: GraphMetadata.optional(),
})
    .strict()
    .superRefine((spec, ctx) => {
    const idToType = new Map();
    for (let i = 0; i < spec.expressions.length; i += 1) {
        const expr = spec.expressions[i];
        if (idToType.has(expr.id)) {
            ctx.addIssue({
                code: 'custom',
                message: `Duplicate expression ID "${expr.id}"`,
                path: ['expressions', i, 'id'],
            });
        }
        else {
            idToType.set(expr.id, expr.type);
        }
    }
    for (let i = 0; i < spec.expressions.length; i += 1) {
        const expr = spec.expressions[i];
        if (expr.type === 'folder' || expr.folderId === undefined) {
            continue;
        }
        const targetType = idToType.get(expr.folderId);
        if (targetType === undefined) {
            ctx.addIssue({
                code: 'custom',
                message: `Expression "${expr.id}" references missing folder "${expr.folderId}"`,
                path: ['expressions', i, 'folderId'],
            });
        }
        else if (targetType !== 'folder') {
            ctx.addIssue({
                code: 'custom',
                message: `Expression "${expr.id}" folderId "${expr.folderId}" does not reference a folder`,
                path: ['expressions', i, 'folderId'],
            });
        }
    }
    const sizeError = validateSpecSize(spec);
    if (sizeError !== null) {
        ctx.addIssue({
            code: 'custom',
            message: sizeError,
        });
    }
});
export const ExportDocument = z
    .object({
    schemaVersion: SchemaVersion,
    spec: GraphSpec,
    nativeState: z.preprocess((val) => isPlainRecord(val) && Object.prototype.hasOwnProperty.call(val, '__proto__') ? false : val, z.record(z.string(), z.unknown()).meta({ additionalProperties: true }).nullable().optional()),
    title: z.string().min(1).max(LIMITS.maxTitleLength).optional(),
    description: z.string().max(LIMITS.maxDescriptionLength).optional(),
    createdAt: z.string().max(LIMITS.maxMetaStringLength).optional(),
    apiVersion: z.string().max(LIMITS.maxMetaStringLength).optional(),
})
    .strict()
    .superRefine((doc, ctx) => {
    const nativeError = validateNativeState(doc.nativeState);
    if (nativeError !== null) {
        ctx.addIssue({
            code: 'custom',
            message: nativeError,
            path: ['nativeState'],
        });
    }
});
export const ExpressionAnalysisEntry = z
    .object({
    isError: z.boolean(),
    errorMessage: z.string().optional(),
    isGraphable: z.boolean().optional(),
})
    .strict();
export const ExpressionAnalysis = z.record(z.string(), ExpressionAnalysisEntry);
// ---------------------------------------------------------------------------
// Semantic operations
// ---------------------------------------------------------------------------
export const ExpressionPatch = z
    .object({
    ...MathExpressionFields,
    latex: LatexString.optional(),
    columns: z.array(TableColumn).min(1).max(LIMITS.maxTableColumns).optional(),
    text: z.string().max(LIMITS.maxTextLength).optional(),
    title: z.string().max(LIMITS.maxTitleLength).optional(),
    collapsed: z.boolean().optional(),
})
    .strict();
export const UpsertExpressionOperation = z
    .object({
    op: z.literal('upsert_expression'),
    expression: GraphExpression,
})
    .strict();
export const SetExpressionOperation = z
    .object({
    op: z.literal('set_expression'),
    id: ExpressionId,
    ...MathExpressionFields,
})
    .strict();
export const RemoveExpressionOperation = z
    .object({
    op: z.literal('remove_expression'),
    expressionId: ExpressionId,
})
    .strict();
export const SetSliderOperation = z
    .object({
    op: z.literal('set_slider'),
    expressionId: ExpressionId,
    value: z.number().finite(),
})
    .strict();
export const SetColorOperation = z
    .object({
    op: z.literal('set_color'),
    expressionId: ExpressionId,
    color: Color,
})
    .strict();
export const SetViewportOperation = z
    .object({
    op: z.literal('set_viewport'),
    bounds: Bounds,
})
    .strict();
export const UpdateSettingsOperation = z
    .object({
    op: z.literal('update_settings'),
    settings: Settings,
})
    .strict();
export const ConfigureTickerOperation = z
    .object({
    op: z.literal('configure_ticker'),
    ticker: Ticker,
})
    .strict();
export const AddExpressionOperation = z
    .object({
    op: z.literal('add_expression'),
    expression: GraphExpression,
})
    .strict();
export const UpdateExpressionOperation = z
    .object({
    op: z.literal('update_expression'),
    expressionId: ExpressionId,
    patch: ExpressionPatch,
})
    .strict();
export const Operation = z.discriminatedUnion('op', [
    UpsertExpressionOperation,
    SetExpressionOperation,
    RemoveExpressionOperation,
    SetSliderOperation,
    SetColorOperation,
    SetViewportOperation,
    UpdateSettingsOperation,
    ConfigureTickerOperation,
    AddExpressionOperation,
    UpdateExpressionOperation,
]);
export const OperationList = z.array(Operation).max(LIMITS.maxOperationsPerBatch);
// ---------------------------------------------------------------------------
// Defaults & pure helpers
// ---------------------------------------------------------------------------
export const DEFAULT_VIEWPORT = Object.freeze({
    left: -10,
    right: 10,
    bottom: -10,
    top: 10,
});
export const DEFAULT_SETTINGS = Object.freeze({
    angleMode: 'radians',
    showGrid: true,
});
/**
 * Enforces the minimum ticker interval floor (>= LIMITS.minTickerIntervalMs)
 * for blank or plain numeric literals while leaving symbolic LaTeX intact.
 */
export function normalizeTickerMinStep(minStepLatex) {
    const trimmed = minStepLatex.trim();
    if (trimmed === '') {
        return String(LIMITS.minTickerIntervalMs);
    }
    const value = parsePlainFiniteNumber(trimmed);
    if (value === null) {
        return minStepLatex;
    }
    if (value < 0) {
        throw new DomainError('INVALID_INPUT', 'ticker minStepLatex must not be negative');
    }
    if (value < LIMITS.minTickerIntervalMs) {
        return String(LIMITS.minTickerIntervalMs);
    }
    return minStepLatex;
}
/**
 * Returns true if the LaTeX string is a recognized editable scalar slider assignment.
 */
export function isScalarSliderLatex(latex) {
    return SCALAR_ASSIGNMENT_RE.test(latex);
}
function formatScalarLatex(value) {
    if (!Number.isFinite(value)) {
        throw new DomainError('INVALID_INPUT', 'Slider value must be a finite number');
    }
    const normalized = Object.is(value, -0) ? 0 : value;
    const raw = String(normalized);
    const match = SCIENTIFIC_RE.exec(raw);
    if (!match) {
        return raw;
    }
    return `${match[1]}\\cdot 10^{${Number(match[2])}}`;
}
function replaceSliderValue(latex, value) {
    const match = SCALAR_ASSIGNMENT_RE.exec(latex);
    if (!match) {
        return null;
    }
    return `${match[1]}${formatScalarLatex(value)}${match[2]}`;
}
function definedEntries(obj) {
    const out = {};
    for (const key of Object.keys(obj)) {
        const value = obj[key];
        if (value !== undefined) {
            out[key] = value;
        }
    }
    return out;
}
export function isPlainRecord(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}
function jsonStringBytes(value, maxBytes) {
    let bytes = 2;
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code === 0x22 || code === 0x5c) {
            bytes += 2;
        }
        else if (code < 0x20) {
            bytes += 6;
        }
        else if (code < 0x80) {
            bytes += 1;
        }
        else if (code < 0x800) {
            bytes += 2;
        }
        else if (code >= 0xd800 && code <= 0xdbff) {
            const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
            if (next >= 0xdc00 && next <= 0xdfff) {
                bytes += 4;
                i += 1;
            }
            else {
                bytes += 6;
            }
        }
        else if (code >= 0xdc00 && code <= 0xdfff) {
            bytes += 6;
        }
        else {
            bytes += 3;
        }
        if (bytes > maxBytes) {
            return maxBytes + 1;
        }
    }
    return bytes;
}
function inspectJsonValue(value, budget) {
    const stack = [{ kind: 'enter', value, depth: 0 }];
    const ancestors = new Set();
    let nodes = 0;
    let bytes = 0;
    while (stack.length > 0) {
        const frame = stack.pop();
        if (frame.kind === 'exit') {
            ancestors.delete(frame.obj);
            continue;
        }
        nodes += 1;
        if (nodes > budget.maxNodes) {
            return 'nodes';
        }
        const current = frame.value;
        if (current === null || current === undefined) {
            bytes += 4;
        }
        else if (typeof current === 'boolean') {
            bytes += current ? 4 : 5;
        }
        else if (typeof current === 'number') {
            if (!Number.isFinite(current)) {
                return 'non_finite';
            }
            bytes += String(current).length;
        }
        else if (typeof current === 'string') {
            const remaining = budget.maxBytes - bytes;
            if (remaining < 2) {
                return 'bytes';
            }
            bytes += jsonStringBytes(current, remaining);
        }
        else if (typeof current !== 'object') {
            return 'type';
        }
        else {
            if (frame.depth > budget.maxDepth) {
                return 'depth';
            }
            if (ancestors.has(current)) {
                return 'cycle';
            }
            if (Array.isArray(current)) {
                if (current.length > budget.maxNodes || nodes + current.length > budget.maxNodes) {
                    return 'nodes';
                }
                bytes += 2 + Math.max(0, current.length - 1);
                if (bytes > budget.maxBytes) {
                    return 'bytes';
                }
                ancestors.add(current);
                stack.push({ kind: 'exit', obj: current });
                for (let i = current.length - 1; i >= 0; i -= 1) {
                    stack.push({ kind: 'enter', value: current[i], depth: frame.depth + 1 });
                }
                continue;
            }
            if (!isPlainRecord(current)) {
                return 'type';
            }
            if (budget.rejectProtoKey && Object.prototype.hasOwnProperty.call(current, '__proto__')) {
                return 'proto_key';
            }
            const keys = Object.keys(current);
            if (keys.length > budget.maxNodes || nodes + keys.length > budget.maxNodes) {
                return 'nodes';
            }
            bytes += 2;
            if (bytes > budget.maxBytes) {
                return 'bytes';
            }
            ancestors.add(current);
            stack.push({ kind: 'exit', obj: current });
            let emitted = 0;
            for (let i = keys.length - 1; i >= 0; i -= 1) {
                const key = keys[i];
                const prop = current[key];
                if (prop === undefined) {
                    nodes += 1;
                    if (nodes > budget.maxNodes) {
                        return 'nodes';
                    }
                    continue;
                }
                if (emitted > 0) {
                    bytes += 1;
                }
                emitted += 1;
                const remaining = budget.maxBytes - bytes;
                if (remaining < 3) {
                    return 'bytes';
                }
                bytes += jsonStringBytes(key, remaining - 1) + 1;
                if (bytes > budget.maxBytes) {
                    return 'bytes';
                }
                stack.push({ kind: 'enter', value: prop, depth: frame.depth + 1 });
            }
            continue;
        }
        if (bytes > budget.maxBytes) {
            return 'bytes';
        }
    }
    return null;
}
function formatJsonFailure(label, reason) {
    switch (reason) {
        case 'bytes':
            return `${label} exceeds maximum serialized size`;
        case 'depth':
            return `${label} exceeds maximum nesting depth`;
        case 'nodes':
            return `${label} exceeds maximum node count`;
        case 'cycle':
            return `${label} contains circular references`;
        case 'non_finite':
            return `${label} contains non-finite numbers`;
        case 'proto_key':
            return `${label} contains disallowed key`;
        case 'type':
            return `${label} contains non-JSON values`;
    }
}
export function validateSpecSize(value, label = 'GraphSpec') {
    const reason = inspectJsonValue(value, {
        maxBytes: LIMITS.maxSpecBytes,
        maxDepth: LIMITS.maxJsonDepth,
        maxNodes: LIMITS.maxSpecNodes,
        rejectProtoKey: true,
    });
    return reason === null ? null : formatJsonFailure(label, reason);
}
export function validateBatchSize(value, label = 'operations') {
    const reason = inspectJsonValue(value, {
        maxBytes: LIMITS.maxBatchBytes,
        maxDepth: LIMITS.maxJsonDepth,
        maxNodes: LIMITS.maxBatchNodes,
        rejectProtoKey: true,
    });
    return reason === null ? null : formatJsonFailure(label, reason);
}
/**
 * Validates an opaque Desmos nativeState snapshot without mutating or inspecting
 * undocumented fields. Rejects non-JSON values, cycles, own __proto__ keys, and
 * payloads exceeding size, depth, or node budgets.
 */
export function validateNativeState(value) {
    if (value === null || value === undefined) {
        return null;
    }
    if (!isPlainRecord(value)) {
        return 'nativeState must be a plain object or null';
    }
    const reason = inspectJsonValue(value, {
        maxBytes: LIMITS.maxNativeStateBytes,
        maxDepth: LIMITS.maxNativeStateDepth,
        maxNodes: LIMITS.maxNativeStateNodes,
        rejectProtoKey: true,
    });
    return reason === null ? null : formatJsonFailure('nativeState', reason);
}
/**
 * Deterministic JSON serialization with sorted object keys for idempotency hashing.
 */
export function canonicalJson(value) {
    const ancestors = new Set();
    const encode = (current) => {
        if (current === undefined) {
            return undefined;
        }
        if (current === null) {
            return 'null';
        }
        if (typeof current === 'boolean') {
            return current ? 'true' : 'false';
        }
        if (typeof current === 'number') {
            if (!Number.isFinite(current)) {
                return 'null';
            }
            return String(Object.is(current, -0) ? 0 : current);
        }
        if (typeof current === 'string') {
            return JSON.stringify(current);
        }
        if (typeof current !== 'object') {
            throw new DomainError('INVALID_INPUT', 'Request payload contains non-JSON values');
        }
        if (ancestors.has(current)) {
            throw new DomainError('INVALID_INPUT', 'Request payload contains circular references');
        }
        ancestors.add(current);
        try {
            if (Array.isArray(current)) {
                return '[' + current.map((item) => encode(item) ?? 'null').join(',') + ']';
            }
            if (!isPlainRecord(current)) {
                throw new DomainError('INVALID_INPUT', 'Request payload contains non-JSON values');
            }
            const entries = [];
            for (const key of Object.keys(current).sort()) {
                const encoded = encode(current[key]);
                if (encoded !== undefined) {
                    entries.push(`${JSON.stringify(key)}:${encoded}`);
                }
            }
            return '{' + entries.join(',') + '}';
        }
        finally {
            ancestors.delete(current);
        }
    };
    return encode(value) ?? 'null';
}
function stripControlChars(value) {
    return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
}
export function formatZodIssues(error) {
    const slice = error.issues.slice(0, LIMITS.maxDiagnosticIssues);
    const parts = slice.map((issue) => {
        let pathLabel = '';
        if (issue.path.length > 0) {
            if (issue.path[0] === 'nativeState') {
                pathLabel = 'nativeState: ';
            }
            else if (issue.path[0] === 'document' && issue.path[1] === 'nativeState') {
                pathLabel = 'document.nativeState: ';
            }
            else {
                const safePath = issue.path
                    .slice(0, 8)
                    .map((seg) => stripControlChars(String(seg)).slice(0, 40))
                    .join('.');
                pathLabel = safePath.length > 0 ? `${safePath}: ` : '';
            }
        }
        const rawMsg = issue.code === 'unrecognized_keys' ? 'Unrecognized field(s)' : issue.message;
        const msg = stripControlChars(rawMsg).slice(0, 160);
        return `${pathLabel}${msg}`;
    });
    const suffix = error.issues.length > LIMITS.maxDiagnosticIssues
        ? `; (+${error.issues.length - LIMITS.maxDiagnosticIssues} more)`
        : '';
    return (parts.join('; ') + suffix).slice(0, LIMITS.maxDiagnosticLength);
}
function parseOrThrow(schema, value, label) {
    const result = schema.safeParse(value);
    if (!result.success) {
        throw new DomainError('INVALID_INPUT', `Invalid ${label}: ${formatZodIssues(result.error)}`);
    }
    return result.data;
}
/**
 * Pure semantic reducer: validates spec and operations, applies each operation
 * sequentially without mutating inputs, enforces cross-expression invariants,
 * and returns the validated next GraphSpec.
 */
export function applyOperations(spec, operations) {
    const specError = validateSpecSize(spec);
    if (specError !== null) {
        throw new DomainError('INVALID_INPUT', specError);
    }
    const batchError = validateBatchSize(operations);
    if (batchError !== null) {
        throw new DomainError('INVALID_INPUT', batchError);
    }
    const working = structuredClone(parseOrThrow(GraphSpec, spec, 'GraphSpec'));
    const validatedOps = structuredClone(parseOrThrow(OperationList, operations, 'operations'));
    for (let i = 0; i < validatedOps.length; i += 1) {
        const op = validatedOps[i];
        switch (op.op) {
            case 'add_expression': {
                if (working.expressions.some((expr) => expr.id === op.expression.id)) {
                    throw new DomainError('INVALID_INPUT', `Operation ${i} (add_expression): expression "${op.expression.id}" already exists`);
                }
                working.expressions.push(op.expression);
                break;
            }
            case 'upsert_expression': {
                const idx = working.expressions.findIndex((expr) => expr.id === op.expression.id);
                if (idx >= 0) {
                    working.expressions[idx] = op.expression;
                }
                else {
                    working.expressions.push(op.expression);
                }
                break;
            }
            case 'set_expression': {
                const { op: _op, ...fields } = op;
                const defined = definedEntries(fields);
                const idx = working.expressions.findIndex((expr) => expr.id === op.id);
                if (idx >= 0) {
                    const existing = working.expressions[idx];
                    if (existing.type !== 'expression') {
                        throw new DomainError('INVALID_INPUT', `Operation ${i} (set_expression): expression "${op.id}" has type "${existing.type}", expected "expression"`);
                    }
                    working.expressions[idx] = parseOrThrow(MathExpression, { ...existing, ...defined }, `operation ${i} (set_expression)`);
                }
                else {
                    working.expressions.push(parseOrThrow(MathExpression, { type: 'expression', ...defined }, `operation ${i} (set_expression)`));
                }
                break;
            }
            case 'update_expression': {
                const idx = working.expressions.findIndex((expr) => expr.id === op.expressionId);
                if (idx < 0) {
                    throw new DomainError('INVALID_INPUT', `Operation ${i} (update_expression): expression "${op.expressionId}" not found`);
                }
                const existing = working.expressions[idx];
                const candidate = { ...existing, ...definedEntries(op.patch) };
                working.expressions[idx] = parseOrThrow(GraphExpression, candidate, `operation ${i} (update_expression)`);
                break;
            }
            case 'remove_expression': {
                const idx = working.expressions.findIndex((expr) => expr.id === op.expressionId);
                if (idx < 0) {
                    throw new DomainError('INVALID_INPUT', `Operation ${i} (remove_expression): expression "${op.expressionId}" not found`);
                }
                const [removed] = working.expressions.splice(idx, 1);
                for (const expr of working.expressions) {
                    if (removed.type === 'folder' && expr.type !== 'folder' && expr.folderId === removed.id) {
                        delete expr.folderId;
                    }
                    if ((expr.type === 'expression' || expr.type === 'table') && expr.dependencies !== undefined) {
                        const nextDeps = expr.dependencies.filter((depId) => depId !== removed.id);
                        if (nextDeps.length !== expr.dependencies.length) {
                            expr.dependencies = nextDeps;
                        }
                    }
                }
                break;
            }
            case 'set_slider': {
                const idx = working.expressions.findIndex((expr) => expr.id === op.expressionId);
                if (idx < 0) {
                    throw new DomainError('INVALID_INPUT', `Operation ${i} (set_slider): expression "${op.expressionId}" not found`);
                }
                const existing = working.expressions[idx];
                if (existing.type !== 'expression') {
                    throw new DomainError('INVALID_INPUT', `Operation ${i} (set_slider): expression "${op.expressionId}" has type "${existing.type}", expected "expression"`);
                }
                const updatedLatex = replaceSliderValue(existing.latex, op.value);
                if (updatedLatex === null) {
                    throw new DomainError('INVALID_INPUT', `Operation ${i} (set_slider): expression "${op.expressionId}" is not a recognized scalar slider definition`);
                }
                working.expressions[idx] = { ...existing, latex: updatedLatex };
                break;
            }
            case 'set_color': {
                const idx = working.expressions.findIndex((expr) => expr.id === op.expressionId);
                if (idx < 0) {
                    throw new DomainError('INVALID_INPUT', `Operation ${i} (set_color): expression "${op.expressionId}" not found`);
                }
                const existing = working.expressions[idx];
                if (existing.type !== 'expression') {
                    throw new DomainError('INVALID_INPUT', `Operation ${i} (set_color): expression "${op.expressionId}" has type "${existing.type}", expected "expression"`);
                }
                working.expressions[idx] = { ...existing, color: op.color };
                break;
            }
            case 'set_viewport': {
                working.viewport = op.bounds;
                break;
            }
            case 'update_settings': {
                working.settings = { ...working.settings, ...definedEntries(op.settings) };
                break;
            }
            case 'configure_ticker': {
                working.ticker = {
                    ...op.ticker,
                    minStepLatex: normalizeTickerMinStep(op.ticker.minStepLatex),
                };
                break;
            }
        }
    }
    return parseOrThrow(GraphSpec, working, 'resulting GraphSpec');
}
//# sourceMappingURL=domain.js.map