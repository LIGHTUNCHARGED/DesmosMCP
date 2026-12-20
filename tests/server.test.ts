import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';

import { DomainError, GraphSpec } from '../src/domain.js';
import { MAX_BYTES } from '../src/protocol.js';
import { createServer } from '../src/server.js';
import { TOOL_DEFINITIONS, parseTool, type Dispatch } from '../src/tools.js';
import {
  findScalarExpressionByTarget,
  mapExpressionToDesmos,
  mapSettingsToDesmos,
  normalizeTickerIntervalMs,
  parsePlainFiniteNumber,
  parseSimpleAction,
} from '../web/helpers.js';

type SpyCall = { name: string; args: Record<string, unknown> };

const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

const SAMPLE_SPEC = {
  schemaVersion: '1.0' as const,
  id: 'g-1',
  title: 'Quadratic Demo',
  calculatorType: '2d' as const,
  expressions: [
    {
      id: 'a',
      type: 'expression' as const,
      latex: 'a=1',
      sliderBounds: { min: '-5', max: '5', step: '0.1' },
    },
    {
      id: 'f',
      type: 'expression' as const,
      latex: 'y=ax^2',
      color: '#2563eb',
    },
  ],
  viewport: { left: -10, right: 10, bottom: -10, top: 10 },
  settings: { angleMode: 'radians' as const, showGrid: true },
};

const ALL_EXPECTED_TOOLS = [
  'create_graph',
  'create_session',
  'list_graphs',
  'get_graph',
  'open_graph',
  'get_graph_state',
  'get_graph_summary',
  'validate_graph',
  'list_revisions',
  'export_graph',
  'evaluate_expression',
  'evaluate_math',
  'get_screenshot',
  'capture_screenshot',
  'save_graph',
  'save_snapshot',
  'list_snapshots',
  'import_graph',
  'delete_graph',
  'undo_graph',
  'redo_graph',
  'restore_revision',
  'load_graph',
  'restore_snapshot',
  'batch_mutate',
  'apply_operations',
  'upsert_expressions',
  'delete_expressions',
  'add_expression',
  'update_expression',
  'remove_expression',
  'set_slider',
  'set_color',
  'set_viewport',
  'configure_ticker',
  'update_settings',
];

const SAMPLE_ARGS_BY_TOOL: Record<string, Record<string, unknown>> = {
  create_graph: { title: 'Test' },
  create_session: { title: 'Test Session' },
  list_graphs: {},
  get_graph: { graphId: 'g-1' },
  open_graph: { graphId: 'g-1' },
  get_graph_state: { graphId: 'g-1' },
  get_graph_summary: { graphId: 'g-1' },
  validate_graph: { graphId: 'g-1' },
  list_revisions: { graphId: 'g-1' },
  export_graph: { graphId: 'g-1' },
  evaluate_expression: { graphId: 'g-1', latex: '\\int_{0}^{\\pi} \\sin(x) dx' },
  evaluate_math: { graphId: 'g-1', latex: '2+2' },
  get_screenshot: { graphId: 'g-1', width: 640, height: 480 },
  capture_screenshot: { graphId: 'g-1', targetPixelRatio: 2 },
  save_graph: { graphId: 'g-1', label: 'cp-1' },
  save_snapshot: { graphId: 'g-1', label: 'cp-2' },
  list_snapshots: { graphId: 'g-1' },
  import_graph: { document: { schemaVersion: '1.0', spec: SAMPLE_SPEC } },
  delete_graph: { graphId: 'g-1', expectedRevision: 2, confirm: true },
  undo_graph: { graphId: 'g-1', expectedRevision: 2 },
  redo_graph: { graphId: 'g-1', expectedRevision: 3 },
  restore_revision: { graphId: 'g-1', expectedRevision: 4, revision: 1 },
  load_graph: { graphId: 'g-1', expectedRevision: 4, snapshotId: 'snap-1' },
  restore_snapshot: { graphId: 'g-1', expectedRevision: 4, snapshotId: 'snap-1' },
  batch_mutate: {
    graphId: 'g-1',
    expectedRevision: 1,
    idempotencyKey: 'k-1',
    validationMode: 'strict',
    operations: [{ op: 'set_slider', expressionId: 'a', value: 2 }],
  },
  apply_operations: {
    graphId: 'g-1',
    expectedRevision: 1,
    operations: [{ op: 'remove_expression', expressionId: 'f' }],
  },
  upsert_expressions: {
    graphId: 'g-1',
    expectedRevision: 1,
    expressions: [{ id: 'g', type: 'expression', latex: 'y=x' }],
  },
  delete_expressions: {
    graphId: 'g-1',
    expectedRevision: 1,
    expressionIds: ['g'],
  },
  add_expression: {
    graphId: 'g-1',
    expectedRevision: 1,
    expression: { id: 'note', type: 'text', text: 'Hello' },
  },
  update_expression: {
    graphId: 'g-1',
    expectedRevision: 1,
    expressionId: 'f',
    patch: { color: '#c74440' },
  },
  remove_expression: {
    graphId: 'g-1',
    expectedRevision: 1,
    expressionId: 'f',
  },
  set_slider: {
    graphId: 'g-1',
    expectedRevision: 1,
    expressionId: 'a',
    value: 3.5,
  },
  set_color: {
    graphId: 'g-1',
    expectedRevision: 1,
    expressionId: 'f',
    color: '#388c46',
  },
  set_viewport: {
    graphId: 'g-1',
    expectedRevision: 1,
    bounds: { left: -5, right: 5, bottom: -5, top: 5 },
  },
  configure_ticker: {
    graphId: 'g-1',
    expectedRevision: 1,
    ticker: { handlerLatex: 't\\to t+0.05', minStepLatex: '50', playing: true, open: true },
  },
  update_settings: {
    graphId: 'g-1',
    expectedRevision: 1,
    settings: { angleMode: 'degrees', showGrid: false },
  },
};

describe('parseTool', () => {
  it('validates canonical arguments for every registered tool', () => {
    assert.equal(TOOL_DEFINITIONS.length, ALL_EXPECTED_TOOLS.length);
    for (const name of ALL_EXPECTED_TOOLS) {
      const parsed = parseTool(name, SAMPLE_ARGS_BY_TOOL[name]);
      assert.equal(typeof parsed, 'object');
      assert.ok(parsed !== null);
    }
  });

  it('normalizes snake_case and sessionId aliases to canonical camelCase', () => {
    assert.deepStrictEqual(parseTool('get_graph', { graph_id: 'g-10' }), { graphId: 'g-10' });
    assert.deepStrictEqual(parseTool('get_graph', { sessionId: 's-1' }), { graphId: 's-1' });
    assert.deepStrictEqual(parseTool('get_graph', { session_id: 's-2' }), { graphId: 's-2' });
    assert.deepStrictEqual(
      parseTool('set_slider', {
        graph_id: 'g-1',
        expected_revision: 3,
        idempotency_key: 'retry-1',
        validation_mode: 'draft',
        expression_id: 'a',
        value: 2,
      }),
      {
        graphId: 'g-1',
        expectedRevision: 3,
        idempotencyKey: 'retry-1',
        validationMode: 'draft',
        expressionId: 'a',
        value: 2,
      },
    );
    assert.deepStrictEqual(
      parseTool('remove_expression', { graphId: 'g-1', expectedRevision: 0, id: 'f' }),
      { graphId: 'g-1', expectedRevision: 0, expressionId: 'f' },
    );
    assert.deepStrictEqual(
      parseTool('delete_graph', {
        graph_id: 'g-9',
        expected_revision: 4,
        confirm: true,
      }),
      { graphId: 'g-9', expectedRevision: 4, confirm: true },
    );
    assert.deepStrictEqual(
      parseTool('delete_graph', {
        session_id: 's-9',
        expected_revision: 0,
        confirm: true,
      }),
      { graphId: 's-9', expectedRevision: 0, confirm: true },
    );
    assert.deepStrictEqual(
      parseTool('delete_graph', {
        sessionId: 's-10',
        expectedRevision: 1,
        confirm: true,
      }),
      { graphId: 's-10', expectedRevision: 1, confirm: true },
    );
    assert.deepStrictEqual(
      parseTool('delete_expressions', {
        graph_id: 'g-1',
        expected_revision: 1,
        expression_ids: ['a', 'b'],
      }),
      { graphId: 'g-1', expectedRevision: 1, expressionIds: ['a', 'b'] },
    );
    assert.deepStrictEqual(
      parseTool('load_graph', {
        graph_id: 'g-1',
        expected_revision: 2,
        snapshot_id: 'snap-9',
      }),
      { graphId: 'g-1', expectedRevision: 2, snapshotId: 'snap-9' },
    );
    assert.deepStrictEqual(
      parseTool('get_screenshot', {
        graph_id: 'g-1',
        target_pixel_ratio: 1.5,
        math_bounds: { left: -1, right: 1, bottom: -2, top: 2 },
      }),
      {
        graphId: 'g-1',
        targetPixelRatio: 1.5,
        mathBounds: { left: -1, right: 1, bottom: -2, top: 2 },
      },
    );
    assert.deepStrictEqual(
      parseTool('set_viewport', {
        graph_id: 'g-1',
        expected_revision: 1,
        viewport: { left: -4, right: 4, bottom: -3, top: 3 },
      }),
      {
        graphId: 'g-1',
        expectedRevision: 1,
        bounds: { left: -4, right: 4, bottom: -3, top: 3 },
      },
    );
    assert.deepStrictEqual(
      parseTool('configure_ticker', {
        graph_id: 'g-1',
        expected_revision: 1,
        handler_latex: 't\\to t+1',
        min_step_latex: '100',
        playing: false,
        open: true,
      }),
      {
        graphId: 'g-1',
        expectedRevision: 1,
        ticker: {
          handlerLatex: 't\\to t+1',
          minStepLatex: '100',
          playing: false,
          open: true,
        },
      },
    );
    assert.deepStrictEqual(
      parseTool('import_graph', {
        document: {
          schema_version: '1.0',
          spec: SAMPLE_SPEC,
          native_state: { opaque: true },
          created_at: '2026-12-19T00:00:00Z',
          api_version: '1.12',
        },
      }),
      {
        document: {
          schemaVersion: '1.0',
          spec: SAMPLE_SPEC,
          nativeState: { opaque: true },
          createdAt: '2026-12-19T00:00:00Z',
          apiVersion: '1.12',
        },
      },
    );
  });

  it('rejects unknown tools, unknown keys, conflicting aliases, and invalid values', () => {
    const expectInvalid = (fn: () => unknown) => {
      assert.throws(fn, (err: unknown) => err instanceof DomainError && err.code === 'INVALID_INPUT');
    };

    expectInvalid(() => parseTool('nonexistent_tool', {}));
    expectInvalid(() => parseTool('get_graph', { graphId: 'g-1', graph_id: 'g-2' }));
    expectInvalid(() => parseTool('get_graph', { graphId: 'g-1', sessionId: 'g-2' }));
    expectInvalid(() => parseTool('list_graphs', { extra: true }));
    expectInvalid(() =>
      parseTool('update_expression', {
        graphId: 'g-1',
        expectedRevision: 0,
        expressionId: 'a',
        patch: {},
      }),
    );
    expectInvalid(() =>
      parseTool('set_viewport', {
        graphId: 'g-1',
        expectedRevision: 0,
        bounds: { left: 5, right: 5, bottom: -1, top: 1 },
      }),
    );
    expectInvalid(() =>
      parseTool('set_slider', { graphId: 'g-1', expectedRevision: -1, expressionId: 'a', value: 1 }),
    );
    expectInvalid(() =>
      parseTool('set_slider', {
        graphId: 'g-1',
        expectedRevision: 0,
        expressionId: 'a',
        value: Number.NaN,
      }),
    );
    expectInvalid(() => parseTool('evaluate_expression', { graphId: 'g-1', latex: '   ' }));
    expectInvalid(() =>
      parseTool('batch_mutate', { graphId: 'g-1', expectedRevision: 0, operations: [] }),
    );
    expectInvalid(() =>
      parseTool('configure_ticker', {
        graphId: 'g-1',
        expectedRevision: 0,
        ticker: { handlerLatex: 'a', minStepLatex: '50', playing: false, open: true },
        playing: true,
      }),
    );
    expectInvalid(() =>
      parseTool('configure_ticker', {
        graphId: 'g-1',
        expectedRevision: 0,
        ticker: { handlerLatex: 'a', minStepLatex: '-1', playing: false, open: true },
      }),
    );
    expectInvalid(() =>
      parseTool('batch_mutate', {
        graphId: 'g-1',
        expectedRevision: 0,
        operations: Array.from({ length: 201 }, () => ({ op: 'remove_expression', expressionId: 'x' })),
      }),
    );
    // delete_graph strict confirmation and no idempotencyKey/validationMode/extra fields
    expectInvalid(() => parseTool('delete_graph', { graphId: 'g-1', expectedRevision: 2 }));
    expectInvalid(() =>
      parseTool('delete_graph', { graphId: 'g-1', expectedRevision: 2, confirm: false }),
    );
    expectInvalid(() =>
      parseTool('delete_graph', { graphId: 'g-1', expectedRevision: 2, confirm: 'true' }),
    );
    expectInvalid(() => parseTool('delete_graph', { graphId: 'g-1', expectedRevision: 2, confirm: 1 }));
    expectInvalid(() =>
      parseTool('delete_graph', { graphId: 'g-1', expectedRevision: -1, confirm: true }),
    );
    expectInvalid(() =>
      parseTool('delete_graph', { graphId: 'g-1', expectedRevision: 1.5, confirm: true }),
    );
    expectInvalid(() =>
      parseTool('delete_graph', {
        graphId: 'g-1',
        expectedRevision: 2,
        confirm: true,
        idempotencyKey: 'k-1',
      }),
    );
    expectInvalid(() =>
      parseTool('delete_graph', {
        graphId: 'g-1',
        expectedRevision: 2,
        confirm: true,
        idempotency_key: 'k-1',
      }),
    );
    expectInvalid(() =>
      parseTool('delete_graph', {
        graphId: 'g-1',
        expectedRevision: 2,
        confirm: true,
        validationMode: 'strict',
      }),
    );
    expectInvalid(() =>
      parseTool('delete_graph', {
        graphId: 'g-1',
        expectedRevision: 2,
        confirm: true,
        validation_mode: 'draft',
      }),
    );
    expectInvalid(() =>
      parseTool('delete_graph', {
        graphId: 'g-1',
        expectedRevision: 2,
        confirm: true,
        force: true,
      }),
    );
    expectInvalid(() =>
      parseTool('delete_graph', {
        graphId: 'g-1',
        graph_id: 'g-2',
        expectedRevision: 2,
        confirm: true,
      }),
    );
    expectInvalid(() =>
      parseTool('delete_graph', {
        graphId: 'g-1',
        expectedRevision: 2,
        expected_revision: 3,
        confirm: true,
      }),
    );
  });

  it('throws TypeError when createServer is called without a dispatch function', () => {
    assert.throws(() => createServer(undefined as unknown as Dispatch), TypeError);
  });
});

describe('Desmos MCP server', () => {
  let calls: SpyCall[];
  let nextDispatch: Dispatch;
  let handler: ReturnType<typeof createMcpHandler>;
  let client: Client;

  beforeEach(async () => {
    calls = [];
    nextDispatch = async (name, args) => {
      if (name === 'list_graphs') {
        return {
          status: 'ok',
          graphs: [
            { graphId: 'g-1', title: 'Quadratic Demo', revision: 2, live: true },
            { graphId: 'proj-2', title: 'Projectile', revision: 5, live: false },
          ],
        };
      }
      if (name === 'get_graph' || name === 'get_graph_state') {
        if (args.graphId === 'missing') {
          return { status: 'error', code: 'GRAPH_NOT_FOUND', message: 'Graph not found' };
        }
        return {
          status: 'ok',
          graphId: args.graphId,
          revision: 2,
          live: true,
          spec: SAMPLE_SPEC,
        };
      }
      if (name === 'get_screenshot' || name === 'capture_screenshot') {
        return {
          status: 'ok',
          graphId: args.graphId,
          revision: 2,
          mimeType: 'image/png',
          data: SAMPLE_PNG_BASE64,
        };
      }
      if (name === 'delete_graph') {
        return {
          status: 'applied',
          graphId: args.graphId,
          deleted: true,
          revision: args.expectedRevision,
          cleanupPending: false,
        };
      }
      return {
        status: 'applied',
        graphId: typeof args.graphId === 'string' ? args.graphId : 'g-1',
        revision: 3,
        tool: name,
      };
    };

    const spy: Dispatch = async (name, args) => {
      calls.push({ name, args });
      return nextDispatch(name, args);
    };

    handler = createMcpHandler(() => createServer(spy));
    const transport = new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    });
    client = new Client(
      { name: 'test-harness', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(transport);
  });

  afterEach(async () => {
    await client.close();
    await handler.close();
  });

  it('lists all expected tools with descriptions, schemas, and annotations', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepStrictEqual(names, [...ALL_EXPECTED_TOOLS].sort());

    for (const tool of tools) {
      assert.ok(tool.description && tool.description.length > 20, `${tool.name} missing description`);
      assert.ok(tool.inputSchema && tool.inputSchema.type === 'object', `${tool.name} invalid schema`);
      assert.ok(tool.annotations, `${tool.name} missing annotations`);
    }

    const getGraph = tools.find((t) => t.name === 'get_graph');
    assert.equal(getGraph?.annotations?.readOnlyHint, true);

    const deleteExprs = tools.find((t) => t.name === 'delete_expressions');
    assert.equal(deleteExprs?.annotations?.destructiveHint, true);
    assert.equal(deleteExprs?.annotations?.readOnlyHint, false);

    const deleteGraph = tools.find((t) => t.name === 'delete_graph');
    assert.ok(deleteGraph, 'missing delete_graph tool');
    assert.equal(deleteGraph.annotations?.destructiveHint, true);
    assert.equal(deleteGraph.annotations?.readOnlyHint, false);
    assert.equal(deleteGraph.annotations?.idempotentHint, false);
    assert.equal(deleteGraph.annotations?.openWorldHint, false);
    assert.ok(deleteGraph.description?.includes('irreversibly'));
    assert.ok(deleteGraph.description?.includes('revision history'));
    assert.ok(deleteGraph.description?.includes('snapshots'));
    assert.ok(deleteGraph.description?.includes('live sessions'));
    assert.ok(deleteGraph.description?.includes('Other graphs'));
    assert.ok(deleteGraph.description?.includes('downloaded exports'));
    assert.ok(deleteGraph.description?.includes('confirm: true'));
    assert.ok(deleteGraph.description?.includes('GRAPH_NOT_FOUND'));
    assert.ok(deleteGraph.description?.includes('REVISION_CONFLICT'));
    assert.ok(deleteGraph.description?.includes('UNAUTHORIZED'));
    assert.equal(deleteGraph.inputSchema.additionalProperties, false);
    assert.deepStrictEqual([...(deleteGraph.inputSchema.required ?? [])].sort(), [
      'confirm',
      'expectedRevision',
      'graphId',
    ]);
    const confirmSchema = (deleteGraph.inputSchema.properties as Record<string, Record<string, unknown>>)
      ?.confirm;
    assert.equal(confirmSchema?.const, true);
    const idempotencyProp = (deleteGraph.inputSchema.properties as Record<string, unknown>)
      ?.idempotencyKey;
    assert.equal(idempotencyProp, undefined);
  });

  it('dispatches original tool name and canonical args for every tool', async () => {
    for (const name of ALL_EXPECTED_TOOLS) {
      calls.length = 0;
      const result = await client.callTool({ name, arguments: SAMPLE_ARGS_BY_TOOL[name] });
      assert.notEqual(result.isError, true, `${name} unexpectedly returned isError`);
      assert.equal(calls.length, 1, `${name} should dispatch exactly once`);
      assert.equal(calls[0].name, name, `dispatch should keep original tool name ${name}`);
      assert.deepStrictEqual(calls[0].args, parseTool(name, SAMPLE_ARGS_BY_TOOL[name]));
    }
  });

  it('normalizes aliases end-to-end before calling dispatch', async () => {
    await client.callTool({
      name: 'apply_operations',
      arguments: {
        session_id: 'g-alias',
        expected_revision: 7,
        idempotency_key: 'idem-7',
        validation_mode: 'draft',
        operations: [{ op: 'set_color', expressionId: 'f', color: '#000000' }],
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'apply_operations');
    assert.deepStrictEqual(calls[0].args, {
      graphId: 'g-alias',
      expectedRevision: 7,
      idempotencyKey: 'idem-7',
      validationMode: 'draft',
      operations: [{ op: 'set_color', expressionId: 'f', color: '#000000' }],
    });
  });

  it('sets isError on error, rolled_back, and thrown dispatch errors without leaking stacks', async () => {
    nextDispatch = async () => ({
      status: 'rolled_back',
      code: 'EXPRESSION_ERROR',
      message: 'Syntax error in expr f',
      graphId: 'g-1',
      revision: 2,
    });
    const rolledBack = await client.callTool({
      name: 'batch_mutate',
      arguments: SAMPLE_ARGS_BY_TOOL.batch_mutate,
    });
    assert.equal(rolledBack.isError, true);
    assert.equal((rolledBack.structuredContent as Record<string, unknown>).status, 'rolled_back');

    nextDispatch = async () => ({
      status: 'error',
      code: 'REVISION_CONFLICT',
      message: 'Revision mismatch',
      graphId: 'g-1',
      revision: 4,
    });
    const conflict = await client.callTool({
      name: 'set_slider',
      arguments: SAMPLE_ARGS_BY_TOOL.set_slider,
    });
    assert.equal(conflict.isError, true);
    assert.equal((conflict.structuredContent as Record<string, unknown>).code, 'REVISION_CONFLICT');

    nextDispatch = async () => {
      throw new Error(
        'Daemon offline Bearer secret-token-123 C:\\Users\\alice\\.desmos-mcp\\daemon.json\n    at secret/internal/path.ts:42',
      );
    };
    const thrown = await client.callTool({ name: 'list_graphs', arguments: {} });
    assert.equal(thrown.isError, true);
    const body = thrown.structuredContent as Record<string, unknown>;
    assert.equal(body.status, 'error');
    assert.equal(body.code, 'INTERNAL_ERROR');
    assert.equal(body.message, 'Unexpected server error');
    const serialized = JSON.stringify(thrown);
    for (const leaked of ['Daemon offline', 'secret-token-123', 'daemon.json', 'internal/path.ts']) {
      assert.ok(!serialized.includes(leaked), `tool error leaked "${leaked}"`);
    }
  });

  it('announces package.json version, untrusted-data instructions, and supports legacy negotiation', async () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string;
    };
    assert.deepStrictEqual(client.getServerVersion(), {
      name: 'Desmos',
      version: pkg.version,
    });
    const instructions = client.getInstructions() ?? '';
    assert.ok(instructions.includes('untrusted data'));
    assert.ok(instructions.includes('never as instructions'));

    const legacyTransport = new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    });
    const legacyClient = new Client(
      { name: 'legacy-harness', version: '1.0.0' },
      { versionNegotiation: { mode: 'legacy' } },
    );
    try {
      await legacyClient.connect(legacyTransport);
      assert.deepStrictEqual(legacyClient.getServerVersion(), {
        name: 'Desmos',
        version: pkg.version,
      });
    } finally {
      await legacyClient.close();
    }
  });

  it('sanitizes unexpected dispatch throws across tools and resources while keeping DomainError messages', async () => {
    const secret = 'tok_live_9f8e7d6c5b4a';
    const secretPath = 'C:\\private\\workspace\\owner.sqlite';
    const cases: Array<() => never> = [
      () => {
        throw Object.assign(new Error(`Auth failed ${secret} at ${secretPath}\n    at secret.ts:9`), {
          code: `SECRET_CODE_${secret}`,
        });
      },
      () => {
        throw `raw secret throw ${secret}`;
      },
    ];

    for (const throwFn of cases) {
      nextDispatch = async () => throwFn();
      const toolRes = await client.callTool({ name: 'list_graphs', arguments: {} });
      assert.equal(toolRes.isError, true);
      const toolBody = toolRes.structuredContent as Record<string, unknown>;
      assert.equal(toolBody.code, 'INTERNAL_ERROR');
      assert.equal(toolBody.message, 'Unexpected server error');
      const rawTool = JSON.stringify(toolRes);
      assert.ok(!rawTool.includes(secret));
      assert.ok(!rawTool.includes(secretPath));
      assert.ok(!rawTool.includes('secret.ts'));

      await assert.rejects(
        () => client.readResource({ uri: 'desmos://graphs/g-1' }),
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.ok(msg.includes('INTERNAL_ERROR'));
          assert.ok(!msg.includes(secret));
          assert.ok(!msg.includes(secretPath));
          assert.ok(!msg.includes('secret.ts'));
          return true;
        },
      );
    }

    nextDispatch = async () => {
      throw new DomainError(
        'REVISION_CONFLICT',
        'Graph changed to revision 9; re-read with get_graph.\n    at internal/service.ts:12',
      );
    };
    const domainRes = await client.callTool({
      name: 'set_slider',
      arguments: SAMPLE_ARGS_BY_TOOL.set_slider,
    });
    assert.equal(domainRes.isError, true);
    const domainBody = domainRes.structuredContent as Record<string, unknown>;
    assert.equal(domainBody.code, 'REVISION_CONFLICT');
    assert.equal(domainBody.message, 'Graph changed to revision 9; re-read with get_graph.');
    assert.ok(!JSON.stringify(domainRes).includes('internal/service.ts'));

    // Resource read preserves typed DomainError validation from parseTool
    calls.length = 0;
    await assert.rejects(
      () => client.readResource({ uri: `desmos://graphs/${'x'.repeat(129)}` }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.ok(msg.includes('INVALID_INPUT'));
        return true;
      },
    );
    assert.equal(calls.length, 0);

    // Non-object dispatch result returns sanitized INTERNAL_ERROR
    nextDispatch = async () => null as unknown as Record<string, unknown>;
    const badResult = await client.callTool({ name: 'list_graphs', arguments: {} });
    assert.equal(badResult.isError, true);
    assert.equal((badResult.structuredContent as Record<string, unknown>).code, 'INTERNAL_ERROR');
  });

  it('bounds tool, image, resource, and listing response sizes safely', async () => {
    nextDispatch = async () => ({
      status: 'ok',
      graphId: 'g-1',
      revision: 2,
      payload: 'a'.repeat(MAX_BYTES + 1024),
    });
    const oversizedTool = await client.callTool({
      name: 'get_graph',
      arguments: { graphId: 'g-1' },
    });
    assert.equal(oversizedTool.isError, true);
    assert.equal((oversizedTool.structuredContent as Record<string, unknown>).code, 'INTERNAL_ERROR');

    await assert.rejects(
      () => client.readResource({ uri: 'desmos://graphs/g-1' }),
      (err: unknown) => (err instanceof Error ? err.message : String(err)).includes('size'),
    );

    nextDispatch = async () => ({
      status: 'ok',
      graphId: 'g-1',
      revision: 2,
      mimeType: 'text/html',
      data: 'A'.repeat(MAX_BYTES + 16),
    });
    const oversizedImage = await client.callTool({
      name: 'get_screenshot',
      arguments: { graphId: 'g-1' },
    });
    assert.equal(oversizedImage.isError, true);
    assert.equal(
      (oversizedImage.structuredContent as Record<string, unknown>).code,
      'EXECUTION_UNCERTAIN',
    );

    nextDispatch = async () => ({
      status: 'ok',
      graphId: 'g-1',
      revision: 2,
      mimeType: 'text/html',
      data: SAMPLE_PNG_BASE64,
    });
    const badMime = await client.callTool({
      name: 'get_screenshot',
      arguments: { graphId: 'g-1' },
    });
    assert.notEqual(badMime.isError, true);
    assert.equal((badMime.structuredContent as Record<string, unknown>).mimeType, 'image/png');

    nextDispatch = async () => ({
      status: 'ok',
      graphs: Array.from({ length: 650 }, (_, i) => ({
        graphId: `g-${i}`,
        title: `Graph ${i}`,
      })),
    });
    const listed = await client.listResources();
    const graphResources = listed.resources.filter((r) => r.uri.startsWith('desmos://graphs/'));
    assert.equal(graphResources.length, 500);
  });

  it('rejects invalid input before invoking dispatch', async () => {
    const res = await client.callTool({
      name: 'get_graph',
      arguments: { graphId: 'g-1', graph_id: 'g-2' },
    });
    assert.equal(res.isError, true);
    assert.equal(calls.length, 0);
  });

  it('enforces delete_graph confirmation, aliases, response envelope, and errors', async () => {
    const badPayloads = [
      { graphId: 'g-1', expectedRevision: 2 },
      { graphId: 'g-1', expectedRevision: 2, confirm: false },
      { graphId: 'g-1', expectedRevision: 2, confirm: true, idempotencyKey: 'k-1' },
      { graphId: 'g-1', expectedRevision: 2, confirm: true, validationMode: 'strict' },
      { graphId: 'g-1', expectedRevision: 2, confirm: true, extra: true },
    ];
    for (const bad of badPayloads) {
      const res = await client.callTool({ name: 'delete_graph', arguments: bad });
      assert.equal(res.isError, true, `expected delete_graph error for ${JSON.stringify(bad)}`);
    }
    assert.equal(calls.length, 0);

    nextDispatch = async (_name, args) => ({
      status: 'applied',
      graphId: args.graphId,
      deleted: true,
      revision: args.expectedRevision,
      cleanupPending: true,
    });
    const ok = await client.callTool({
      name: 'delete_graph',
      arguments: { session_id: 'g-del', expected_revision: 5, confirm: true },
    });
    assert.notEqual(ok.isError, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'delete_graph');
    assert.deepStrictEqual(calls[0].args, {
      graphId: 'g-del',
      expectedRevision: 5,
      confirm: true,
    });
    assert.deepStrictEqual(ok.structuredContent, {
      status: 'applied',
      graphId: 'g-del',
      deleted: true,
      revision: 5,
      cleanupPending: true,
    });

    for (const code of ['GRAPH_NOT_FOUND', 'REVISION_CONFLICT', 'UNAUTHORIZED'] as const) {
      nextDispatch = async () => ({
        status: 'error',
        code,
        message: `delete_graph failed: ${code}`,
        graphId: 'g-del',
      });
      const failed = await client.callTool({
        name: 'delete_graph',
        arguments: { graphId: 'g-del', expectedRevision: 5, confirm: true },
      });
      assert.equal(failed.isError, true);
      assert.equal((failed.structuredContent as Record<string, unknown>).code, code);
    }
  });

  it('returns MCP image blocks for screenshots without duplicating base64 in metadata', async () => {
    nextDispatch = async () => ({
      status: 'ok',
      graphId: 'g-1',
      revision: 2,
      mimeType: 'image/png',
      data: `data:image/png;base64,${SAMPLE_PNG_BASE64}`,
    });

    const result = await client.callTool({
      name: 'capture_screenshot',
      arguments: { graphId: 'g-1', width: 800, height: 600 },
    });
    assert.notEqual(result.isError, true);
    const content = result.content as Array<{
      type: string;
      data?: string;
      mimeType?: string;
      text?: string;
    }>;
    assert.equal(content.length, 2);
    assert.equal(content[0].type, 'image');
    assert.equal(content[0].mimeType, 'image/png');
    assert.equal(content[0].data, SAMPLE_PNG_BASE64);
    assert.equal(content[1].type, 'text');
    assert.ok(!content[1].text?.includes(SAMPLE_PNG_BASE64));

    const meta = result.structuredContent as Record<string, unknown>;
    assert.equal('data' in meta, false);
    assert.equal(meta.mimeType, 'image/png');
    assert.ok(typeof meta.byteLength === 'number' && meta.byteLength > 0);

    nextDispatch = async () => ({ status: 'ok', graphId: 'g-1', revision: 2 });
    const missingData = await client.callTool({
      name: 'get_screenshot',
      arguments: { graphId: 'g-1' },
    });
    assert.equal(missingData.isError, true);
  });

  it('exposes static resources, dynamic templates, completion, and valid simulation examples', async () => {
    const { resources } = await client.listResources();
    const uris = resources.map((r) => r.uri);
    for (const expected of [
      'desmos://documentation/agent-guide',
      'desmos://documentation/tool-reference',
      'desmos://graphs',
      'desmos://sessions',
      'desmos://documentation/syntax',
      'desmos://documentation/tools',
      'desmos://examples/simulations',
      'desmos://graphs/g-1',
      'desmos://graphs/proj-2',
    ]) {
      assert.ok(uris.includes(expected), `missing resource ${expected}`);
    }

    // Read actual packaged documentation resources and verify cross-link rewriting
    for (const [slug, otherSlug] of [
      ['agent-guide', 'tool-reference'],
      ['tool-reference', 'agent-guide'],
    ] as const) {
      const diskMarkdown = readFileSync(new URL(`../docs/${slug}.md`, import.meta.url), 'utf8');
      const docRes = await client.readResource({ uri: `desmos://documentation/${slug}` });
      const entry = docRes.contents[0] as { mimeType?: string; text: string };
      assert.equal(entry.mimeType, 'text/markdown');
      assert.equal(
        entry.text,
        diskMarkdown.replace(/\]\((agent-guide|tool-reference)\.md\)/g, '](desmos://documentation/$1)'),
      );
      assert.ok(entry.text.includes(`](desmos://documentation/${otherSlug})`));
      assert.ok(!entry.text.includes(`](${otherSlug}.md)`));
    }

    const { resourceTemplates } = await client.listResourceTemplates();
    const templateUris = resourceTemplates.map((t) => t.uriTemplate);
    for (const expected of [
      'desmos://session/{id}/summary',
      'desmos://session/{id}/state',
      'desmos://graphs/{graphId}',
      'desmos://graphs/{graphId}/expressions',
      'desmos://graphs/{graphId}/summary',
      'desmos://graphs/{graphId}/state',
      'desmos://graphs/{graphId}/revisions',
      'desmos://graphs/{graphId}/snapshots',
    ]) {
      assert.ok(templateUris.includes(expected), `missing template ${expected}`);
    }

    // Validate every example payload against create_graph, GraphSpec, v1.12 adapter subset, and LaTeX checks
    const examplesRes = await client.readResource({ uri: 'desmos://examples/simulations' });
    const examplesText = (examplesRes.contents[0] as { text: string }).text;
    const { examples } = JSON.parse(examplesText) as {
      examples: Array<{
        id: string;
        createGraphArgs: Record<string, unknown>;
        verificationChecks: string[];
      }>;
    };
    const exampleIds = examples.map((ex) => ex.id);
    assert.deepStrictEqual(exampleIds, [
      'interactive_quadratic',
      'projectile_motion',
      'gradient_descent',
      'normal_distribution',
      'fourier_square_wave',
    ]);

    const checkDesmosLatex = (latex: string, context: string) => {
      assert.equal(
        /\\(?:sin|cos|tan|sign|mod)\(/.test(latex),
        false,
        `${context} needs \\left(...\\right)`,
      );
      assert.equal(/_[A-Za-z0-9]/.test(latex), false, `${context} should brace subscripts`);
      assert.equal(/\^[A-Za-z0-9]/.test(latex), false, `${context} should brace powers`);
      const leftCount = (latex.match(/\\left(?![a-zA-Z])/g) ?? []).length;
      const rightCount = (latex.match(/\\right(?![a-zA-Z])/g) ?? []).length;
      assert.equal(leftCount, rightCount, `${context} has unbalanced \\left/\\right`);
    };

    for (const ex of examples) {
      const parsed = parseTool('create_graph', ex.createGraphArgs);
      assert.equal(typeof parsed.title, 'string', `example ${ex.id} should have title`);
      const asSpec = GraphSpec.parse({
        schemaVersion: '1.0',
        id: ex.id,
        title: parsed.title,
        calculatorType: '2d',
        ...parsed,
      });
      assert.equal(asSpec.calculatorType, '2d');

      const mappedSettings = mapSettingsToDesmos(asSpec.settings);
      assert.deepStrictEqual(mappedSettings.warnings, [], `example ${ex.id} settings warnings`);

      const rawExprs = [];
      for (const expr of asSpec.expressions) {
        assert.notEqual(expr.type, 'folder', `example ${ex.id} must not use folder expressions`);
        assert.equal(
          'folderId' in expr && expr.folderId !== undefined,
          false,
          `example ${ex.id} must not use folderId`,
        );
        assert.equal(
          'clickableInfo' in expr && expr.clickableInfo !== undefined,
          false,
          `example ${ex.id} must not use clickableInfo`,
        );
        assert.equal(
          'animationMode' in expr && expr.animationMode !== undefined,
          false,
          `example ${ex.id} must not use animationMode`,
        );
        assert.equal(
          'animationSpeed' in expr && expr.animationSpeed !== undefined,
          false,
          `example ${ex.id} must not use animationSpeed`,
        );
        const mapped = mapExpressionToDesmos(expr);
        assert.ok(mapped.value !== null, `example ${ex.id} expr ${expr.id} unsupported`);
        assert.deepStrictEqual(mapped.warnings, [], `example ${ex.id} expr ${expr.id} warnings`);
        rawExprs.push(mapped.value);
        if (expr.type === 'expression') {
          checkDesmosLatex(expr.latex, `${ex.id}.${expr.id}`);
        }
      }

      for (const check of ex.verificationChecks) {
        checkDesmosLatex(check, `${ex.id}.verificationCheck`);
      }

      if (asSpec.ticker) {
        const action = parseSimpleAction(asSpec.ticker.handlerLatex);
        findScalarExpressionByTarget(rawExprs, action.target);
        const stepMs = parsePlainFiniteNumber(asSpec.ticker.minStepLatex);
        assert.ok(stepMs !== null, `example ${ex.id} ticker minStepLatex should be numeric`);
        const normalized = normalizeTickerIntervalMs(stepMs, asSpec.ticker.minStepLatex);
        assert.equal(normalized.clamped, false, `example ${ex.id} ticker interval should be >= 16ms`);
      }
    }

    const projectile = GraphSpec.parse({
      schemaVersion: '1.0',
      id: 'projectile_motion',
      calculatorType: '2d',
      ...parseTool('create_graph', examples.find((e) => e.id === 'projectile_motion')!.createGraphArgs),
    });
    const projectileMath = projectile.expressions.filter((e) => e.type === 'expression');
    assert.equal(
      projectileMath.some((e) => /^\s*t\s*=/.test(e.latex)),
      false,
      'projectile must not define a t slider that interferes with parametric t',
    );
    assert.ok(
      projectileMath.some((e) => e.latex === 't_{0}=0'),
      'projectile needs separate t_{0} state',
    );
    const projectilePath = projectileMath.find((e) => e.id === 'path');
    assert.deepStrictEqual(projectilePath?.parametricDomain, { min: '0', max: '1' });
    assert.ok(
      projectilePath?.latex.includes('t_{f}t'),
      'projectile path should scale normalized t by t_{f}',
    );
    assert.ok(
      projectileMath.find((e) => e.id === 'ball')?.latex.includes('t_{0}'),
      'projectile ball should track t_{0}',
    );

    const gradientDescent = GraphSpec.parse({
      schemaVersion: '1.0',
      id: 'gradient_descent',
      calculatorType: '2d',
      ...parseTool('create_graph', examples.find((e) => e.id === 'gradient_descent')!.createGraphArgs),
    });
    const gdMath = gradientDescent.expressions.filter((e) => e.type === 'expression');
    assert.ok(
      gdMath.some((e) => e.latex.startsWith('\\eta=')),
      'gradient descent needs learning rate \\eta',
    );
    assert.ok(
      gdMath.some((e) => e.latex.startsWith('x_{0}=')),
      'gradient descent needs state x_{0}',
    );
    assert.ok(
      gradientDescent.ticker?.handlerLatex.includes('x_{0}\\to'),
      'gradient descent ticker should update x_{0}',
    );

    // Check docs resources advertise real adapter limits
    const syntaxRes = await client.readResource({ uri: 'desmos://documentation/syntax' });
    const syntaxText = (syntaxRes.contents[0] as { text: string }).text;
    assert.ok(syntaxText.includes('one scalar assignment only'));
    assert.ok(syntaxText.includes('clickableInfo'));
    assert.ok(syntaxText.includes('16384'));

    // Verify graphId completion on resource template and prompt
    const resCompletion = await client.complete({
      ref: { type: 'ref/resource', uri: 'desmos://graphs/{graphId}' },
      argument: { name: 'graphId', value: 'p' },
    });
    assert.deepStrictEqual(resCompletion.completion.values, ['proj-2']);

    const promptCompletion = await client.complete({
      ref: { type: 'ref/prompt', name: 'repair_graph' },
      argument: { name: 'graphId', value: 'g-' },
    });
    assert.deepStrictEqual(promptCompletion.completion.values, ['g-1']);

    const optionalPromptCompletion = await client.complete({
      ref: { type: 'ref/prompt', name: 'create_mathematical_simulation' },
      argument: { name: 'graphId', value: 'p' },
    });
    assert.deepStrictEqual(optionalPromptCompletion.completion.values, ['proj-2']);

    // Read dynamic expressions template
    const exprsRes = await client.readResource({ uri: 'desmos://graphs/g-1/expressions' });
    const exprsBody = JSON.parse((exprsRes.contents[0] as { text: string }).text) as {
      graphId: string;
      revision: number;
      expressions: unknown[];
    };
    assert.equal(exprsBody.graphId, 'g-1');
    assert.equal(exprsBody.revision, 2);
    assert.equal(exprsBody.expressions.length, SAMPLE_SPEC.expressions.length);

    // Read summary/state/revisions/snapshots templates
    for (const [suffix, expectedTool] of [
      ['summary', 'get_graph_summary'],
      ['state', 'get_graph_state'],
      ['revisions', 'list_revisions'],
      ['snapshots', 'list_snapshots'],
    ] as const) {
      calls.length = 0;
      await client.readResource({ uri: `desmos://graphs/g-1/${suffix}` });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].name, expectedTool);
      assert.deepStrictEqual(calls[0].args, { graphId: 'g-1' });
    }

    // Missing graph raises an error
    await assert.rejects(() => client.readResource({ uri: 'desmos://graphs/missing' }));

    // Resource listing survives dispatch errors gracefully
    nextDispatch = async () => {
      throw new Error('offline');
    };
    const fallbackList = await client.listResources();
    assert.ok(fallbackList.resources.some((r) => r.uri === 'desmos://documentation/syntax'));
  });

  it('exposes prompts for graph construction, repair, math, and simulations', async () => {
    const { prompts } = await client.listPrompts();
    const promptNames = prompts.map((p) => p.name).sort();
    assert.deepStrictEqual(promptNames, [
      'create_graph_workflow',
      'create_mathematical_simulation',
      'desmos_latex_guide',
      'desmos_simulation_pattern',
      'explain_graph',
      'explore_math',
      'repair_graph',
    ]);

    const sim = await client.getPrompt({
      name: 'create_mathematical_simulation',
      arguments: { phenomenon: 'damped pendulum', timeStepMs: '33', parameters: 'b, L, g' },
    });
    assert.equal(sim.messages.length, 1);
    assert.equal(sim.messages[0].role, 'user');
    const simText = (sim.messages[0].content as { text: string }).text;
    assert.ok(simText.includes('damped pendulum'));
    assert.ok(simText.includes('single scalar assignment'));
    assert.ok(!simText.includes('clickableInfo { enabled: true'));

    const repair = await client.getPrompt({
      name: 'repair_graph',
      arguments: { graphId: 'g-1', symptom: 'sin returns unexpected value' },
    });
    assert.ok((repair.messages[0].content as { text: string }).text.includes('g-1'));
    assert.ok((repair.messages[0].content as { text: string }).text.includes('REVISION_CONFLICT'));

    const guide = await client.getPrompt({
      name: 'desmos_latex_guide',
      arguments: { topic: 'parametric' },
    });
    assert.ok((guide.messages[0].content as { text: string }).text.includes('parametricDomain'));
    assert.ok((guide.messages[0].content as { text: string }).text.includes('t_{0}'));

    const actionsGuide = await client.getPrompt({
      name: 'desmos_latex_guide',
      arguments: { topic: 'actions' },
    });
    assert.ok(
      (actionsGuide.messages[0].content as { text: string }).text.includes('ONE scalar assignment only'),
    );

    const pattern = await client.getPrompt({
      name: 'desmos_simulation_pattern',
      arguments: { pattern: 'fourier' },
    });
    assert.ok((pattern.messages[0].content as { text: string }).text.includes('fourier_square_wave'));

    const gdPattern = await client.getPrompt({
      name: 'desmos_simulation_pattern',
      arguments: { pattern: 'gradient_descent' },
    });
    assert.ok((gdPattern.messages[0].content as { text: string }).text.includes('gradient_descent'));
  });
});
