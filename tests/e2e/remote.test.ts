import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { chromium } from 'playwright';
import { remoteConfig } from '../../src/remote-config.js';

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
