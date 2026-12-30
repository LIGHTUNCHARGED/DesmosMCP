import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { chromium } from 'playwright';
import { remoteConfig } from '../../src/remote-config.js';
type Args = Record<string, unknown>;

// A synthetic travelling wave, independent of any user's graphs. Keep the
// parameter t free for the curve and animate the phase p in the replica.
const wave = {
  title: 'Travelling wave',
  expressions: [
    {
      type: 'expression',
      id: 'phase',
      latex: 'p=0',
      sliderBounds: { min: '0', max: '100', step: '0.1' },
    },
    {
      type: 'expression',
      id: 'amplitude',
      latex: 'a=0.5',
      sliderBounds: { min: '0.1', max: '0.9', step: '0.1' },
    },
    {
      type: 'expression',
      id: 'surface',
      latex: '\\left(t-a\\sin\\left(t-p\\right),a\\cos\\left(t-p\\right)\\right)',
      parametricDomain: { min: '-10', max: '10' },
    },
  ],
  viewport: { left: -8, right: 8, bottom: -2, top: 2 },
  ticker: { handlerLatex: 'p\\to p+0.1', minStepLatex: '100', playing: false, open: true },
};

async function browser() {
  for (const channel of process.env.DESMOS_BROWSER
    ? [process.env.DESMOS_BROWSER]
    : [undefined, 'chrome', 'msedge']) {
    try {
      return await chromium.launch({ channel, chromiumSandbox: true });
    } catch {
      /* Try installed browser. */
    }
  }
  throw new Error('No sandboxed browser available');
}

test(
  '30 seconds of mobile animation stays local while the remote graph is stable',
  { timeout: 150000 },
  async (t) => {
    const { startRemote } = (await import(
      pathToFileURL(resolve('dist/remote.js')).href
    )) as typeof import('../../src/remote.js');
    const edge = await startRemote({ ...remoteConfig({ DESMOS_REMOTE_PORT: '0' }), prewarm: true });
    const client = new Client(
      { name: 'playback-check', version: '1' },
      { versionNegotiation: { mode: 'auto' } },
    );
    t.after(async () => {
      try {
        await client.close();
      } finally {
        await edge.close();
      }
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(edge.origin + '/mcp')));
    const invoke = async (name: string, args: Args) => {
      const reply = await client.callTool({ name, arguments: args });
      const result = reply.structuredContent as Args;
      assert(!reply.isError, name + ' ' + result?.code);
      return result;
    };
    const start = performance.now();
    const graph = await invoke('create_graph', wave);
    const cold = performance.now() - start;
    assert.equal(graph.live, true);
    assert.deepEqual(graph.diagnostics, []);
    const graphId = graph.graphId;
    const reads: number[] = [],
      writes: number[] = [];
    let revision = graph.revision;
    for (let i = 0; i < 20; i++) {
      const read = performance.now();
      assert.equal((await invoke('get_graph', { graphId })).revision, revision);
      reads.push(performance.now() - read);
      const edit = performance.now();
      const result = await invoke('set_slider', {
        graphId,
        expectedRevision: revision,
        expressionId: 'amplitude',
        value: i % 2 === 0 ? 0.6 : 0.5,
        idempotencyKey: 'sample-' + i,
      });
      writes.push(performance.now() - edit);
      assert.equal(result.revision, i + 1);
      revision = result.revision;
    }
    const p95 = (xs: number[]) => Math.round(xs.sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1]);
    t.diagnostic(
      `Loopback wave, cold create ${Math.round(cold)} ms, 20 warm samples p95 read ${p95(reads)} ms and slider change ${p95(writes)} ms`,
    );
    const b = await browser();
    try {
      const page = await b.newPage({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      });
      await page.goto(String(graph.url));
      await page.locator('[data-ready=true]').waitFor({ timeout: 25000 });
      const calls: string[] = [];
      page.on('request', (r) => {
        if (r.method() === 'POST' && r.url() === edge.origin + '/api')
          calls.push(String(r.postDataJSON().name));
      });
      const phase = page.getByRole('slider').first();
      const sample = async () => Number(await phase.getAttribute('aria-valuenow'));
      const initial = await sample();
      await page.getByRole('button', { name: 'Play local preview' }).click();
      const pause = page.getByRole('button', { name: 'Pause local preview' });
      await pause.waitFor({ timeout: 8000 });
      await delay(15000);
      const midway = await sample();
      await delay(15000);
      const final = await sample();
      await pause.click();
      assert(
        midway > initial && final > midway,
        `Preview phase failed to advance: ${initial}, ${midway}, ${final}`,
      );
      assert.deepEqual(calls, []);
      assert.equal((await invoke('get_graph', { graphId })).revision, revision);
      assert.equal((await invoke('evaluate_math', { graphId, latex: 'p' })).value, 0);
    } finally {
      await b.close();
    }
  },
);

test(
  'Streamable HTTP, autonomous calculator, mobile Save and idle restoration',
  { timeout: 130000 },
  async (t) => {
    const { startRemote } = (await import(
      pathToFileURL(resolve('dist/remote.js')).href
    )) as typeof import('../../src/remote.js');
    const edge = await startRemote({
      ...remoteConfig({
        DESMOS_REMOTE_PORT: '0',
        DESMOS_REMOTE_IDLE_SECONDS: '8',
        DESMOS_REMOTE_MAX_ACTIVE_GRAPHS: '1',
      }),
      prewarm: true,
    });
    const client = new Client(
      { name: 'http-smoke', version: '1' },
      { versionNegotiation: { mode: 'auto' } },
    );
    t.after(async () => {
      await client.close();
      await edge.close();
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(edge.origin + '/mcp')));
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r = await client.callTool({ name, arguments: args });
      assert(!r.isError, name + ' ' + JSON.stringify(r.structuredContent).slice(-400));
      assert(r.structuredContent);
      return r.structuredContent as Record<string, unknown>;
    };
    const { graphId, url } = await call('create_graph', {
      title: 'Mobile slider',
      expressions: [
        { type: 'expression', id: 'a', latex: 'a=2', sliderBounds: { min: '-4', max: '4', step: '1' } },
        { type: 'expression', id: 'curve', latex: 'y=ax^2' },
      ],
    });
    assert.equal(url, edge.origin + '/session/' + graphId);
    const evaluate = async () => (await call('evaluate_math', { graphId, latex: 'a+3' })).value;
    assert.equal(await evaluate(), 5);
    const screenshot = await client.callTool({
      name: 'get_screenshot',
      arguments: { graphId, width: 480, height: 320 },
    });
    assert(screenshot.content.some((x) => x.type === 'image' && x.mimeType === 'image/png'));
    const b = await browser();
    try {
      const p = await b.newPage({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      });
      const errors: string[] = [];
      p.on('pageerror', (e) => errors.push(e.message));
      p.on('websocket', () => errors.push('Hosted viewer attempted to attach as a writer'));
      await p.goto(String(url));
      await p.locator('[data-ready=true]').waitFor({ timeout: 25000 });
      const slider = p.getByRole('slider').first();
      await slider.press('ArrowRight');
      const save = p.getByRole('button', { name: 'Save changes' });
      const saved = p.waitForResponse(
        (r) => r.url() === edge.origin + '/api' && r.request().postDataJSON().name === 'batch_mutate',
      );
      await save.click({ timeout: 8000 });
      const response = await saved;
      const batch = response.request().postDataJSON().args;
      assert.equal(batch.expectedRevision, 0);
      assert.deepEqual(batch.operations, [{ op: 'set_slider', expressionId: 'a', value: 3 }]);
      assert.equal((await response.json()).revision, 1);
      assert.equal(await evaluate(), 6);
      // An agent and a human edit the same slider from r1. Saving the draft
      // must preserve it for review, never overwrite the agent's r2.
      await p.getByText('r1', { exact: true }).first().waitFor({ timeout: 8000 });
      await slider.press('ArrowRight');
      await p
        .getByText(/Unsaved draft/)
        .first()
        .waitFor({ timeout: 8000 });
      const concurrent = await call('set_slider', {
        graphId,
        expectedRevision: 1,
        expressionId: 'a',
        value: 1,
        idempotencyKey: 'conflict-fixture',
      });
      assert.equal(concurrent.revision, 2);
      await save.click({ timeout: 8000 });
      await p.getByText(/Your draft was kept/).waitFor({ timeout: 8000 });
      assert.equal(await p.getByRole('button', { name: /Rebase onto/ }).count(), 0);
      assert.equal(await evaluate(), 4);
      await p.getByRole('button', { name: 'Keep draft' }).click();
      await p
        .getByText(/Unsaved draft/)
        .first()
        .waitFor();
      assert.equal(await p.evaluate(() => document.body.scrollWidth <= window.innerWidth), true);
      assert.deepEqual(errors, []);
    } finally {
      await b.close();
    }
    // Poll the workspace list, which must not count as calculator activity.
    const end = Date.now() + 20000;
    let live = true;
    while (live && Date.now() < end) {
      await delay(500);
      const { graphs } = await call('list_graphs');
      live = (graphs as { live: boolean }[])[0].live;
    }
    assert(!live, 'The headless calculator remained live after idle timeout');
    assert.equal(await evaluate(), 4);
    assert.equal((await call('get_graph', { graphId })).revision, 2);
    // Free the only slot in this disposable test workspace before each fixture.
    await call('delete_graph', { graphId, expectedRevision: 2, confirm: true });
    const template = await client.readResource({ uri: 'desmos://examples/simulations' });
    assert('text' in template.contents[0]);
    const projectile = JSON.parse(template.contents[0].text).examples.find(
      (e: { id: string }) => e.id === 'projectile_motion',
    );
    const launch = await call('create_graph', projectile.createGraphArgs);
    assert.equal(launch.live, true);
    const range = await call('evaluate_math', {
      graphId: launch.graphId,
      latex: projectile.verificationChecks[1],
    });
    assert(Math.abs(Number(range.value) - 40.77) < 0.05);
    await call('delete_graph', {
      graphId: launch.graphId,
      expectedRevision: launch.revision,
      confirm: true,
    });
    const curves = await call('create_graph', {
      title: 'Intersections',
      expressions: [
        { type: 'expression', id: 'first', latex: 'y=x^2-7x+2' },
        { type: 'expression', id: 'second', latex: 'y^2=8x' },
      ],
      viewport: { left: -1, right: 10, bottom: -10, top: 10 },
    });
    assert.deepEqual(curves.diagnostics, []);
    // The agent brackets numerical solutions. Verify the plotted equations in Desmos.
    const y = (x: number) => x * x - 7 * x + 2;
    const residual = (x: number) => y(x) ** 2 - 8 * x;
    const bounds = [0, 0.3, 2, 7, 9];
    const roots = bounds.slice(0, -1).map((lo, i) => {
      let hi = bounds[i + 1];
      assert(residual(lo) * residual(hi) < 0);
      for (let n = 0; n < 48; n++) {
        const mid = (hi + lo) / 2;
        if (residual(lo) * residual(mid) > 0) lo = mid;
        else hi = mid;
      }
      return (hi + lo) / 2;
    });
    const points = roots.map((x) => '(' + x.toFixed(10) + ',' + y(x).toFixed(10) + ')');
    const result = await call('batch_mutate', {
      graphId: curves.graphId,
      expectedRevision: curves.revision,
      idempotencyKey: 'mark-intersections',
      operations: points.map((latex, i) => ({ op: 'set_expression', id: 'intersection_' + i, latex })),
    });
    assert.equal(result.revision, 1);
    const values = await call('evaluate_math', {
      graphId: curves.graphId,
      latex:
        '[' + roots.map((x) => '(' + y(x).toFixed(10) + ')^2-8(' + x.toFixed(10) + ')').join(',') + ']',
    });
    assert(
      Array.isArray(values.value) &&
        values.value.length === 4 &&
        values.value.every((n) => Math.abs(n) < 1e-6),
    );
  },
);
