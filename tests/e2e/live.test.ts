import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import { chromium } from 'playwright';
import { GraphSpec } from '../../src/domain.js';

async function browser() {
  for (const channel of process.env.DESMOS_BROWSER
    ? [process.env.DESMOS_BROWSER]
    : [undefined, 'chrome', 'msedge']) {
    try {
      return await chromium.launch({ channel });
    } catch {
      /* Try another installed browser. */
    }
  }
  throw new Error('Install a Playwright Chromium browser or Chrome / Edge first');
}

type Args = Record<string, unknown>;
async function waitForChange(check: () => Promise<boolean>, message: string) {
  const deadline = Date.now() + 8000;
  do {
    if (await check()) return;
    await sleep(100);
  } while (Date.now() < deadline);
  assert.fail(message);
}
function errnoCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return undefined;
}
async function waitForExit(pid: number, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    let detail = '';
    try {
      process.kill(pid, 0);
    } catch (err) {
      const code = errnoCode(err);
      if (code === 'ESRCH') return;
      if (code !== 'EPERM') throw err;
      detail = ' (EPERM)';
    }
    if (Date.now() >= deadline) {
      assert.fail(`Timed out waiting for workspace daemon PID ${pid} to exit${detail}`);
    }
    await sleep(100);
  }
}
async function removeWorkspace(dir: string) {
  if (process.platform !== 'win32') {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    return;
  }
  const deadline = Date.now() + 5000;
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = errnoCode(err);
      const transient =
        code === 'EPERM' || code === 'EACCES' || code === 'EBUSY' || code === 'ENOTEMPTY';
      if (!transient || Date.now() >= deadline) throw err;
      await sleep(Math.min(100 * (attempt + 1), 500));
    }
  }
}
test(
  'two stdio clients, real Desmos, headless handoff, manual edit and restart',
  { timeout: 180000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'desmos-live-'));
    const cli = resolve('dist/index.js');
    const env = {
      ...getDefaultEnvironment(),
      DESMOS_WORKSPACE: dir,
      DESMOS_PORT: '0',
      DESMOS_HEADLESS: '1',
      ...(process.env.DESMOS_API_KEY ? { DESMOS_API_KEY: process.env.DESMOS_API_KEY } : {}),
      ...(process.env.DESMOS_BROWSER ? { DESMOS_BROWSER: process.env.DESMOS_BROWSER } : {}),
    };
    const connect = async () => {
      const client = new Client(
        { name: 'desmos-live', version: '1.0.0' },
        { versionNegotiation: { mode: 'auto' } },
      );
      await client.connect(
        new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp'], env }),
      );
      return client;
    };
    const clients: Client[] = [];
    const daemonPid = () => {
      const output = execFileSync(process.execPath, [cli, 'status'], {
        env,
        encoding: 'utf8',
        timeout: 10000,
      }).trim();
      if (output === 'Workspace stopped') return undefined;
      let status: unknown;
      try {
        status = JSON.parse(output);
      } catch {
        assert.fail(`Unexpected status output: ${output.slice(0, 200)}`);
      }
      assert(
        typeof status === 'object' &&
          status !== null &&
          'status' in status &&
          status.status === 'ok' &&
          'pid' in status &&
          typeof status.pid === 'number' &&
          Number.isSafeInteger(status.pid) &&
          status.pid > 0 &&
          status.pid !== process.pid,
        `Unexpected daemon status: ${output.slice(0, 200)}`,
      );
      return status.pid;
    };
    const stop = async () => {
      await Promise.all(clients.splice(0).map((c) => c.close()));
      const pid = daemonPid();
      if (pid === undefined) return;
      execFileSync(process.execPath, [cli, 'stop'], { env, timeout: 10000 });
      await waitForExit(pid);
    };
    t.after(async () => {
      await stop();
      await removeWorkspace(dir);
    });
    const [first, second] = await Promise.all([connect(), connect()]);
    clients.push(first, second);
    const invoke = async (client: Client, name: string, args: Args = {}, expectError = false) => {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(
        Boolean(result.isError),
        expectError,
        name + ' ' + JSON.stringify(result.structuredContent ?? result.content).slice(-700),
      );
      assert(result.structuredContent);
      return result.structuredContent as Args;
    };
    for (const slug of ['agent-guide', 'tool-reference']) {
      const guide = await first.readResource({ uri: 'desmos://documentation/' + slug });
      const block = guide.contents[0];
      assert(
        'text' in block && block.text.includes('delete_graph') && block.text.includes('batch_mutate'),
      );
    }
    const created = await invoke(first, 'create_session', { title: 'Live quadratic' });
    const graphId = String(created.graphId);
    const call = (name: string, args: Args = {}, error = false) =>
      invoke(second, name, { graphId, ...args }, error);
    assert.equal((await call('get_graph')).live, false);
    const ops = [
      { op: 'set_expression', id: 'a', latex: 'a=1', sliderBounds: { min: '-5', max: '5', step: '1' } },
      { op: 'set_expression', id: 'b', latex: 'b=2' },
      { op: 'set_expression', id: 'curve', latex: 'y=ax^2+b', dependencies: ['a', 'b'] },
      { op: 'set_viewport', bounds: { left: -5, right: 5, bottom: -2, top: 20 } },
    ];
    const applied = await invoke(first, 'batch_mutate', {
      graph_id: graphId,
      expected_revision: 0,
      operations: ops,
      idempotencyKey: 'first',
    });
    assert.equal(applied.kind, 'headless');
    assert.equal(applied.revision, 1);
    assert.equal((await call('evaluate_math', { latex: 'a+b' })).value, 3);
    assert.deepEqual((await call('evaluate_expression', { latex: '[a,b,3]' })).value, [1, 2, 3]);
    assert.equal(
      (await call('set_slider', { expressionId: 'a', value: 2, expectedRevision: 1 })).revision,
      2,
    );
    const bad = await call(
      'batch_mutate',
      { expectedRevision: 2, operations: [{ op: 'set_expression', id: 'invalid', latex: 'y=+' }] },
      true,
    );
    assert.equal(bad.status, 'rolled_back');
    assert.equal(bad.revision, 2);
    const current = GraphSpec.parse((await call('get_graph')).spec);
    assert.equal(current.expressions.length, 3);
    const curve = current.expressions.find((e) => e.id === 'curve');
    assert(curve?.type === 'expression');
    assert.deepEqual(curve.dependencies, ['a', 'b']);
    assert.equal((await call('evaluate_math', { latex: 'a+b' })).value, 4);
    const snap = await call('save_graph', { label: 'Baseline' });
    const screenshot = await first.callTool({
      name: 'capture_screenshot',
      arguments: { graphId, width: 480, height: 320, targetPixelRatio: 1 },
    });
    const png = screenshot.content.find((c) => c.type === 'image');
    assert(png?.type === 'image' && png.mimeType === 'image/png');
    const bytes = Buffer.from(png.data, 'base64');
    assert.equal(bytes.readUInt32BE(16), 480);
    assert.equal(bytes.readUInt32BE(20), 320);
    const b = await browser();
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      const errors: string[] = [];
      page.on('pageerror', (err) => errors.push(err.message));
      await page.goto(String(created.url));
      await page.locator('[data-ready=true]').waitFor({ timeout: 20000 });
      assert.equal((await call('get_graph')).kind, 'web-app');
      const slider = page.getByRole('slider').first();
      await slider.waitFor({ timeout: 5000 });
      await slider.press('ArrowLeft');
      await waitForChange(
        async () => Number((await call('get_graph')).revision) > 2,
        'The manual edit did not sync',
      );
      const edited = await call('get_graph');
      assert(Number(edited.revision) > 2, 'A manual slider edit must advance the revision');
      assert.equal((await call('evaluate_math', { latex: 'a' })).value, 1);
      assert.equal(
        (await call('set_slider', { expressionId: 'a', value: 3, expectedRevision: 2 }, true)).code,
        'REVISION_CONFLICT',
      );
      await page.getByRole('button', { name: 'Undo', exact: true }).first().click();
      await waitForChange(
        async () => Number((await call('get_graph')).revision) > Number(edited.revision),
        'Undo did not commit',
      );
      assert.equal((await call('evaluate_math', { latex: 'a' })).value, 2);
      const loaded = await call('load_graph', {
        snapshotId: snap.snapshotId,
        expectedRevision: (await call('get_graph')).revision,
      });
      assert.equal(loaded.status, 'applied');
      const exported = await call('export_graph');
      const imported = await invoke(first, 'import_graph', { document: exported.document });
      assert.notEqual(imported.graphId, graphId);
      const controlled = await invoke(first, 'create_session', {
        title: 'Host controls',
        expressions: [
          { type: 'folder', id: 'controls', title: 'Controls' },
          {
            type: 'expression',
            folderId: 'controls',
            id: 'a',
            latex: 'a=2',
            sliderBounds: { min: '0', max: '5', step: '1' },
          },
          {
            type: 'expression',
            id: 'point',
            latex: '(0,0)',
            pointSize: 16,
            dragMode: 'NONE',
            clickableInfo: { enabled: true, latex: 'a\\to 0' },
          },
        ],
      });
      await page.goto(String(controlled.url));
      await page.locator('[data-ready=true]').waitFor({ timeout: 20000 });
      const paper = await page
        .locator('canvas')
        .evaluateAll(
          (nodes) => nodes.map((n) => n.getBoundingClientRect()).sort((a, b) => b.width - a.width)[0],
        );
      await page.mouse.click(paper.x + paper.width / 2, paper.y + paper.height / 2);
      const controls = { graphId: controlled.graphId };
      await waitForChange(
        async () => Number((await invoke(first, 'get_graph', controls)).revision) > 0,
        'The point action did not sync',
      );
      assert.equal((await invoke(first, 'evaluate_math', { ...controls, latex: 'a' })).value, 0);
      const click = await invoke(first, 'get_graph', controls);
      assert.equal(GraphSpec.parse(click.spec).expressions[0].type, 'folder');
      await invoke(first, 'update_expression', {
        ...controls,
        expectedRevision: click.revision,
        expressionId: 'a',
        patch: { animationMode: 'PLAY_ONCE', animationSpeed: 6, playing: true },
      });
      await waitForChange(async () => {
        const expr = GraphSpec.parse((await invoke(first, 'get_graph', controls)).spec).expressions.find(
          (e) => e.id === 'a',
        );
        return expr?.type === 'expression' && expr.playing === false;
      }, 'The slider did not finish playing');
      const sliderState = GraphSpec.parse(
        (await invoke(first, 'get_graph', controls)).spec,
      ).expressions.find((e) => e.id === 'a');
      assert(sliderState?.type === 'expression' && sliderState.folderId === 'controls');
      assert.equal(sliderState.playing, false);
      assert.equal(sliderState.latex, 'a=5');
      assert.equal((await invoke(first, 'evaluate_math', { ...controls, latex: 'a' })).value, 5);
      const summary = await first.readResource({
        uri: 'desmos://session/' + controlled.graphId + '/summary',
      });
      assert('text' in summary.contents[0] && summary.contents[0].text.includes('a=5'));
      await t.test(
        'saved graph deletion targets one ID and supports cancellation on mobile',
        async () => {
          const home = await b.newPage({ viewport: { width: 390, height: 844 } });
          await home.goto(new URL('/', String(imported.url)).href);
          const trash = home.getByRole('button', {
            name: 'Delete Live quadratic (' + String(imported.graphId).slice(0, 12) + ')',
            exact: true,
          });
          const dialog = home.getByRole('alertdialog');
          await trash.click({ timeout: 5000 });
          assert((await dialog.innerText()).includes(String(imported.graphId).slice(0, 12)));
          assert.equal(await home.locator(':focus').innerText(), 'Cancel');
          await home.keyboard.press('Escape');
          assert(!(await dialog.isVisible()));
          assert.equal((await invoke(first, 'get_graph', { graphId: imported.graphId })).revision, 0);
          await trash.click();
          await dialog.getByRole('button', { name: 'Delete graph', exact: true }).click();
          await trash.waitFor({ state: 'detached', timeout: 5000 });
          assert.equal(
            (await invoke(first, 'get_graph', { graphId: imported.graphId }, true)).code,
            'GRAPH_NOT_FOUND',
          );
          assert.equal((await call('get_graph')).title, 'Live quadratic');
          assert.equal(await home.evaluate(() => document.body.scrollWidth <= window.innerWidth), true);
          await home.close();
        },
      );
      await t.test('deleting the open graph from its sidebar disposes the calculator', async () => {
        await sleep(1200); // Allow the final animation checkpoint to reach the sidebar.
        await page.getByRole('button', { name: 'Show sessions sidebar' }).click({ timeout: 5000 });
        const trash = page.getByRole('button', { name: /^Delete Host controls \(/ });
        await trash.click({ timeout: 5000 });
        await page
          .getByRole('alertdialog')
          .getByRole('button', { name: 'Delete graph', exact: true })
          .click();
        await page.waitForURL((url) => url.pathname === '/', { timeout: 6000 });
        assert.equal((await invoke(first, 'get_graph', controls, true)).code, 'GRAPH_NOT_FOUND');
        await page.getByText('Live quadratic', { exact: true }).waitFor({ timeout: 5000 });
      });
      assert.deepEqual(errors, []);
    } finally {
      await b.close();
    }
    await stop();
    const restarted = await connect();
    clients.push(restarted);
    assert.equal((await invoke(restarted, 'get_graph', { graphId })).live, false);
    assert.equal((await invoke(restarted, 'evaluate_expression', { graphId, latex: 'a+b' })).value, 4);
    await t.test('confirmed deletion via stdio releases the last headless page', async () => {
      const current = await invoke(restarted, 'get_graph', { graphId });
      assert.equal(current.kind, 'headless');
      const args = { graphId, expectedRevision: current.revision, confirm: true };
      const removed = await invoke(restarted, 'delete_graph', args);
      assert.equal(removed.deleted, true);
      assert.equal(removed.cleanupPending, false);
      assert.equal((await invoke(restarted, 'delete_graph', args, true)).code, 'GRAPH_NOT_FOUND');
    });
    await t.test('agent guide examples execute against real Desmos', async () => {
      const { contents } = await restarted.readResource({ uri: 'desmos://documentation/agent-guide' });
      const guide = contents[0];
      assert('text' in guide);
      const [quadratic, batch, projectile] = Array.from(
        guide.text.matchAll(/```json\s+([\s\S]*?)```/g),
        (m) => JSON.parse(m[1]) as Args,
      );
      const graph = await invoke(restarted, 'create_graph', quadratic);
      await invoke(restarted, 'batch_mutate', {
        ...batch,
        graphId: graph.graphId,
        expectedRevision: graph.revision,
      });
      assert.equal(
        (await invoke(restarted, 'evaluate_expression', { graphId: graph.graphId, latex: '2a^{2}' }))
          .value,
        8,
      );
      const launch = await invoke(restarted, 'create_graph', projectile);
      const checks = Array.from(guide.text.matchAll(/\| `("[^"]+")` \| (\d+\.\d+) /g));
      assert.equal(checks.length, 3);
      for (const [, latex, expected] of checks) {
        const { value } = await invoke(restarted, 'evaluate_math', {
          graphId: launch.graphId,
          latex: JSON.parse(latex),
        });
        assert.equal(Number(value).toFixed(4), expected);
      }
      for (const { graphId } of [graph, launch]) {
        const { revision } = await invoke(restarted, 'get_graph', { graphId });
        await invoke(restarted, 'delete_graph', { graphId, expectedRevision: revision, confirm: true });
      }
    });
    const templates = await restarted.readResource({ uri: 'desmos://examples/simulations' });
    const content = templates.contents[0];
    assert('text' in content);
    const { examples } = JSON.parse(content.text) as {
      examples: { id: string; createGraphArgs: Args; verificationChecks: string[] }[];
    };
    for (const ex of examples) {
      await t.test('MCP example ' + ex.id, async () => {
        const { graphId } = await invoke(restarted, 'create_graph', ex.createGraphArgs);
        const validate = await invoke(restarted, 'validate_graph', { graphId });
        assert.deepEqual(validate.diagnostics, []);
        const value = async (latex: string) =>
          (await invoke(restarted, 'evaluate_math', { graphId, latex })).value;
        for (const latex of ex.verificationChecks)
          assert.equal(typeof (await value(latex)), 'number', latex);
        if (ex.id === 'projectile_motion' || ex.id === 'gradient_descent') {
          const ticker = { ...(ex.createGraphArgs.ticker as Args), playing: true };
          await invoke(restarted, 'configure_ticker', {
            graphId,
            ticker,
            expectedRevision: validate.revision,
          });
          await sleep(720);
          const x = Number(await value(ex.id === 'projectile_motion' ? 't_{0}' : 'x_{0}'));
          assert(ex.id === 'projectile_motion' ? x > 0 : x > 0 && x < 3);
        }
      });
    }
  },
);
