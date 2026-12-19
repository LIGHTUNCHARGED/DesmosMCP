import { createCalculator, type Calculator } from './calculator.js';
import type { Ticker } from '../src/domain.js';
import {
  capabilities,
  Command,
  errors,
  Fault,
  Frame,
  MAX_BYTES,
  Outgoing,
  Reply,
  VERSION,
} from '../src/protocol.js';

export type Summary = { graphId: string; title: string; revision: number; live: boolean };
export type View = {
  status: string;
  revision: number;
  graphId: string;
  title: string;
  paused: boolean;
  ready: boolean;
  ticker?: Ticker;
  error?: string;
  activity: { at: string; action: string; status: string; actor: string }[];
};

async function post(path: string, body: object) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Desmos-Workspace': '1' },
    body: JSON.stringify(body),
  });
  const result = (await response.json()) as Record<string, unknown>;
  if (!response.ok || result.status === 'error' || result.status === 'rolled_back')
    throw new Fault(String(result.code ?? 'REQUEST_FAILED'), String(result.message ?? 'Request failed'));
  return result;
}
export function call(name: string, args: Record<string, unknown> = {}) {
  return post('/api', { name, args });
}

export async function mount(element: HTMLElement, onChange: (view: View) => void) {
  const graphId = location.pathname.split('/').at(-1)!;
  const headless = location.hash === '#headless';
  const calculatorId = crypto.randomUUID();
  let view: View = {
    status: 'Connecting',
    revision: 0,
    graphId,
    title: 'Loading…',
    paused: false,
    ready: false,
    activity: [],
  };
  const update = (changes: Partial<View>) => {
    view = { ...view, ...changes };
    onChange(view);
    element.dataset.ready = String(view.ready);
  };
  let calc: Calculator;
  let socket: WebSocket | undefined;
  let heartbeat: number | undefined, debounce: number | undefined, retry: number | undefined;
  let closed = false,
    dirty = false,
    unconfirmed = false,
    sequence = 0,
    epoch = '',
    attempt = 0;
  let last: Frame | undefined;
  const send = (message: object) => {
    if (socket?.readyState !== WebSocket.OPEN) return;
    const json = JSON.stringify({ protocolVersion: VERSION, epoch, sessionId: graphId, ...message });
    if (new Blob([json]).size > MAX_BYTES)
      throw new Fault('INVALID_INPUT', 'Graph or image exceeds 10 MB');
    socket.send(json);
  };
  let animationTimer: number | undefined;
  function clearAnimation() {
    window.clearTimeout(animationTimer);
    animationTimer = undefined;
  }
  const changed = (animation = false) => {
    if (!last || closed) return;
    if (animation) {
      // Sample on any read, but allocate a durable checkpoint only periodically.
      animationTimer ??= window.setTimeout(() => changed(), 1500);
      return;
    }
    clearAnimation();
    dirty = true;
    sequence++;
    if (debounce === undefined)
      debounce = window.setTimeout(() => {
        debounce = undefined;
        if (dirty)
          send({ type: 'event.stateChanged', eventSequence: sequence, baseRevision: view.revision });
      }, 300);
  };
  const state = (frame: Frame): Reply => ({
    kind: 'state',
    frame: Frame.parse(frame),
    eventSequence: sequence,
  });
  async function handle(cmd: Command): Promise<Reply> {
    if (cmd.method === 'hydrate') {
      const frame = await calc.restore(cmd.spec, cmd.nativeState);
      last = frame;
      dirty = false;
      unconfirmed = false;
      update({ revision: cmd.revision, title: frame.spec.title, ticker: frame.spec.ticker });
      return state(frame);
    }
    if (cmd.method === 'read') {
      if (!dirty && animationTimer === undefined) return { kind: 'unchanged', eventSequence: sequence };
      last = calc.read();
      return state(last);
    }
    if (dirty || cmd.baseRevision !== view.revision || cmd.eventSequence !== sequence)
      throw new Fault('REVISION_CONFLICT', 'The calculator changed. Refresh the graph.');
    if (cmd.method === 'evaluate') return { kind: 'evaluation', value: await calc.evaluate(cmd.latex) };
    if (cmd.method === 'screenshot') return { kind: 'image', data: await calc.screenshot(cmd.options) };
    const before = calc.read();
    clearAnimation();
    unconfirmed = true;
    try {
      const next =
        cmd.method === 'restore'
          ? await calc.restore(cmd.spec, cmd.nativeState)
          : await calc.apply(cmd.spec, cmd.operations);
      if (dirty) throw new Fault('EXECUTION_UNCERTAIN', 'Edits overlapped execution');
      if (
        cmd.method === 'apply' &&
        cmd.strict &&
        errors(next.analysis).some(
          (e) => !before.analysis[e.id]?.isError || before.analysis[e.id].errorMessage !== e.message,
        )
      ) {
        last = await calc.restore(before.spec, before.nativeState);
        return { kind: 'state', frame: last, eventSequence: sequence, rejected: next.analysis };
      }
      last = next;
      return state(last);
    } catch (err) {
      if (dirty) throw new Fault('EXECUTION_UNCERTAIN', 'Manual change during a mutation');
      try {
        last = await calc.restore(before.spec, before.nativeState);
        unconfirmed = false;
      } catch {
        throw new Fault('EXECUTION_UNCERTAIN', 'Could not restore the previous state');
      }
      throw err;
    }
  }
  function destroy() {
    if (closed) return;
    closed = true;
    clearAnimation();
    window.clearTimeout(debounce);
    window.clearTimeout(retry);
    window.clearInterval(heartbeat);
    socket?.close();
    calc?.destroy();
  }
  function deleted(reason: string) {
    if (closed) return;
    destroy();
    if (!headless)
      location.replace(
        reason === 'GRAPH_NOT_FOUND'
          ? '/'
          : reason === 'GRAPH_DELETED_PENDING'
            ? '/#cleanup-pending'
            : '/#deleted',
      );
  }
  function disconnected(message: string, reconnect: boolean) {
    window.clearInterval(heartbeat);
    if (closed) return;
    update({ ready: false, status: 'Disconnected', error: message });
    if (reconnect && !headless)
      retry = window.setTimeout(
        () => {
          void connect().catch(() => disconnected('Waiting for daemon', true));
        },
        Math.min(8000, 500 * 2 ** attempt++),
      );
  }
  async function connect() {
    let config;
    try {
      config = await post('/pair', { graphId, headless });
    } catch (error) {
      if (error instanceof Fault && error.code === 'GRAPH_NOT_FOUND') return deleted(error.code);
      throw error;
    }
    if (!calc) calc = await createCalculator(element, String(config.apiKey), changed);
    if (closed) {
      calc.destroy();
      return;
    }
    epoch = crypto.randomUUID();
    const ws = (socket = new WebSocket(
      'ws://' + location.host + '/ws?session=' + graphId + '&token=' + String(config.token),
    ));
    ws.onopen = () => {
      send({
        type: 'adapter.hello',
        calculatorId,
        kind: headless ? 'headless' : 'web-app',
        calculatorType: '2d',
        capabilities,
        ...((dirty || unconfirmed || animationTimer !== undefined) && last
          ? { recovery: calc.read() }
          : {}),
      });
      heartbeat = window.setInterval(() => send({ type: 'event.heartbeat' }), 10000);
    };
    ws.onclose = (e) => {
      if (['GRAPH_DELETED', 'GRAPH_DELETED_PENDING', 'GRAPH_NOT_FOUND'].includes(e.reason))
        return deleted(e.reason);
      disconnected(
        e.reason === 'GRAPH_BUSY'
          ? 'This graph is already open in another tab.'
          : e.reason || 'Connection lost',
        e.code !== 4002 && (e.code !== 4001 || e.reason === 'Execution uncertain'),
      );
    };
    ws.onmessage = async (e) => {
      const msg = Outgoing.parse(JSON.parse(e.data));
      if (msg.epoch !== epoch || msg.sessionId !== graphId) {
        ws.close(4002);
        return;
      }
      if (msg.type === 'graph.committed') {
        if (msg.eventSequence === sequence) dirty = false;
        if (msg.status !== 'error') unconfirmed = false;
        attempt = 0;
        const { action, actor, status } = msg;
        update({
          ready: true,
          status: 'Live',
          revision: msg.revision,
          paused: msg.paused,
          title: last?.spec.title ?? view.title,
          ticker: last?.spec.ticker,
          error: undefined,
          activity: [
            ...view.activity.slice(-99),
            { action, actor, status, at: new Date().toISOString() },
          ],
        });
        return;
      }
      const reply = (result: Reply) => {
        if (ws === socket) send({ type: 'response', requestId: msg.requestId, result });
      };
      try {
        reply(await handle(msg.params));
      } catch (err) {
        const message = err instanceof Error ? err.message.slice(0, 500) : 'Calculator error';
        const code =
          err instanceof Fault
            ? err.code
            : typeof err === 'object' && err && 'code' in err
              ? String(err.code)
              : 'INVALID_INPUT';
        reply({ kind: 'failure', code, message });
        if (msg.params.method === 'hydrate') update({ error: message });
      }
    };
  }
  update({});
  try {
    await connect();
  } catch (err) {
    disconnected(err instanceof Error ? err.message : 'Could not open calculator', false);
  }
  return { destroy };
}
