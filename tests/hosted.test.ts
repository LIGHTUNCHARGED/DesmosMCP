import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyOperations, LIMITS, type GraphSpec } from '../src/domain.js';
import {
  ApiFault,
  buildHostedHeaders,
  buildSemanticDiff,
  checkRebaseSafety,
  extractConflictRevision,
  formatHostedSaveError,
  isAuthError,
  isHostedMode,
  parseHostedSession,
  parseHostedSnapshot,
  safeSameOriginPath,
  toReplicaPreviewSpec,
} from '../web/hosted.js';

const GRAPH_ID = '11111111-1111-4111-8111-111111111111';

function makeSpec(overrides: Partial<GraphSpec> = {}): GraphSpec {
  return {
    schemaVersion: '1.0',
    id: GRAPH_ID,
    title: 'Hosted test graph',
    calculatorType: '2d',
    expressions: [
      {
        id: 'a',
        type: 'expression',
        latex: 'a=2',
        sliderBounds: { min: '-5', max: '5', step: '0.5' },
      },
      { id: 'curve', type: 'expression', latex: 'y=ax^2', color: '#0f766e' },
    ],
    viewport: { left: -10, right: 10, bottom: -10, top: 10 },
    settings: { angleMode: 'radians', showGrid: true },
    ...overrides,
  };
}

function makeDoc(content: string | null | undefined) {
  return {
    querySelector(selector: string) {
      if (selector !== 'meta[name="desmos-hosted"]' || content === undefined) return null;
      return {
        getAttribute(name: string) {
          return name === 'content' ? content : null;
        },
      };
    },
  };
}

test('isHostedMode detects exact true meta tag only', () => {
  assert.equal(isHostedMode(makeDoc('true')), true);
  assert.equal(isHostedMode(makeDoc(' true ')), true);
  assert.equal(isHostedMode(makeDoc('false')), false);
  assert.equal(isHostedMode(makeDoc('1')), false);
  assert.equal(isHostedMode(makeDoc('')), false);
  assert.equal(isHostedMode(makeDoc(null)), false);
  assert.equal(isHostedMode(makeDoc(undefined)), false);
  assert.equal(isHostedMode(null), false);
});

test('parseHostedSession and buildHostedHeaders enforce CSRF safety without leaking tokens', () => {
  const secretToken = 'super-secret-csrf-token-value';
  const session = parseHostedSession({ csrf: secretToken, apiKey: 'test-key', extra: 'ignored' });
  assert.deepEqual(session, { csrf: secretToken, apiKey: 'test-key' });

  assert.deepEqual(buildHostedHeaders(secretToken), {
    'Content-Type': 'application/json',
    'X-Desmos-Workspace': '1',
    'X-CSRF-Token': secretToken,
  });
  assert.deepEqual(buildHostedHeaders(secretToken, false), {
    'X-Desmos-Workspace': '1',
    'X-CSRF-Token': secretToken,
  });

  for (const bad of ['', '   ', 'bad\ntoken', 'bad\x00token']) {
    assert.throws(
      () => parseHostedSession({ csrf: bad, apiKey: 'key' }),
      (err: unknown) => err instanceof ApiFault && err.code === 'SESSION_EXPIRED',
    );
    assert.throws(
      () => buildHostedHeaders(bad),
      (err: unknown) => err instanceof ApiFault && err.code === 'SESSION_EXPIRED',
    );
  }
  assert.throws(
    () => parseHostedSession({ csrf: secretToken, apiKey: '   ' }),
    (err: unknown) =>
      err instanceof ApiFault && err.code === 'SESSION_EXPIRED' && !err.message.includes(secretToken),
  );
});

test('parseHostedSnapshot accepts matching revisions and rejects conflicts or invalid payloads', () => {
  const spec = makeSpec();
  const nativeState = { version: 11, expressions: { list: [] } };
  const snapshot = parseHostedSnapshot(
    GRAPH_ID,
    {
      status: 'ok',
      graphId: GRAPH_ID,
      revision: 4,
      paused: true,
      live: true,
      spec,
      expressionAnalysis: { curve: { isError: false, isGraphable: true } },
    },
    {
      status: 'ok',
      graphId: GRAPH_ID,
      revision: 4,
      nativeState,
    },
  );
  assert.equal(snapshot.revision, 4);
  assert.equal(snapshot.paused, true);
  assert.equal(snapshot.live, true);
  assert.deepEqual(snapshot.nativeState, nativeState);

  const nullNative = parseHostedSnapshot(
    GRAPH_ID,
    { status: 'ok', graphId: GRAPH_ID, revision: 0, spec },
    { status: 'ok', graphId: GRAPH_ID, revision: 0, nativeState: null },
  );
  assert.equal(nullNative.nativeState, null);

  assert.throws(
    () =>
      parseHostedSnapshot(
        GRAPH_ID,
        { status: 'ok', graphId: GRAPH_ID, revision: 4, spec },
        { status: 'ok', graphId: GRAPH_ID, revision: 5, nativeState },
      ),
    (err: unknown) =>
      err instanceof ApiFault && err.code === 'REVISION_CONFLICT' && extractConflictRevision(err) === 5,
  );

  assert.throws(
    () =>
      parseHostedSnapshot(
        GRAPH_ID,
        { status: 'ok', graphId: '22222222-2222-4222-8222-222222222222', revision: 4, spec },
        { status: 'ok', graphId: GRAPH_ID, revision: 4, nativeState },
      ),
    (err: unknown) => err instanceof ApiFault && err.code === 'INVALID_INPUT',
  );

  const badNative = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
  assert.throws(
    () =>
      parseHostedSnapshot(
        GRAPH_ID,
        { status: 'ok', graphId: GRAPH_ID, revision: 4, spec },
        { status: 'ok', graphId: GRAPH_ID, revision: 4, nativeState: badNative },
      ),
    (err: unknown) => err instanceof ApiFault && err.code === 'INVALID_INPUT',
  );
});

test('toReplicaPreviewSpec pauses cloud playback by default without mutating input', () => {
  const tickerSpec = makeSpec({
    ticker: { handlerLatex: 'a\\to a+0.1', minStepLatex: '50', playing: true, open: true },
  });
  const pausedTicker = toReplicaPreviewSpec(tickerSpec, false);
  assert.equal(tickerSpec.ticker?.playing, true);
  assert.equal(pausedTicker.spec.ticker?.playing, false);
  assert.equal(pausedTicker.committedPlaying, true);
  assert.equal(pausedTicker.hasPlayableContent, true);
  assert.equal(pausedTicker.useNativeState, true);

  const sliderSpec = makeSpec({
    expressions: [
      { id: 'a', type: 'expression', latex: 'a=1', playing: true },
      { id: 'b', type: 'expression', latex: 'y=ax' },
    ],
  });
  const pausedSlider = toReplicaPreviewSpec(sliderSpec, false);
  assert.equal(pausedSlider.committedPlaying, true);
  assert.equal(pausedSlider.hasPlayableContent, true);
  assert.equal(pausedSlider.useNativeState, false);
  assert(
    pausedSlider.spec.expressions[0].type === 'expression' &&
      pausedSlider.spec.expressions[0].playing === false,
  );

  const resumed = toReplicaPreviewSpec(sliderSpec, true);
  assert.equal(resumed.useNativeState, true);
  assert(
    resumed.spec.expressions[0].type === 'expression' && resumed.spec.expressions[0].playing === true,
  );
});

test('buildSemanticDiff emits minimal valid operations and never writes nativeState', () => {
  const base = makeSpec({
    expressions: [
      { id: 'f1', type: 'folder', title: 'Params' },
      {
        id: 'a',
        type: 'expression',
        latex: 'a=2',
        folderId: 'f1',
        label: 'amp',
        showLabel: true,
        sliderBounds: { min: '-5', max: '5', step: '0.5' },
      },
      { id: 'curve', type: 'expression', latex: 'y=ax^2', color: '#0f766e' },
      { id: 'old_note', type: 'text', text: 'remove me' },
    ],
  });

  const draft: GraphSpec = {
    ...structuredClone(base),
    expressions: [
      { id: 'f2', type: 'folder', title: 'New folder' },
      { id: 'child', type: 'expression', latex: 'y=\\sin(x)', folderId: 'f2', playing: true },
      {
        id: 'a',
        type: 'expression',
        latex: 'a=3.5',
        folderId: 'f1',
        label: 'amp',
        showLabel: true,
        sliderBounds: { min: '-5', max: '5', step: '0.5' },
        playing: true,
      },
      { id: 'curve', type: 'expression', latex: 'y=ax^2', color: '#b45309' },
      { id: 'f1', type: 'folder', title: 'Params' },
    ],
    viewport: { left: -12, right: 12, bottom: -8, top: 8 },
    settings: { angleMode: 'degrees', showGrid: true },
  };

  const diff = buildSemanticDiff(base, draft);
  assert.equal(diff.hasUnsupported, false);
  assert.deepEqual(diff.unsupported, []);
  assert.equal(diff.hasChanges, true);
  assert.equal(JSON.stringify(diff.operations).includes('nativeState'), false);

  // Folders added before children, scalar slider uses set_slider, color uses set_color.
  assert.equal(diff.operations[0].op, 'add_expression');
  assert(diff.operations[0].op === 'add_expression' && diff.operations[0].expression.id === 'f2');
  assert.equal(diff.operations[1].op, 'add_expression');
  assert(
    diff.operations[1].op === 'add_expression' &&
      diff.operations[1].expression.type === 'expression' &&
      diff.operations[1].expression.playing === false,
  );
  assert.deepEqual(diff.operations[2], { op: 'set_slider', expressionId: 'a', value: 3.5 });
  assert.deepEqual(diff.operations[3], {
    op: 'set_color',
    expressionId: 'curve',
    color: '#b45309',
  });
  assert.deepEqual(diff.operations[4], { op: 'remove_expression', expressionId: 'old_note' });
  assert.deepEqual(diff.operations[5], {
    op: 'set_viewport',
    bounds: { left: -12, right: 12, bottom: -8, top: 8 },
  });
  assert.deepEqual(diff.operations[6], {
    op: 'update_settings',
    settings: { angleMode: 'degrees' },
  });

  // Confirm dry-run compatibility with domain reducer.
  const applied = applyOperations(base, diff.operations);
  assert.equal(applied.settings.angleMode, 'degrees');
  assert.equal(
    applied.expressions.some((e) => e.id === 'old_note'),
    false,
  );
});

test('buildSemanticDiff uses upsert_expression when optional fields are cleared or type changes', () => {
  const base = makeSpec({
    expressions: [
      { id: 'a', type: 'expression', latex: 'a=2', label: 'note', showLabel: true },
      { id: 'item', type: 'expression', latex: 'y=x' },
    ],
  });
  const draft = makeSpec({
    expressions: [
      { id: 'a', type: 'expression', latex: 'a=2' },
      { id: 'item', type: 'text', text: 'now text' },
    ],
  });
  const diff = buildSemanticDiff(base, draft);
  assert.equal(diff.hasUnsupported, false);
  assert.equal(diff.operations.length, 2);
  assert.equal(diff.operations[0].op, 'upsert_expression');
  assert.equal(diff.operations[1].op, 'upsert_expression');
  const next = applyOperations(base, diff.operations);
  assert.equal(next.expressions[0].type === 'expression' && next.expressions[0].label, undefined);
  assert.equal(next.expressions[1].type, 'text');
});

test('buildSemanticDiff ignores viewport jitter and playback-only preview toggles', () => {
  const base = makeSpec({
    ticker: { handlerLatex: 'a\\to a+0.1', minStepLatex: '30', playing: false, open: true },
  });
  const draft = makeSpec({
    expressions: [
      {
        id: 'a',
        type: 'expression',
        latex: 'a=2',
        sliderBounds: { min: '-5', max: '5', step: '0.5' },
        playing: true,
      },
      { id: 'curve', type: 'expression', latex: 'y=ax^2', color: '#0f766e' },
    ],
    viewport: { left: -10 + 1e-10, right: 10, bottom: -10, top: 10 },
    ticker: { handlerLatex: 'a\\to a+0.1', minStepLatex: '30', playing: true, open: true },
  });
  const diff = buildSemanticDiff(base, draft);
  assert.equal(diff.hasChanges, false);
  assert.equal(diff.hasUnsupported, false);

  const editedTicker = buildSemanticDiff(base, {
    ...draft,
    ticker: { handlerLatex: 'a\\to a+0.2', minStepLatex: '30', playing: true, open: true },
  });
  assert.deepEqual(editedTicker.operations, [
    {
      op: 'configure_ticker',
      ticker: { handlerLatex: 'a\\to a+0.2', minStepLatex: '30', playing: false, open: true },
    },
  ]);
});

test('buildSemanticDiff guards unsupported edits and oversized batches', () => {
  const base = makeSpec({
    ticker: { handlerLatex: 'a\\to a+0.1', minStepLatex: '30', playing: false, open: true },
  });

  const unsupportedCases: Array<[string, GraphSpec]> = [
    ['title change', { ...structuredClone(base), title: 'Renamed' }],
    ['metadata change', { ...structuredClone(base), metadata: { tags: ['x'] } }],
    ['removed ticker', { ...structuredClone(base), ticker: undefined }],
    ['removed setting key', { ...structuredClone(base), settings: { angleMode: 'radians' } }],
    ['squareAxes', { ...structuredClone(base), settings: { ...base.settings, squareAxes: true } }],
    [
      'collapsed folder',
      {
        ...structuredClone(base),
        expressions: [...base.expressions, { id: 'f', type: 'folder', title: 'F', collapsed: true }],
      },
    ],
    [
      'readonly expression',
      {
        ...structuredClone(base),
        expressions: [...base.expressions, { id: 'r', type: 'text', text: 'x', readonly: true }],
      },
    ],
    [
      'hidden table',
      {
        ...structuredClone(base),
        expressions: [
          ...base.expressions,
          { id: 't', type: 'table', hidden: true, columns: [{ latex: 'x_1', values: ['1'] }] },
        ],
      },
    ],
    [
      'dangling folderId',
      {
        ...structuredClone(base),
        expressions: [
          ...base.expressions,
          { id: 'orphan', type: 'expression', latex: 'y=1', folderId: 'missing' },
        ],
      },
    ],
    ['mismatched graph ID', { ...structuredClone(base), id: '22222222-2222-4222-8222-222222222222' }],
  ];

  for (const [label, draft] of unsupportedCases) {
    const result = buildSemanticDiff(base, draft);
    assert.equal(result.hasUnsupported, true, `Expected unsupported error for ${label}`);
    assert(result.unsupported.length > 0, `Expected non-empty reason for ${label}`);
  }

  const manyAdds: GraphSpec = {
    ...structuredClone(base),
    expressions: [
      ...base.expressions,
      ...Array.from({ length: LIMITS.maxOperationsPerBatch + 1 }, (_, i) => ({
        id: `e${i}`,
        type: 'expression' as const,
        latex: `y=x+${i}`,
      })),
    ],
  };
  const tooMany = buildSemanticDiff(base, manyAdds);
  assert.equal(tooMany.hasUnsupported, true);
});

test('checkRebaseSafety permits disjoint edits and blocks conflicting overlaps', () => {
  const base = makeSpec({
    ticker: { handlerLatex: 'a\\to a+0.1', minStepLatex: '30', playing: false, open: true },
    expressions: [
      { id: 'f1', type: 'folder', title: 'Group' },
      { id: 'a', type: 'expression', latex: 'a=2', folderId: 'f1' },
      { id: 'b', type: 'expression', latex: 'b=1' },
    ],
  });
  const latestDisjoint = makeSpec({
    ticker: base.ticker,
    expressions: [
      { id: 'f1', type: 'folder', title: 'Group' },
      { id: 'a', type: 'expression', latex: 'a=2', folderId: 'f1' },
      { id: 'b', type: 'expression', latex: 'b=9' },
    ],
  });
  const ok = checkRebaseSafety(base, latestDisjoint, [
    { op: 'set_slider', expressionId: 'a', value: 4 },
  ]);
  assert.equal(ok.canRebase, true);
  assert(ok.rebasedSpec);
  const rebasedB = ok.rebasedSpec.expressions.find((e) => e.id === 'b');
  const rebasedA = ok.rebasedSpec.expressions.find((e) => e.id === 'a');
  assert(rebasedB?.type === 'expression' && rebasedB.latex === 'b=9');
  assert(rebasedA?.type === 'expression' && rebasedA.latex === 'a=4');

  const overlapExpr = checkRebaseSafety(base, latestDisjoint, [
    { op: 'set_slider', expressionId: 'b', value: 5 },
  ]);
  assert.equal(overlapExpr.canRebase, false);
  assert.deepEqual(overlapExpr.overlappingIds, ['b']);

  const overlapFolder = checkRebaseSafety(
    base,
    {
      ...latestDisjoint,
      expressions: [
        { id: 'f1', type: 'folder', title: 'Group' },
        { id: 'a', type: 'expression', latex: 'a=7', folderId: 'f1' },
        { id: 'b', type: 'expression', latex: 'b=1' },
      ],
    },
    [{ op: 'remove_expression', expressionId: 'f1' }],
  );
  assert.equal(overlapFolder.canRebase, false);
  assert(overlapFolder.overlappingIds.includes('f1'));

  const serverRemovedTicker = checkRebaseSafety(base, { ...structuredClone(base), ticker: undefined }, [
    {
      op: 'configure_ticker',
      ticker: { handlerLatex: 'a\\to a+0.5', minStepLatex: '30', playing: false, open: true },
    },
  ]);
  assert.equal(serverRemovedTicker.canRebase, false);
  assert(serverRemovedTicker.overlappingIds.includes('ticker'));

  const serverRemovedSetting = checkRebaseSafety(
    base,
    { ...structuredClone(base), settings: { angleMode: 'radians' } },
    [{ op: 'update_settings', settings: { showGrid: false } }],
  );
  assert.equal(serverRemovedSetting.canRebase, false);
  assert(serverRemovedSetting.overlappingIds.includes('settings.showGrid'));
});

test('error helpers and safeSameOriginPath handle auth, conflict, uncertainty, and redirects', () => {
  assert.equal(isAuthError(new ApiFault('SESSION_EXPIRED', 'Expired', 401)), true);
  assert.equal(isAuthError(new ApiFault('REQUEST_FAILED', 'Unauth', 401)), true);
  // Paused agent returns HTTP 200 UNAUTHORIZED and must NOT be confused with session expiry.
  assert.equal(isAuthError(new ApiFault('UNAUTHORIZED', 'Agent edits are paused', 200)), false);

  const conflictErr = new ApiFault('REVISION_CONFLICT', 'Stale', 200, { currentRevision: 9 });
  assert.equal(extractConflictRevision(conflictErr), 9);
  assert.match(formatHostedSaveError(conflictErr), /r9/);
  assert.match(formatHostedSaveError(conflictErr), /draft was kept/i);

  const uncertainErr = new ApiFault('EXECUTION_UNCERTAIN', 'Timeout', 200);
  assert.match(formatHostedSaveError(uncertainErr), /uncertain/i);
  assert.match(formatHostedSaveError(uncertainErr), /Refresh/i);

  const rollbackErr = new ApiFault('EXPRESSION_ERROR', 'Rolled back', 200, {
    status: 'rolled_back',
    diagnostics: [{ id: 'bad', message: 'Syntax error' }],
  });
  assert.match(formatHostedSaveError(rollbackErr), /bad: Syntax error/);

  assert.equal(safeSameOriginPath('/login?next=%2F', 'https://app.example'), '/login?next=%2F');
  assert.equal(
    safeSameOriginPath('https://app.example/session/abc', 'https://app.example'),
    '/session/abc',
  );
  assert.equal(safeSameOriginPath('https://evil.example/phish', 'https://app.example'), '/');
  assert.equal(safeSameOriginPath('javascript:alert(1)', 'https://app.example'), '/');
  assert.equal(safeSameOriginPath('/ok\nheader', 'https://app.example'), '/');
});

test('hosted client uses GET /api/session, CSRF headers on /api and /logout, never /pair or WebSocket', async () => {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
  };
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> =
    [];
  const origSession = { csrf: 'csrf-123', apiKey: 'api-key-123' };
  let return401 = false;
  let expiredCount = 0;

  try {
    const fakeDoc = {
      hidden: false,
      querySelector(selector: string) {
        if (selector === 'meta[name="desmos-hosted"]') {
          return { getAttribute: (n: string) => (n === 'content' ? 'true' : null) };
        }
        return null;
      },
      addEventListener() {},
      removeEventListener() {},
    };
    const fakeWin = {
      location: { origin: 'https://app.example', pathname: `/session/${GRAPH_ID}` },
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };
    Object.defineProperty(globalThis, 'document', { value: fakeDoc, configurable: true });
    Object.defineProperty(globalThis, 'window', { value: fakeWin, configurable: true });
    Object.defineProperty(globalThis, 'location', { value: fakeWin.location, configurable: true });
    Object.defineProperty(globalThis, 'WebSocket', {
      value: function BlockedWebSocket() {
        throw new Error('WebSocket must not be used in hosted mode');
      },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'fetch', {
      value: async (url: string, init: RequestInit = {}) => {
        const headers = (init.headers ?? {}) as Record<string, string>;
        calls.push({
          url,
          method: init.method ?? 'GET',
          headers,
          body: typeof init.body === 'string' ? init.body : undefined,
        });
        if (url === '/pair') {
          throw new Error('/pair must not be called in hosted mode');
        }
        if (url === '/api/session') {
          return new Response(JSON.stringify(origSession), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url === '/api') {
          if (return401) {
            return new Response(JSON.stringify({ status: 'error', code: 'UNAUTHORIZED' }), {
              status: 401,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ status: 'ok', graphs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url === '/logout') {
          return new Response(JSON.stringify({ redirect: '/login' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      },
      configurable: true,
    });

    const client = await import('../web/client.js');
    client.clearHostedSession();
    const unsub = client.onSessionExpired(() => {
      expiredCount += 1;
    });

    await Promise.all([client.call('list_graphs', {}), client.call('list_graphs', {})]);
    assert.equal(calls.filter((c) => c.url === '/api/session').length, 1);
    const apiCalls = calls.filter((c) => c.url === '/api');
    assert.equal(apiCalls.length, 2);
    for (const req of apiCalls) {
      assert.equal(req.headers['X-Desmos-Workspace'], '1');
      assert.equal(req.headers['X-CSRF-Token'], 'csrf-123');
      assert.equal(req.headers['Content-Type'], 'application/json');
    }

    const redirect = await client.logoutHostedSession();
    assert.equal(redirect, '/login');
    const logoutCall = calls.find((c) => c.url === '/logout');
    assert(logoutCall);
    assert.equal(logoutCall.method, 'POST');
    assert.equal(logoutCall.headers['X-Desmos-Workspace'], '1');
    assert.equal(logoutCall.headers['X-CSRF-Token'], 'csrf-123');

    return401 = true;
    await assert.rejects(
      () => client.call('list_graphs', {}),
      (err: unknown) => isAuthError(err),
    );
    assert.equal(expiredCount, 1);
    unsub();
    client.clearHostedSession();
  } finally {
    Object.defineProperty(globalThis, 'window', { value: saved.window, configurable: true });
    Object.defineProperty(globalThis, 'document', { value: saved.document, configurable: true });
    Object.defineProperty(globalThis, 'location', { value: saved.location, configurable: true });
    Object.defineProperty(globalThis, 'fetch', { value: saved.fetch, configurable: true });
    Object.defineProperty(globalThis, 'WebSocket', { value: saved.WebSocket, configurable: true });
  }
});

test('mountHosted rejects mismatched revisions, saves semantic diff, handles conflict rebase, and previews locally', async () => {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
    Desmos: (globalThis as { Desmos?: unknown }).Desmos,
  };

  type FakeExpr = { id: string; type?: string; latex?: string; color?: string; playing?: boolean };
  let serverSpec = makeSpec({
    ticker: { handlerLatex: 'a\\to a+0.1', minStepLatex: '50', playing: true, open: true },
    expressions: [
      { id: 'a', type: 'expression', latex: 'a=2', sliderBounds: { min: '-5', max: '5', step: '0.5' } },
      { id: 'b', type: 'expression', latex: 'b=1' },
    ],
  });
  let serverRevision = 2;
  let stateRevisionOverride: number | null = null;
  let serverPaused = false;
  let nextMutateConflict: { currentRevision: number; updatedB: string } | null = null;
  const apiBodies: Array<{ name: string; args: Record<string, unknown> }> = [];

  let liveExprs: FakeExpr[] = [];
  let liveSettings: Record<string, unknown> = { degreeMode: false, showGrid: true };
  let liveBounds = { left: -10, right: 10, bottom: -10, top: 10 };
  let changeHandler: ((name: string, event?: { isUserInitiated?: boolean }) => void) | undefined;
  let analysisHandler: (() => void) | undefined;

  const fakeCalc = {
    getState: () => ({ expressions: { list: structuredClone(liveExprs) } }),
    setState(st: { expressions?: { list?: FakeExpr[] } }) {
      liveExprs = structuredClone(st.expressions?.list ?? []);
      analysisHandler?.();
    },
    setBlank() {
      liveExprs = [];
    },
    getExpressions: () => structuredClone(liveExprs),
    setExpression(expr: FakeExpr) {
      const idx = liveExprs.findIndex((e) => e.id === expr.id);
      if (idx >= 0) liveExprs[idx] = { ...liveExprs[idx], ...structuredClone(expr) };
      else liveExprs.push(structuredClone(expr));
      analysisHandler?.();
    },
    setExpressions(exprs: FakeExpr[]) {
      for (const expr of exprs) fakeCalc.setExpression(expr);
    },
    removeExpression(expr: { id: string }) {
      liveExprs = liveExprs.filter((e) => e.id !== expr.id);
      analysisHandler?.();
    },
    removeExpressions(exprs: Array<{ id: string }>) {
      for (const expr of exprs) fakeCalc.removeExpression(expr);
    },
    setMathBounds(b: typeof liveBounds) {
      liveBounds = { ...b };
    },
    get graphpaperBounds() {
      return { mathCoordinates: { ...liveBounds } };
    },
    get settings() {
      return liveSettings;
    },
    updateSettings(s: Record<string, unknown>) {
      liveSettings = { ...liveSettings, ...s };
    },
    get expressionAnalysis() {
      return Object.fromEntries(liveExprs.map((e) => [e.id, { isError: false, isGraphable: true }]));
    },
    HelperExpression() {
      return {
        numericValue: 2.1,
        observe(_prop: string, cb: () => void) {
          queueMicrotask(cb);
        },
        unobserve() {},
      };
    },
    asyncScreenshot(_opts: unknown, cb: (uri: string) => void) {
      cb('data:image/png;base64,AAAA');
    },
    observe(_prop: string, cb: () => void) {
      analysisHandler = cb;
    },
    unobserve() {
      analysisHandler = undefined;
    },
    observeEvent(_name: string, cb: (name: string, event?: { isUserInitiated?: boolean }) => void) {
      changeHandler = cb;
    },
    unobserveEvent() {
      changeHandler = undefined;
    },
    destroy() {},
  };

  try {
    const fakeDoc = {
      hidden: false,
      querySelector(selector: string) {
        if (selector === 'meta[name="desmos-hosted"]') {
          return { getAttribute: (n: string) => (n === 'content' ? 'true' : null) };
        }
        return null;
      },
      addEventListener() {},
      removeEventListener() {},
    };
    const fakeWin = {
      location: { origin: 'https://app.example', pathname: `/session/${GRAPH_ID}` },
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };
    Object.defineProperty(globalThis, 'document', { value: fakeDoc, configurable: true });
    Object.defineProperty(globalThis, 'window', { value: fakeWin, configurable: true });
    Object.defineProperty(globalThis, 'location', { value: fakeWin.location, configurable: true });
    Object.defineProperty(globalThis, 'WebSocket', {
      value: function BlockedWebSocket() {
        throw new Error('WebSocket must not be used in hosted mode');
      },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'Desmos', {
      value: { GraphingCalculator: () => fakeCalc },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'fetch', {
      value: async (url: string, init: RequestInit = {}) => {
        if (url === '/pair') throw new Error('/pair must not be called in hosted mode');
        if (url === '/api/session') {
          return new Response(JSON.stringify({ csrf: 'tok-1', apiKey: 'key-1' }), { status: 200 });
        }
        if (url === '/api') {
          const parsed = JSON.parse(String(init.body)) as {
            name: string;
            args: Record<string, unknown>;
          };
          apiBodies.push(parsed);
          if (parsed.name === 'get_graph') {
            return new Response(
              JSON.stringify({
                status: 'ok',
                graphId: GRAPH_ID,
                revision: serverRevision,
                paused: serverPaused,
                live: true,
                spec: serverSpec,
                expressionAnalysis: {},
              }),
              { status: 200 },
            );
          }
          if (parsed.name === 'get_graph_state') {
            return new Response(
              JSON.stringify({
                status: 'ok',
                graphId: GRAPH_ID,
                revision: stateRevisionOverride ?? serverRevision,
                nativeState: null,
              }),
              { status: 200 },
            );
          }
          if (parsed.name === 'batch_mutate') {
            if (nextMutateConflict) {
              const conflict = nextMutateConflict;
              nextMutateConflict = null;
              serverRevision = conflict.currentRevision;
              serverSpec = {
                ...structuredClone(serverSpec),
                expressions: serverSpec.expressions.map((e) =>
                  e.id === 'b' && e.type === 'expression' ? { ...e, latex: conflict.updatedB } : e,
                ),
              };
              return new Response(
                JSON.stringify({
                  status: 'error',
                  code: 'REVISION_CONFLICT',
                  currentRevision: serverRevision,
                  message: 'Stale revision',
                }),
                { status: 200 },
              );
            }
            assert.equal('nativeState' in parsed.args, false);
            assert.equal(parsed.args.expectedRevision, serverRevision);
            serverSpec = applyOperations(
              serverSpec,
              parsed.args.operations as Parameters<typeof applyOperations>[1],
            );
            serverRevision += 1;
            return new Response(
              JSON.stringify({ status: 'applied', graphId: GRAPH_ID, revision: serverRevision }),
              { status: 200 },
            );
          }
          if (parsed.name === 'pause_access') {
            serverPaused = parsed.args.paused === true;
            return new Response(
              JSON.stringify({
                status: 'applied',
                graphId: GRAPH_ID,
                revision: serverRevision,
                paused: serverPaused,
                live: true,
              }),
              { status: 200 },
            );
          }
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
      configurable: true,
    });

    const client = await import('../web/client.js');
    client.clearHostedSession();
    const element = { dataset: {} } as unknown as HTMLElement;
    const views: Array<import('../web/client.js').View> = [];

    // 1. Conflicting get_graph vs get_graph_state revisions fail closed.
    stateRevisionOverride = 99;
    const badHandle = await client.mountHosted(element, (v) => views.push(v));
    assert.equal(views.at(-1)?.ready, false);
    assert.match(views.at(-1)?.error ?? '', /r2 vs r99/);
    badHandle.destroy();

    // 2. Normal mount defaults cloud playback to paused and saves clean semantic diff.
    stateRevisionOverride = null;
    views.length = 0;
    const handle = await client.mountHosted(element, (v) => views.push(v));
    try {
      const initial = views.at(-1);
      assert(initial?.ready);
      assert.equal(initial.hosted?.committedPlaying, true);
      assert.equal(initial.hosted?.previewPlaying, false);
      assert.equal(initial.hosted?.dirty, false);

      // Local playback preview triggers zero network calls.
      const beforePreviewCalls = apiBodies.length;
      await handle.setPreviewPlaying(true);
      await handle.setPreviewPlaying(false);
      assert.equal(apiBodies.length, beforePreviewCalls);

      // Pause agent updates state immediately without WebSocket.
      await handle.togglePause(true);
      assert.equal(views.at(-1)?.paused, true);

      // Manual edit -> Save changes sends semantic set_slider without nativeState.
      fakeCalc.setExpression({ id: 'a', type: 'expression', latex: 'a=4' });
      changeHandler?.('change', { isUserInitiated: true });
      const saved = await handle.saveChanges();
      assert.equal(saved, true);
      const lastBatch = apiBodies.filter((b) => b.name === 'batch_mutate').at(-1);
      assert(lastBatch);
      assert.equal('nativeState' in lastBatch.args, false);
      assert.deepEqual(lastBatch.args.operations, [{ op: 'set_slider', expressionId: 'a', value: 4 }]);
      assert.equal(views.at(-1)?.revision, 3);
      assert.equal(views.at(-1)?.hosted?.dirty, false);

      // Revision conflict preserves draft and supports disjoint manual rebase without auto-saving.
      nextMutateConflict = { currentRevision: 4, updatedB: 'b=9' };
      fakeCalc.setExpression({ id: 'a', type: 'expression', latex: 'a=5' });
      changeHandler?.('change', { isUserInitiated: true });
      const conflicted = await handle.saveChanges();
      assert.equal(conflicted, false);
      const conflictView = views.at(-1);
      assert.equal(conflictView?.hosted?.dirty, true);
      assert.equal(conflictView?.hosted?.conflict?.latestRevision, 4);
      assert.equal(conflictView?.hosted?.conflict?.canRebase, true);
      const batchesBeforeRebase = apiBodies.filter((b) => b.name === 'batch_mutate').length;

      await handle.resolveConflictRebase();
      assert.equal(apiBodies.filter((b) => b.name === 'batch_mutate').length, batchesBeforeRebase);
      assert.equal(views.at(-1)?.revision, 4);
      assert.equal(views.at(-1)?.hosted?.dirty, true);
      assert.equal(liveExprs.find((e) => e.id === 'b')?.latex, 'b=9');
      assert.equal(liveExprs.find((e) => e.id === 'a')?.latex, 'a=5');
    } finally {
      handle.destroy();
      client.clearHostedSession();
    }
  } finally {
    Object.defineProperty(globalThis, 'window', { value: saved.window, configurable: true });
    Object.defineProperty(globalThis, 'document', { value: saved.document, configurable: true });
    Object.defineProperty(globalThis, 'location', { value: saved.location, configurable: true });
    Object.defineProperty(globalThis, 'fetch', { value: saved.fetch, configurable: true });
    Object.defineProperty(globalThis, 'WebSocket', { value: saved.WebSocket, configurable: true });
    Object.defineProperty(globalThis, 'Desmos', { value: saved.Desmos, configurable: true });
  }
});
