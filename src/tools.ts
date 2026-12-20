import * as z from 'zod/v4';
import type { ToolAnnotations } from '@modelcontextprotocol/server';

import {
  Bounds,
  Color,
  DomainError,
  EvaluateLatex,
  ExportDocument,
  ExpressionId,
  ExpressionPatch,
  GraphExpression,
  GraphSpec,
  IdempotencyKey,
  LIMITS,
  Operation,
  Settings,
  SnapshotId,
  SnapshotLabel,
  Ticker,
  formatZodIssues,
  isPlainRecord,
  validateBatchSize,
  validateNativeState,
  validateSpecSize,
} from './domain.js';

export type Dispatch = (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;

export type ValidationMode = 'strict' | 'draft';

const ValidationModeSchema = z
  .enum(['strict', 'draft'])
  .describe(
    'strict (default in daemon): roll back mutations that introduce new expression errors. ' +
      'draft: commit work-in-progress expressions and return diagnostics.',
  );

const NonNegativeInt = z.int().nonnegative();

const SnapshotLabelField = SnapshotLabel.describe(
  'Human-readable label for the local snapshot (e.g. "before-damping").',
);

const SnapshotIdField = SnapshotId.describe(
  'Identifier returned by save_graph / save_snapshot or list_snapshots.',
);

const EvaluateLatexField = EvaluateLatex.describe(
  'Desmos LaTeX expression to evaluate via an isolated HelperExpression ' +
    '(arithmetic, derivatives, definite integrals, sums, stats, lists). ' +
    'Does not modify the visible expression list.',
);

const NonEmptyExpressionPatch = ExpressionPatch.refine((patch) => Object.keys(patch).length > 0, {
  message: 'patch must include at least one field to update',
}).describe(
  'Partial fields to merge into the existing expression (e.g. { latex, color, hidden, ' +
    'sliderBounds, playing, animationMode, animationSpeed, lineStyle, lineWidth, label, ' +
    'showLabel, columns, text, title, collapsed }).',
);

const GraphIdField = ExpressionId.describe(
  'Stable graph identifier (aliases accepted: graph_id, sessionId, session_id).',
);

const ExpectedRevisionField = NonNegativeInt.describe(
  'Optimistic concurrency guard: must match the latest committed revision returned by ' +
    'create_graph, get_graph, or the previous mutation (alias: expected_revision).',
);

const MutationFields = {
  graphId: GraphIdField,
  expectedRevision: ExpectedRevisionField,
  idempotencyKey: IdempotencyKey.optional().describe(
    'Optional retry-safe mutation key scoped to actor and graph (alias: idempotency_key). ' +
      'Replaying the same key with the same payload returns the prior result.',
  ),
  validationMode: ValidationModeSchema.optional(),
};

// The shared receipt is extensible. Each command attaches its own payload.
export const ToolResultEnvelope = z
  .looseObject({
    status: z
      .enum(['ok', 'error', 'applied', 'rolled_back'])
      .describe('Outcome status: "applied", "ok", "rolled_back", or "error".'),
    code: z
      .string()
      .optional()
      .describe(
        'Stable domain error code when status is "error" or "rolled_back" ' +
          '(e.g. INVALID_INPUT, GRAPH_NOT_FOUND, SESSION_NOT_READY, REVISION_CONFLICT, ' +
          'IDEMPOTENCY_CONFLICT, EXPRESSION_ERROR, EXECUTION_UNCERTAIN, UNSUPPORTED_CAPABILITY).',
      ),
    message: z.string().optional().describe('Human-readable summary or error detail.'),
    graphId: z.string().optional().describe('Target graph identifier.'),
    revision: NonNegativeInt.optional().describe('Latest committed graph revision.'),
    live: z.boolean().optional(),
    adapterId: z.union([z.string().min(1), z.null()]).optional(),
    url: z.string().optional(),
  })
  .meta({ additionalProperties: true });

export const ScreenshotResultEnvelope = ToolResultEnvelope.extend({
  mimeType: z.string().optional().describe('Image MIME type (default "image/png").'),
  width: z.int().positive().optional(),
  height: z.int().positive().optional(),
  targetPixelRatio: z.number().positive().optional(),
  mathBounds: Bounds.optional(),
  byteLength: NonNegativeInt.optional(),
}).meta({ additionalProperties: true });

export const DeleteGraphResultEnvelope = ToolResultEnvelope.extend({
  deleted: z.boolean().optional().describe('True when the graph was permanently deleted.'),
  cleanupPending: z
    .boolean()
    .optional()
    .describe(
      'True when deferred cleanup of local snapshot files or session resources is still pending.',
    ),
}).meta({ additionalProperties: true });

// ---------------------------------------------------------------------------
// Alias normalization
// ---------------------------------------------------------------------------

type AliasMap = Readonly<Record<string, readonly string[]>>;

const GRAPH_ID_ALIASES: AliasMap = {
  graphId: ['graph_id', 'sessionId', 'session_id'],
};

const DELETE_GRAPH_ALIASES: AliasMap = {
  ...GRAPH_ID_ALIASES,
  expectedRevision: ['expected_revision'],
};

const MUTATION_ALIASES: AliasMap = {
  ...GRAPH_ID_ALIASES,
  expectedRevision: ['expected_revision'],
  idempotencyKey: ['idempotency_key'],
  validationMode: ['validation_mode'],
};

const EXPRESSION_ID_ALIASES: AliasMap = {
  ...MUTATION_ALIASES,
  expressionId: ['expression_id', 'id'],
};

const EXPORT_DOCUMENT_ALIASES: AliasMap = {
  schemaVersion: ['schema_version'],
  nativeState: ['native_state'],
  createdAt: ['created_at'],
  apiVersion: ['api_version'],
};

const TICKER_FIELD_ALIASES: AliasMap = {
  handlerLatex: ['handler_latex'],
  minStepLatex: ['min_step_latex'],
  playing: [],
  open: [],
};

function assertValid(error: string | null): void {
  if (error !== null) {
    throw new DomainError('INVALID_INPUT', error);
  }
}

function jsonValuesEqual(
  a: unknown,
  b: unknown,
  depth = 0,
  seen = new WeakMap<object, Set<object>>(),
): boolean {
  if (a === b) {
    return true;
  }
  if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) {
    return true;
  }
  if (
    depth > LIMITS.maxNativeStateDepth ||
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    a === null ||
    b === null
  ) {
    return false;
  }
  let paired = seen.get(a);
  if (paired?.has(b)) {
    return true;
  }
  if (!paired) {
    paired = new Set<object>();
    seen.set(a, paired);
  }
  paired.add(b);

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!jsonValuesEqual(a[i], b[i], depth + 1, seen)) {
        return false;
      }
    }
    return true;
  }

  if (!isPlainRecord(a) || !isPlainRecord(b)) {
    return false;
  }
  const keysA = Object.keys(a).filter((k) => a[k] !== undefined);
  const keysB = Object.keys(b).filter((k) => b[k] !== undefined);
  if (keysA.length !== keysB.length) {
    return false;
  }
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || b[key] === undefined) {
      return false;
    }
    if (!jsonValuesEqual(a[key], b[key], depth + 1, seen)) {
      return false;
    }
  }
  return true;
}

function applyAliases(
  input: Record<string, unknown>,
  aliases: AliasMap,
  context: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...input };

  for (const [canonical, altKeys] of Object.entries(aliases)) {
    const presentKeys: string[] = [];
    if (canonical in out && out[canonical] !== undefined) {
      presentKeys.push(canonical);
    }
    for (const alt of altKeys) {
      if (alt in out) {
        if (out[alt] !== undefined) {
          presentKeys.push(alt);
        } else {
          delete out[alt];
        }
      }
    }

    if (presentKeys.length > 1) {
      const firstVal = out[presentKeys[0]];
      for (let i = 1; i < presentKeys.length; i += 1) {
        if (!jsonValuesEqual(firstVal, out[presentKeys[i]])) {
          throw new DomainError(
            'INVALID_INPUT',
            `${context}: conflicting values supplied for "${canonical}" (${presentKeys.join(', ')})`,
          );
        }
      }
    }

    if (presentKeys.length >= 1) {
      const chosenValue = out[presentKeys[0]];
      for (const alt of altKeys) {
        delete out[alt];
      }
      out[canonical] = chosenValue;
    }
  }

  return out;
}

function normalizeCreateGraphArgs(raw: unknown): unknown {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (!isPlainRecord(raw)) {
    return raw;
  }
  const out = applyAliases(
    raw,
    {
      spec: ['graph_spec', 'initial_spec', 'initialSpec'],
      viewport: ['bounds', 'mathBounds', 'math_bounds'],
    },
    'create_graph',
  );
  if (isPlainRecord(out.spec)) {
    assertValid(validateSpecSize(out.spec));
  }
  if (Array.isArray(out.expressions)) {
    assertValid(validateSpecSize(out.expressions, 'GraphSpec'));
  }
  return out;
}

function normalizeEmptyArgs(raw: unknown): unknown {
  if (raw === undefined || raw === null) {
    return {};
  }
  return raw;
}

function normalizeGraphOnlyArgs(raw: unknown): unknown {
  if (!isPlainRecord(raw)) {
    return raw;
  }
  return applyAliases(raw, GRAPH_ID_ALIASES, 'graph arguments');
}

function normalizeDeleteGraphArgs(raw: unknown): unknown {
  if (!isPlainRecord(raw)) {
    return raw;
  }
  return applyAliases(raw, DELETE_GRAPH_ALIASES, 'delete_graph');
}

function normalizeScreenshotArgs(raw: unknown): unknown {
  if (!isPlainRecord(raw)) {
    return raw;
  }
  return applyAliases(
    raw,
    {
      ...GRAPH_ID_ALIASES,
      targetPixelRatio: ['target_pixel_ratio'],
      mathBounds: ['math_bounds', 'bounds'],
    },
    'get_screenshot',
  );
}

function normalizeImportGraphArgs(raw: unknown): unknown {
  if (!isPlainRecord(raw)) {
    return raw;
  }
  const copy: Record<string, unknown> = { ...raw };
  if (isPlainRecord(copy.document)) {
    const doc = applyAliases(copy.document, EXPORT_DOCUMENT_ALIASES, 'import_graph.document');
    if (isPlainRecord(doc.spec)) {
      assertValid(validateSpecSize(doc.spec));
    }
    if (doc.nativeState !== undefined && doc.nativeState !== null) {
      assertValid(validateNativeState(doc.nativeState));
    }
    copy.document = doc;
  }
  return copy;
}

function normalizeMutationArgs(raw: unknown): unknown {
  if (!isPlainRecord(raw)) {
    return raw;
  }
  return applyAliases(raw, MUTATION_ALIASES, 'mutation arguments');
}

function normalizeBatchMutateArgs(raw: unknown): unknown {
  if (!isPlainRecord(raw)) {
    return raw;
  }
  const out = applyAliases(raw, MUTATION_ALIASES, 'batch_mutate');
  if (Array.isArray(out.operations)) {
    assertValid(validateBatchSize(out.operations));
  }
  return out;
}

function normalizeUpsertExpressionsArgs(raw: unknown): unknown {
  if (!isPlainRecord(raw)) {
    return raw;
  }
  const out = applyAliases(raw, MUTATION_ALIASES, 'upsert_expressions');
  if (Array.isArray(out.expressions)) {
    assertValid(validateBatchSize(out.expressions, 'expressions'));
  }
  return out;
}

function normalizeAddExpressionArgs(raw: unknown): unknown {
  if (!isPlainRecord(raw)) {
    return raw;
  }
  const out = applyAliases(raw, MUTATION_ALIASES, 'add_expression');
  if (isPlainRecord(out.expression)) {
    assertValid(validateSpecSize(out.expression, 'expression'));
  }
  return out;
}

function normalizeUpdateExpressionArgs(raw: unknown): unknown {
  if (!isPlainRecord(raw)) {
    return raw;
  }
  const out = applyAliases(raw, EXPRESSION_ID_ALIASES, 'update_expression');
  if (isPlainRecord(out.patch)) {
    assertValid(validateSpecSize(out.patch, 'patch'));
  }
  return out;
}

function normalizeSnapshotMutationArgs(raw: unknown): unknown {
  if (!isPlainRecord(raw)) {
    return raw;
  }
  return applyAliases(
    raw,
    {
      ...MUTATION_ALIASES,
      snapshotId: ['snapshot_id'],
    },
    'load_graph',
  );
}

function normalizeDeleteExpressionsArgs(raw: unknown): unknown {
  if (!isPlainRecord(raw)) {
    return raw;
  }
  return applyAliases(
    raw,
    {
      ...MUTATION_ALIASES,
      expressionIds: ['expression_ids', 'ids'],
    },
    'delete_expressions',
  );
}

function normalizeExpressionMutationArgs(raw: unknown): unknown {
  if (!isPlainRecord(raw)) {
    return raw;
  }
  return applyAliases(raw, EXPRESSION_ID_ALIASES, 'expression mutation');
}

function normalizeSetViewportArgs(raw: unknown): unknown {
  if (!isPlainRecord(raw)) {
    return raw;
  }
  return applyAliases(
    raw,
    {
      ...MUTATION_ALIASES,
      bounds: ['viewport', 'mathBounds', 'math_bounds'],
    },
    'set_viewport',
  );
}

function normalizeConfigureTickerArgs(raw: unknown): unknown {
  if (!isPlainRecord(raw)) {
    return raw;
  }
  const base = applyAliases(raw, MUTATION_ALIASES, 'configure_ticker');
  const flatKeys = [
    'handlerLatex',
    'handler_latex',
    'minStepLatex',
    'min_step_latex',
    'playing',
    'open',
  ];
  const presentFlat = flatKeys.filter((k) => k in base && base[k] !== undefined);

  if (presentFlat.length === 0) {
    return base;
  }

  if (base.ticker !== undefined) {
    throw new DomainError(
      'INVALID_INPUT',
      `configure_ticker: pass either "ticker" object or flat ticker fields (${presentFlat.join(', ')}), not both`,
    );
  }

  const rawTicker: Record<string, unknown> = {};
  for (const key of flatKeys) {
    if (key in base) {
      if (base[key] !== undefined) {
        rawTicker[key] = base[key];
      }
      delete base[key];
    }
  }

  base.ticker = applyAliases(rawTicker, TICKER_FIELD_ALIASES, 'configure_ticker.ticker');
  return base;
}

function normalizeWithFallback(
  normalizer: (raw: unknown) => unknown,
  schema: z.ZodType<Record<string, unknown>>,
): z.ZodType<Record<string, unknown>> {
  return z.preprocess((raw) => {
    return normalizer(raw);
  }, schema) as z.ZodType<Record<string, unknown>>;
}

// ---------------------------------------------------------------------------
// Canonical input schemas
// ---------------------------------------------------------------------------

const CreateGraphSchema = normalizeWithFallback(
  normalizeCreateGraphArgs,
  z
    .object({
      title: z
        .string()
        .trim()
        .min(1)
        .max(LIMITS.maxTitleLength)
        .optional()
        .describe('Graph title shown in the workspace sidebar (e.g. "Projectile Motion").'),
      description: z
        .string()
        .max(LIMITS.maxDescriptionLength)
        .optional()
        .describe('Optional summary of the graph or simulation.'),
      spec: GraphSpec.optional().describe(
        'Optional full GraphSpec v1.0 document to initialize the graph. ' +
          'Prefer either spec OR the individual expressions/viewport/settings/ticker fields.',
      ),
      expressions: z
        .array(GraphExpression)
        .max(LIMITS.maxExpressions)
        .optional()
        .describe(
          'Initial expressions, tables, text notes, or folders ' +
            '(e.g. [{ id: "a", type: "expression", latex: "a=1", sliderBounds: { min: "-5", max: "5", step: "0.1" } }]).',
        ),
      viewport: Bounds.optional().describe(
        'Initial math bounds { left, right, bottom, top } with left < right and bottom < top.',
      ),
      settings: Settings.optional().describe(
        'Initial calculator settings (e.g. { angleMode: "radians", showGrid: true, xAxisLabel: "x", yAxisLabel: "y" }).',
      ),
      ticker: Ticker.optional().describe(
        'Optional host ticker for time-stepped simulations ' +
          '{ handlerLatex, minStepLatex, playing, open }. Numeric minStepLatex below 16 ms is clamped to 16.',
      ),
    })
    .strict(),
);

const ListGraphsSchema = normalizeWithFallback(normalizeEmptyArgs, z.object({}).strict());

const GraphOnlySchema = normalizeWithFallback(
  normalizeGraphOnlyArgs,
  z.object({ graphId: GraphIdField }).strict(),
);

const EvaluateExpressionSchema = normalizeWithFallback(
  normalizeGraphOnlyArgs,
  z
    .object({
      graphId: GraphIdField,
      latex: EvaluateLatexField,
    })
    .strict(),
);

const GetScreenshotSchema = normalizeWithFallback(
  normalizeScreenshotArgs,
  z
    .object({
      graphId: GraphIdField,
      width: z.int().min(1).max(4096).optional().describe('Image width in CSS pixels (1-4096).'),
      height: z.int().min(1).max(4096).optional().describe('Image height in CSS pixels (1-4096).'),
      targetPixelRatio: z
        .number()
        .finite()
        .min(0.25)
        .max(4)
        .optional()
        .describe('Pixel ratio multiplier for sharper rendering (up to 4).'),
      mathBounds: Bounds.optional().describe(
        'Optional temporary math bounds { left, right, bottom, top } for capture without changing the live viewport.',
      ),
    })
    .strict()
    .refine(
      (o) =>
        (o.width ?? 1000) * (o.height ?? 800) * (o.targetPixelRatio ?? 1) ** 2 <=
        LIMITS.maxScreenshotPixels,
      {
        message: 'Screenshot exceeds 16 megapixels',
      },
    ),
);

const SaveGraphSchema = normalizeWithFallback(
  normalizeGraphOnlyArgs,
  z
    .object({
      graphId: GraphIdField,
      label: SnapshotLabelField,
    })
    .strict(),
);

const ImportGraphSchema = normalizeWithFallback(
  normalizeImportGraphArgs,
  z
    .object({
      document: ExportDocument.describe(
        'Portable .desmos.json export document containing schemaVersion "1.0", spec (GraphSpec), ' +
          'optional opaque nativeState, title, description, createdAt, and apiVersion.',
      ),
    })
    .strict(),
);

const DeleteGraphSchema = normalizeWithFallback(
  normalizeDeleteGraphArgs,
  z
    .object({
      graphId: GraphIdField,
      expectedRevision: ExpectedRevisionField,
      confirm: z
        .literal(true)
        .describe(
          'Explicit confirmation required (literal true). Only set true after explicit user intent ' +
            'to permanently delete the graph and its revision history, snapshots, and live sessions.',
        ),
    })
    .strict(),
);

const RevisionOnlyMutationSchema = normalizeWithFallback(
  normalizeMutationArgs,
  z.object({ ...MutationFields }).strict(),
);

const RestoreRevisionSchema = normalizeWithFallback(
  normalizeMutationArgs,
  z
    .object({
      ...MutationFields,
      revision: NonNegativeInt.describe(
        'Target revision number from list_revisions. Creates a new revision restoring that content.',
      ),
    })
    .strict(),
);

const LoadGraphSchema = normalizeWithFallback(
  normalizeSnapshotMutationArgs,
  z
    .object({
      ...MutationFields,
      snapshotId: SnapshotIdField,
    })
    .strict(),
);

const BatchMutateSchema = normalizeWithFallback(
  normalizeBatchMutateArgs,
  z
    .object({
      ...MutationFields,
      operations: z
        .array(Operation)
        .min(1)
        .max(LIMITS.maxOperationsPerBatch)
        .describe(
          'Ordered batch of semantic operations applied sequentially with rollback on error in strict mode ' +
            '(1-200 ops). Supported ops: upsert_expression, set_expression, add_expression, ' +
            'update_expression, remove_expression, set_slider, set_color, set_viewport, ' +
            'update_settings, configure_ticker.',
        ),
    })
    .strict(),
);

const UpsertExpressionsSchema = normalizeWithFallback(
  normalizeUpsertExpressionsArgs,
  z
    .object({
      ...MutationFields,
      expressions: z
        .array(GraphExpression)
        .min(1)
        .max(LIMITS.maxOperationsPerBatch)
        .describe(
          'One or more expressions, tables, text notes, or folders to insert or replace by id (1-200).',
        ),
    })
    .strict(),
);

const DeleteExpressionsSchema = normalizeWithFallback(
  normalizeDeleteExpressionsArgs,
  z
    .object({
      ...MutationFields,
      expressionIds: z
        .array(ExpressionId)
        .min(1)
        .max(LIMITS.maxOperationsPerBatch)
        .describe(
          'Expression, table, text, or folder IDs to remove (1-200; aliases: expression_ids, ids).',
        ),
    })
    .strict(),
);

const AddExpressionSchema = normalizeWithFallback(
  normalizeAddExpressionArgs,
  z
    .object({
      ...MutationFields,
      expression: GraphExpression.describe(
        'New expression, table, text note, or folder to append. Fails if its id already exists.',
      ),
    })
    .strict(),
);

const UpdateExpressionSchema = normalizeWithFallback(
  normalizeUpdateExpressionArgs,
  z
    .object({
      ...MutationFields,
      expressionId: ExpressionId.describe(
        'Existing expression ID to update (aliases: expression_id, id).',
      ),
      patch: NonEmptyExpressionPatch,
    })
    .strict(),
);

const RemoveExpressionSchema = normalizeWithFallback(
  normalizeExpressionMutationArgs,
  z
    .object({
      ...MutationFields,
      expressionId: ExpressionId.describe(
        'Existing expression, table, text, or folder ID to remove (aliases: expression_id, id).',
      ),
    })
    .strict(),
);

const SetSliderSchema = normalizeWithFallback(
  normalizeExpressionMutationArgs,
  z
    .object({
      ...MutationFields,
      expressionId: ExpressionId.describe(
        'ID of an existing scalar slider assignment such as "a=1", "v_0=20", or "\\\\alpha=0.5" ' +
          '(aliases: expression_id, id).',
      ),
      value: z.number().finite().describe('Finite numeric value to assign to the scalar parameter.'),
    })
    .strict(),
);

const SetColorSchema = normalizeWithFallback(
  normalizeExpressionMutationArgs,
  z
    .object({
      ...MutationFields,
      expressionId: ExpressionId.describe(
        'ID of an existing math expression to recolor (aliases: expression_id, id).',
      ),
      color: Color.describe('CSS color string (e.g. "#2563eb", "#c74440", or "rgb(37,99,235)").'),
    })
    .strict(),
);

const SetViewportSchema = normalizeWithFallback(
  normalizeSetViewportArgs,
  z
    .object({
      ...MutationFields,
      bounds: Bounds.describe(
        'Target math bounds { left, right, bottom, top } with left < right and bottom < top ' +
          '(aliases: viewport, mathBounds, math_bounds).',
      ),
    })
    .strict(),
);

const ConfigureTickerSchema = normalizeWithFallback(
  normalizeConfigureTickerArgs,
  z
    .object({
      ...MutationFields,
      ticker: Ticker.describe(
        'host ticker configuration { handlerLatex, minStepLatex, playing, open }. ' +
          'Flat top-level ticker fields are also accepted and normalized into ticker. ' +
          'Example: { handlerLatex: "t \\\\to t + 0.05", minStepLatex: "50", playing: true, open: true }.',
      ),
    })
    .strict(),
);

const UpdateSettingsSchema = normalizeWithFallback(
  normalizeMutationArgs,
  z
    .object({
      ...MutationFields,
      settings: Settings.describe(
        'Partial calculator settings to merge (e.g. { angleMode: "degrees", showGrid: true, ' +
          'xAxisLabel: "t (s)", yAxisLabel: "y (m)", polarMode: false, lockViewport: false }).',
      ),
    })
    .strict(),
);

// ---------------------------------------------------------------------------
// Annotations
// ---------------------------------------------------------------------------

const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const CREATE_LOCAL: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const OPEN_LOCAL: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const IDEMPOTENT_WRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const NON_IDEMPOTENT_WRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const DESTRUCTIVE_IDEMPOTENT_WRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

const DESTRUCTIVE_WRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

// ---------------------------------------------------------------------------
// Tool registry definitions
// ---------------------------------------------------------------------------

export interface ToolDefinition {
  readonly name: string;
  readonly canonicalName: string;
  readonly aliasOf?: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: z.ZodType<Record<string, unknown>>;
  readonly outputSchema: z.ZodType<Record<string, unknown>>;
  readonly annotations: ToolAnnotations;
  readonly isImage?: boolean;
}

const CREATE_GRAPH_DESC =
  'Create a new persisted 2D Desmos graph workspace and return { graphId, url, revision }. ' +
  'Accepts either a full GraphSpec v1.0 in spec or individual title, description, expressions, ' +
  'viewport, settings, and ticker fields. Example: { title: "Quadratic", expressions: ' +
  '[{ id: "a", type: "expression", latex: "a=1", sliderBounds: { min: "-5", max: "5", step: "0.1" } }, ' +
  '{ id: "f", type: "expression", latex: "y=ax^2", color: "#2563eb" }] }.';

const GET_GRAPH_DESC =
  "Read a graph's current GraphSpec, committed revision, live/cached freshness, and diagnostics. " +
  'Always read before mutating so expectedRevision matches the latest state. ' +
  'Example: { graphId: "<id>" }.';

const OPEN_GRAPH_DESC =
  'Return the local interactive viewer URL (/session/<graphId>) and current attachment status for a graph. ' +
  'Use this after create_graph so a user can open and edit the live calculator. ' +
  'Example: { graphId: "<id>" }.';

const GET_GRAPH_STATE_DESC =
  'Read the opaque native Desmos state and current metadata. For the editable GraphSpec call get_graph. ' +
  'Use get_graph_summary when you only need a compact overview. Example: { graphId: "<id>" }.';

const GET_GRAPH_SUMMARY_DESC =
  'Read a compact, token-efficient summary of a graph (expression IDs, LaTeX, viewport, ticker, ' +
  'revision, live status, and active errors). Example: { graphId: "<id>" }.';

const VALIDATE_GRAPH_DESC =
  'Validate a graph and return Desmos expressionAnalysis diagnostics mapped to expression IDs ' +
  '(isError, errorMessage, isGraphable). Use after mutations or to diagnose broken graphs. ' +
  'Example: { graphId: "<id>" }.';

const LIST_REVISIONS_DESC =
  'List committed revision history entries ({ revision, at, action, actor }) for a graph ' +
  'so you can inspect changes or pick a target for restore_revision. Example: { graphId: "<id>" }.';

const EXPORT_GRAPH_DESC =
  'Export a graph as a portable GraphSpec v1.0 document ({ document }) suitable for local backup ' +
  'or re-import via import_graph. Does not create a desmos.com cloud share link. Example: { graphId: "<id>" }.';

const EVALUATE_DESC =
  'Evaluate a Desmos LaTeX expression against the live calculator using an isolated HelperExpression ' +
  '(never modifies visible expressions). Supports arithmetic, derivatives, definite integrals, ' +
  'summations, statistics, regressions, and lists; returns numeric, list, or null (undefined/non-finite). ' +
  'Example: { graphId: "<id>", latex: "\\\\int_{0}^{\\\\pi} \\\\sin(x) dx" }.';

const SCREENSHOT_DESC =
  'Capture a PNG screenshot of the rendered graph for visual inspection. Returns an MCP image content ' +
  'block plus compact metadata (without duplicating raw base64 in text). ' +
  'Example: { graphId: "<id>", width: 800, height: 600, targetPixelRatio: 2, ' +
  'mathBounds: { left: -10, right: 10, bottom: -10, top: 10 } }.';

const SAVE_GRAPH_DESC =
  "Persist a named local snapshot of the graph's current revision without modifying its expressions. " +
  'Example: { graphId: "<id>", label: "checkpoint-1" }.';

const LOAD_GRAPH_DESC =
  'Restore a previously saved snapshot by snapshotId as a new committed revision (history is preserved). ' +
  'Requires expectedRevision. Example: { graphId: "<id>", expectedRevision: 4, snapshotId: "<snap>" }.';

const BATCH_MUTATE_DESC =
  'Apply an ordered batch of 1-200 semantic operations atomically with optimistic concurrency. ' +
  'In strict mode (default), newly introduced expression errors trigger rollback and return status "rolled_back". ' +
  'Example: { graphId: "<id>", expectedRevision: 0, idempotencyKey: "init-1", validationMode: "strict", ' +
  'operations: [{ op: "upsert_expression", expression: { id: "a", type: "expression", latex: "a=2" } }, ' +
  '{ op: "set_viewport", bounds: { left: -5, right: 5, bottom: -5, top: 5 } }] }.';

const DELETE_GRAPH_DESC =
  'Permanently and irreversibly delete a graph, including its revision history, saved local ' +
  'snapshots, and live sessions. Other graphs and already-downloaded exports stay intact. ' +
  'DESTRUCTIVE: require explicit user intent and pass confirm: true (literal true required). ' +
  'No idempotencyKey or validationMode is accepted. Repeat calls return GRAPH_NOT_FOUND, stale ' +
  'expectedRevision returns REVISION_CONFLICT, and paused agents receive UNAUTHORIZED. ' +
  'Returns { status: "applied", graphId, deleted: true, revision, cleanupPending } or a standard error. ' +
  'Example: { graphId: "<id>", expectedRevision: 4, confirm: true }.';

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  // Session / graph lifecycle & reads
  {
    name: 'create_graph',
    canonicalName: 'create_graph',
    title: 'Create Graph',
    description: CREATE_GRAPH_DESC,
    inputSchema: CreateGraphSchema,
    outputSchema: ToolResultEnvelope,
    annotations: CREATE_LOCAL,
  },
  {
    name: 'create_session',
    canonicalName: 'create_graph',
    aliasOf: 'create_graph',
    title: 'Create Session (Alias)',
    description: `Alias of create_graph. ${CREATE_GRAPH_DESC}`,
    inputSchema: CreateGraphSchema,
    outputSchema: ToolResultEnvelope,
    annotations: CREATE_LOCAL,
  },
  {
    name: 'list_graphs',
    canonicalName: 'list_graphs',
    title: 'List Graphs',
    description:
      'List all graphs in the local workspace ({ graphs: [{ graphId, title, revision, live }] }). ' +
      'Example: {}.',
    inputSchema: ListGraphsSchema,
    outputSchema: ToolResultEnvelope,
    annotations: READ_ONLY,
  },
  {
    name: 'get_graph',
    canonicalName: 'get_graph',
    title: 'Get Graph',
    description: GET_GRAPH_DESC,
    inputSchema: GraphOnlySchema,
    outputSchema: ToolResultEnvelope,
    annotations: READ_ONLY,
  },
  {
    name: 'open_graph',
    canonicalName: 'open_graph',
    title: 'Open Graph',
    description: OPEN_GRAPH_DESC,
    inputSchema: GraphOnlySchema,
    outputSchema: ToolResultEnvelope,
    annotations: OPEN_LOCAL,
  },
  {
    name: 'get_graph_state',
    canonicalName: 'get_graph_state',
    title: 'Get Graph State',
    description: GET_GRAPH_STATE_DESC,
    inputSchema: GraphOnlySchema,
    outputSchema: ToolResultEnvelope,
    annotations: READ_ONLY,
  },
  {
    name: 'get_graph_summary',
    canonicalName: 'get_graph_summary',
    title: 'Get Graph Summary',
    description: GET_GRAPH_SUMMARY_DESC,
    inputSchema: GraphOnlySchema,
    outputSchema: ToolResultEnvelope,
    annotations: READ_ONLY,
  },
  {
    name: 'validate_graph',
    canonicalName: 'validate_graph',
    title: 'Validate Graph',
    description: VALIDATE_GRAPH_DESC,
    inputSchema: GraphOnlySchema,
    outputSchema: ToolResultEnvelope,
    annotations: READ_ONLY,
  },
  {
    name: 'list_revisions',
    canonicalName: 'list_revisions',
    title: 'List Revisions',
    description: LIST_REVISIONS_DESC,
    inputSchema: GraphOnlySchema,
    outputSchema: ToolResultEnvelope,
    annotations: READ_ONLY,
  },
  {
    name: 'export_graph',
    canonicalName: 'export_graph',
    title: 'Export Graph',
    description: EXPORT_GRAPH_DESC,
    inputSchema: GraphOnlySchema,
    outputSchema: ToolResultEnvelope,
    annotations: READ_ONLY,
  },
  {
    name: 'evaluate_expression',
    canonicalName: 'evaluate_expression',
    title: 'Evaluate Expression',
    description: EVALUATE_DESC,
    inputSchema: EvaluateExpressionSchema,
    outputSchema: ToolResultEnvelope,
    annotations: READ_ONLY,
  },
  {
    name: 'evaluate_math',
    canonicalName: 'evaluate_expression',
    aliasOf: 'evaluate_expression',
    title: 'Evaluate Math (Alias)',
    description: `Alias of evaluate_expression. ${EVALUATE_DESC}`,
    inputSchema: EvaluateExpressionSchema,
    outputSchema: ToolResultEnvelope,
    annotations: READ_ONLY,
  },
  {
    name: 'get_screenshot',
    canonicalName: 'get_screenshot',
    title: 'Get Screenshot',
    description: SCREENSHOT_DESC,
    inputSchema: GetScreenshotSchema,
    outputSchema: ScreenshotResultEnvelope,
    annotations: READ_ONLY,
    isImage: true,
  },
  {
    name: 'capture_screenshot',
    canonicalName: 'get_screenshot',
    aliasOf: 'get_screenshot',
    title: 'Capture Screenshot (Alias)',
    description: `Alias of get_screenshot. ${SCREENSHOT_DESC}`,
    inputSchema: GetScreenshotSchema,
    outputSchema: ScreenshotResultEnvelope,
    annotations: READ_ONLY,
    isImage: true,
  },
  {
    name: 'save_graph',
    canonicalName: 'save_graph',
    title: 'Save Graph Snapshot',
    description: SAVE_GRAPH_DESC,
    inputSchema: SaveGraphSchema,
    outputSchema: ToolResultEnvelope,
    annotations: CREATE_LOCAL,
  },
  {
    name: 'save_snapshot',
    canonicalName: 'save_graph',
    aliasOf: 'save_graph',
    title: 'Save Snapshot (Alias)',
    description: `Alias of save_graph. ${SAVE_GRAPH_DESC}`,
    inputSchema: SaveGraphSchema,
    outputSchema: ToolResultEnvelope,
    annotations: CREATE_LOCAL,
  },
  {
    name: 'list_snapshots',
    canonicalName: 'list_snapshots',
    title: 'List Snapshots',
    description:
      'List saved local snapshots ({ snapshots: [{ snapshotId, label, at }] }) for a graph. ' +
      'Example: { graphId: "<id>" }. ',
    inputSchema: GraphOnlySchema,
    outputSchema: ToolResultEnvelope,
    annotations: READ_ONLY,
  },
  {
    name: 'import_graph',
    canonicalName: 'import_graph',
    title: 'Import Graph',
    description:
      'Import a validated .desmos.json ExportDocument as a new graph in the local workspace and ' +
      'return { graphId, url, revision }. Native state is stored opaquely. ' +
      'Example: { document: { schemaVersion: "1.0", spec: { schemaVersion: "1.0", id: "g1", ' +
      'title: "Imported", calculatorType: "2d", expressions: [], ' +
      'viewport: { left: -10, right: 10, bottom: -10, top: 10 }, settings: { showGrid: true } } } }.',
    inputSchema: ImportGraphSchema,
    outputSchema: ToolResultEnvelope,
    annotations: CREATE_LOCAL,
  },
  {
    name: 'delete_graph',
    canonicalName: 'delete_graph',
    title: 'Delete Graph',
    description: DELETE_GRAPH_DESC,
    inputSchema: DeleteGraphSchema,
    outputSchema: DeleteGraphResultEnvelope,
    annotations: DESTRUCTIVE_WRITE,
  },

  // History & snapshot mutations
  {
    name: 'undo_graph',
    canonicalName: 'undo_graph',
    title: 'Undo Graph',
    description:
      'Undo the last committed mutation by creating a new revision with the prior content ' +
      '(revision history is never deleted). Example: { graphId: "<id>", expectedRevision: 3, ' +
      'idempotencyKey: "undo-3" }.',
    inputSchema: RevisionOnlyMutationSchema,
    outputSchema: ToolResultEnvelope,
    annotations: NON_IDEMPOTENT_WRITE,
  },
  {
    name: 'redo_graph',
    canonicalName: 'redo_graph',
    title: 'Redo Graph',
    description:
      'Redo a previously undone mutation by creating a new revision. ' +
      'Example: { graphId: "<id>", expectedRevision: 4, idempotencyKey: "redo-4" }.',
    inputSchema: RevisionOnlyMutationSchema,
    outputSchema: ToolResultEnvelope,
    annotations: NON_IDEMPOTENT_WRITE,
  },
  {
    name: 'restore_revision',
    canonicalName: 'restore_revision',
    title: 'Restore Revision',
    description:
      'Restore a graph to an earlier revision number from list_revisions by writing a new revision ' +
      '(existing history is retained). Example: { graphId: "<id>", expectedRevision: 5, revision: 2 }.',
    inputSchema: RestoreRevisionSchema,
    outputSchema: ToolResultEnvelope,
    annotations: DESTRUCTIVE_WRITE,
  },
  {
    name: 'load_graph',
    canonicalName: 'load_graph',
    title: 'Load Graph Snapshot',
    description: LOAD_GRAPH_DESC,
    inputSchema: LoadGraphSchema,
    outputSchema: ToolResultEnvelope,
    annotations: DESTRUCTIVE_WRITE,
  },
  {
    name: 'restore_snapshot',
    canonicalName: 'load_graph',
    aliasOf: 'load_graph',
    title: 'Restore Snapshot (Alias)',
    description: `Alias of load_graph. ${LOAD_GRAPH_DESC}`,
    inputSchema: LoadGraphSchema,
    outputSchema: ToolResultEnvelope,
    annotations: DESTRUCTIVE_WRITE,
  },

  // Batch & single-operation mutations
  {
    name: 'batch_mutate',
    canonicalName: 'batch_mutate',
    title: 'Batch Mutate',
    description: BATCH_MUTATE_DESC,
    inputSchema: BatchMutateSchema,
    outputSchema: ToolResultEnvelope,
    annotations: DESTRUCTIVE_WRITE,
  },
  {
    name: 'apply_operations',
    canonicalName: 'batch_mutate',
    aliasOf: 'batch_mutate',
    title: 'Apply Operations (Alias)',
    description: `Alias of batch_mutate. ${BATCH_MUTATE_DESC}`,
    inputSchema: BatchMutateSchema,
    outputSchema: ToolResultEnvelope,
    annotations: DESTRUCTIVE_WRITE,
  },
  {
    name: 'upsert_expressions',
    canonicalName: 'upsert_expressions',
    title: 'Upsert Expressions',
    description:
      'Insert or replace one or more expressions, tables, text notes, or folders by id without ' +
      'affecting unrelated expressions. Example: { graphId: "<id>", expectedRevision: 1, ' +
      'expressions: [{ id: "curve", type: "expression", latex: "y=\\\\sin(x)", color: "#2d70b3" }] }.',
    inputSchema: UpsertExpressionsSchema,
    outputSchema: ToolResultEnvelope,
    annotations: IDEMPOTENT_WRITE,
  },
  {
    name: 'delete_expressions',
    canonicalName: 'delete_expressions',
    title: 'Delete Expressions',
    description:
      'Remove one or more expressions, tables, text notes, or folders by ID. ' +
      'Example: { graphId: "<id>", expectedRevision: 2, expressionIds: ["old_curve", "tmp"] }.',
    inputSchema: DeleteExpressionsSchema,
    outputSchema: ToolResultEnvelope,
    annotations: DESTRUCTIVE_IDEMPOTENT_WRITE,
  },
  {
    name: 'add_expression',
    canonicalName: 'add_expression',
    title: 'Add Expression',
    description:
      'Add a new expression, table, text note, or folder. Fails if the id already exists ' +
      '(use upsert_expressions to create-or-replace). Example: { graphId: "<id>", ' +
      'expectedRevision: 1, expression: { id: "p1", type: "expression", latex: "(1,2)", ' +
      'label: "Peak", showLabel: true } }.',
    inputSchema: AddExpressionSchema,
    outputSchema: ToolResultEnvelope,
    annotations: NON_IDEMPOTENT_WRITE,
  },
  {
    name: 'update_expression',
    canonicalName: 'update_expression',
    title: 'Update Expression',
    description:
      'Patch specific fields on an existing expression, table, text note, or folder by expressionId ' +
      'while preserving all other attributes. Example: { graphId: "<id>", expectedRevision: 2, ' +
      'expressionId: "curve", patch: { latex: "y=2\\\\sin(x)", lineStyle: "DASHED" } }.',
    inputSchema: UpdateExpressionSchema,
    outputSchema: ToolResultEnvelope,
    annotations: IDEMPOTENT_WRITE,
  },
  {
    name: 'remove_expression',
    canonicalName: 'remove_expression',
    title: 'Remove Expression',
    description:
      'Remove a single expression, table, text note, or folder by expressionId. ' +
      'Example: { graphId: "<id>", expectedRevision: 2, expressionId: "curve" }.',
    inputSchema: RemoveExpressionSchema,
    outputSchema: ToolResultEnvelope,
    annotations: DESTRUCTIVE_IDEMPOTENT_WRITE,
  },
  {
    name: 'set_slider',
    canonicalName: 'set_slider',
    title: 'Set Slider',
    description:
      'Update the numeric value of an existing scalar slider assignment (e.g. "a=1", "v_0=20", ' +
      '"\\\\alpha=0.5") while preserving its id, sliderBounds, and styling. ' +
      'Example: { graphId: "<id>", expectedRevision: 2, expressionId: "a", value: 2.5 }.',
    inputSchema: SetSliderSchema,
    outputSchema: ToolResultEnvelope,
    annotations: IDEMPOTENT_WRITE,
  },
  {
    name: 'set_color',
    canonicalName: 'set_color',
    title: 'Set Color',
    description:
      'Change the display color of an existing math expression by expressionId. ' +
      'Example: { graphId: "<id>", expectedRevision: 2, expressionId: "curve", color: "#c74440" }.',
    inputSchema: SetColorSchema,
    outputSchema: ToolResultEnvelope,
    annotations: IDEMPOTENT_WRITE,
  },
  {
    name: 'set_viewport',
    canonicalName: 'set_viewport',
    title: 'Set Viewport',
    description:
      'Set the graph viewport math bounds { left, right, bottom, top } (left < right, bottom < top). ' +
      'Example: { graphId: "<id>", expectedRevision: 2, ' +
      'bounds: { left: -6.28, right: 6.28, bottom: -2, top: 2 } }.',
    inputSchema: SetViewportSchema,
    outputSchema: ToolResultEnvelope,
    annotations: IDEMPOTENT_WRITE,
  },
  {
    name: 'configure_ticker',
    canonicalName: 'configure_ticker',
    title: 'Configure Ticker',
    description:
      'Configure one scalar update on a local periodic timer (16 to 60000 ms). ' +
      'Numeric minStepLatex below 16 ms is clamped to 16 ms to avoid UI lockups. ' +
      'Example: { graphId: "<id>", expectedRevision: 2, ' +
      'ticker: { handlerLatex: "t \\\\to t + 0.05", minStepLatex: "50", playing: true, open: true } }.',
    inputSchema: ConfigureTickerSchema,
    outputSchema: ToolResultEnvelope,
    annotations: IDEMPOTENT_WRITE,
  },
  {
    name: 'update_settings',
    canonicalName: 'update_settings',
    title: 'Update Settings',
    description:
      'Merge partial calculator settings (angleMode "radians"|"degrees", showGrid, showXAxis, ' +
      'showYAxis, xAxisLabel, yAxisLabel, xAxisStep, yAxisStep, polarMode, lockViewport, etc.). ' +
      'Example: { graphId: "<id>", expectedRevision: 2, ' +
      'settings: { angleMode: "degrees", xAxisLabel: "Time (s)", yAxisLabel: "Height (m)" } }.',
    inputSchema: UpdateSettingsSchema,
    outputSchema: ToolResultEnvelope,
    annotations: IDEMPOTENT_WRITE,
  },
];

export const TOOL_BY_NAME: ReadonlyMap<string, ToolDefinition> = new Map(
  TOOL_DEFINITIONS.map((tool) => [tool.name, tool]),
);

/**
 * Validate and normalize tool arguments for the daemon or gateway.
 * Preserves canonical camelCase keys, accepts documented snake_case and
 * sessionId aliases, rejects conflicting aliases and unknown fields, and
 * throws DomainError('INVALID_INPUT', ...) on any validation failure.
 */
export function parseTool(name: string, args: unknown): Record<string, unknown> {
  const def = TOOL_BY_NAME.get(name);
  if (!def) {
    throw new DomainError('INVALID_INPUT', `Unknown tool "${name}"`);
  }

  let result: z.ZodSafeParseResult<Record<string, unknown>>;
  try {
    result = def.inputSchema.safeParse(args);
  } catch (err) {
    if (err instanceof DomainError) {
      throw err;
    }
    throw new DomainError('INVALID_INPUT', `Invalid arguments for "${name}"`);
  }

  if (!result.success) {
    throw new DomainError(
      'INVALID_INPUT',
      `Invalid arguments for "${name}": ${formatZodIssues(result.error)}`,
    );
  }

  return result.data;
}
