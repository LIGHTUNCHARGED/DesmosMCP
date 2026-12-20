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

const PAIR_TIMEOUT_MS = 10_000;
const API_TIMEOUT_MS = 30_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;

async function post(path: string, body: object, timeoutMs = API_TIMEOUT_MS, signal?: AbortSignal) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) controller.abort();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Desmos-Workspace': '1' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    let result: Record<string, unknown>;
    try {
      result = (await response.json()) as Record<string, unknown>;
    } catch {
      throw new Fault(
        'REQUEST_FAILED',
        response.ok ? 'Invalid response from daemon' : `Request failed (${response.status})`,
      );
    }
    if (!response.ok || result.status === 'error' || result.status === 'rolled_back')
      throw new Fault(
        String(result.code ?? 'REQUEST_FAILED'),
        String(result.message ?? 'Request failed'),
      );
    return result;
  } catch (err) {
    if (err instanceof Fault) throw err;
    if (controller.signal.aborted) {
      throw new Fault('BRIDGE_TIMEOUT', signal?.aborted ? 'Request cancelled' : 'Request timed out');
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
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
  const lifecycle = new AbortController();
  let calc: Calculator | undefined;
  let socket: WebSocket | undefined;
  let heartbeat: number | undefined,
    debounce: number | undefined,
    retry: number | undefined,
    handshakeTimer: number | undefined;
  let closed = false,
    connecting = false,
    hydrated = false,
    dirty = false,
    unconfirmed = false,
    sentRecovery = false,
    retryOnClose = false,
    sequence = 0,
    helloRecoverySeq = 0,
    epoch = '',
    attempt = 0;
  let last: Frame | undefined;
  let opChain: Promise<void> = Promise.resolve();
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
  function clearHandshake() {
    window.clearTimeout(handshakeTimer);
    handshakeTimer = undefined;
  }
  function promoteAnimation() {
    if (animationTimer !== undefined) {
      clearAnimation();
      dirty = true;
      sequence++;
    }
  }
  const changed = (animation = false) => {
    if (!last || closed) return;
    if (animation) {
      if (!hydrated) return;
      // Sample on any read, but allocate a durable checkpoint only periodically.
      animationTimer ??= window.setTimeout(() => changed(), 1500);
      return;
    }
    clearAnimation();
    dirty = true;
    sequence++;
    if (hydrated && debounce === undefined)
      debounce = window.setTimeout(() => {
        debounce = undefined;
        if (hydrated && dirty) {
          try {
            send({ type: 'event.stateChanged', eventSequence: sequence, baseRevision: view.revision });
          } catch {
            // Reconnect recovery will preserve dirty edits.
          }
        }
      }, 300);
  };
  const state = (frame: Frame): Reply => ({
    kind: 'state',
    frame: Frame.parse(frame),
    eventSequence: sequence,
  });
  async function handle(cmd: Command, isCurrent: () => boolean): Promise<Reply> {
    if (!calc) throw new Fault('SESSION_NOT_READY', 'Calculator is not initialized');
    if (cmd.method === 'hydrate') {
      if ((dirty || unconfirmed) && (!sentRecovery || sequence !== helloRecoverySeq)) {
        if (isCurrent()) retryOnClose = true;
        throw new Fault(
          'REVISION_CONFLICT',
          'Local edits occurred during reconnect; retrying to preserve them.',
        );
      }
      const seqBefore = sequence;
      const frame = await calc.restore(cmd.spec, cmd.nativeState);
      if (sequence !== seqBefore) {
        dirty = true;
        unconfirmed = true;
        if (isCurrent()) retryOnClose = true;
        throw new Fault('EXECUTION_UNCERTAIN', 'Manual change during reconnect restore');
      }
      if (!isCurrent()) throw new Fault('DISCONNECTED', 'Connection changed during hydrate');
      clearAnimation();
      window.clearTimeout(debounce);
      debounce = undefined;
      last = frame;
      dirty = false;
      unconfirmed = false;
      hydrated = true;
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
    const seqBefore = sequence;
    clearAnimation();
    unconfirmed = true;
    let rollingBack = false;
    try {
      const next =
        cmd.method === 'restore'
          ? await calc.restore(cmd.spec, cmd.nativeState)
          : await calc.apply(cmd.spec, cmd.operations);
      if (dirty || sequence !== seqBefore)
        throw new Fault('EXECUTION_UNCERTAIN', 'Edits overlapped execution');
      if (
        cmd.method === 'apply' &&
        cmd.strict &&
        errors(next.analysis).some(
          (e) => !before.analysis[e.id]?.isError || before.analysis[e.id].errorMessage !== e.message,
        )
      ) {
        rollingBack = true;
        const restored = await calc.restore(before.spec, before.nativeState);
        if (dirty || sequence !== seqBefore)
          throw new Fault('EXECUTION_UNCERTAIN', 'Manual change during rollback');
        last = restored;
        unconfirmed = false;
        return {
          kind: 'state',
          frame: Frame.parse(last),
          eventSequence: sequence,
          rejected: next.analysis,
        };
      }
      last = next;
      return state(last);
    } catch (err) {
      if (dirty || sequence !== seqBefore)
        throw new Fault('EXECUTION_UNCERTAIN', 'Manual change during a mutation');
      if (rollingBack) throw new Fault('EXECUTION_UNCERTAIN', 'Could not restore the previous state');
      let restored: Frame;
      try {
        restored = await calc.restore(before.spec, before.nativeState);
      } catch {
        throw new Fault(
          'EXECUTION_UNCERTAIN',
          dirty || sequence !== seqBefore
            ? 'Manual change during rollback'
            : 'Could not restore the previous state',
        );
      }
      if (dirty || sequence !== seqBefore)
        throw new Fault('EXECUTION_UNCERTAIN', 'Manual change during rollback');
      last = restored;
      unconfirmed = false;
      throw err;
    }
  }
  function destroy() {
    if (closed) return;
    closed = true;
    hydrated = false;
    lifecycle.abort();
    clearAnimation();
    clearHandshake();
    window.clearTimeout(debounce);
    debounce = undefined;
    window.clearTimeout(retry);
    retry = undefined;
    window.clearInterval(heartbeat);
    heartbeat = undefined;
    const ws = socket;
    socket = undefined;
    ws?.close();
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
    hydrated = false;
    sentRecovery = false;
    retryOnClose = false;
    promoteAnimation();
    clearHandshake();
    window.clearInterval(heartbeat);
    heartbeat = undefined;
    window.clearTimeout(debounce);
    debounce = undefined;
    window.clearTimeout(retry);
    retry = undefined;
    if (closed) return;
    update({ ready: false, status: 'Disconnected', error: message });
    if (reconnect && !headless)
      retry = window.setTimeout(
        () => {
          retry = undefined;
          void connect().catch(() => disconnected('Waiting for daemon', true));
        },
        Math.min(8000, 500 * 2 ** attempt++),
      );
  }
  async function connect() {
    if (closed || connecting) return;
    window.clearTimeout(retry);
    retry = undefined;
    connecting = true;
    try {
      let config;
      try {
        config = await post('/pair', { graphId, headless }, PAIR_TIMEOUT_MS, lifecycle.signal);
      } catch (error) {
        if (error instanceof Fault && error.code === 'GRAPH_NOT_FOUND') return deleted(error.code);
        throw error;
      }
      if (closed) return;
      if (!calc) calc = await createCalculator(element, String(config.apiKey), changed);
      if (closed) {
        calc.destroy();
        return;
      }
      const activeCalc = calc;
      epoch = crypto.randomUUID();
      hydrated = false;
      sentRecovery = false;
      retryOnClose = false;
      helloRecoverySeq = sequence;
      const ws = (socket = new WebSocket(
        'ws://' + location.host + '/ws?session=' + graphId + '&token=' + String(config.token),
      ));
      handshakeTimer = window.setTimeout(() => {
        if (ws !== socket || closed) return;
        socket = undefined;
        try {
          ws.close();
        } catch {
          // Ignore close error on timed-out socket.
        }
        disconnected('Timed out waiting for daemon handshake', true);
      }, HANDSHAKE_TIMEOUT_MS);
      ws.onopen = () => {
        if (ws !== socket || closed) return;
        try {
          promoteAnimation();
          let recovery: Frame | undefined;
          if ((dirty || unconfirmed) && last) {
            recovery = Frame.parse(activeCalc.read());
            if (recovery.spec.id !== graphId)
              throw new Fault('INVALID_INPUT', 'Recovery graph mismatch');
            sentRecovery = true;
          }
          helloRecoverySeq = sequence;
          send({
            type: 'adapter.hello',
            calculatorId,
            kind: headless ? 'headless' : 'web-app',
            calculatorType: '2d',
            capabilities,
            ...(recovery ? { recovery } : {}),
          });
          window.clearInterval(heartbeat);
          heartbeat = window.setInterval(() => {
            if (ws === socket && !closed) {
              try {
                send({ type: 'event.heartbeat' });
              } catch {
                // Socket may be closing.
              }
            }
          }, 10000);
        } catch (err) {
          if (ws !== socket || closed) return;
          socket = undefined;
          try {
            ws.close();
          } catch {
            // Ignore close error after failed hello.
          }
          const oversized = err instanceof Fault && err.code === 'INVALID_INPUT';
          disconnected(
            err instanceof Error ? err.message : 'Could not capture recovery state',
            !oversized,
          );
        }
      };
      ws.onclose = (e) => {
        if (ws !== socket) return;
        socket = undefined;
        if (['GRAPH_DELETED', 'GRAPH_DELETED_PENDING', 'GRAPH_NOT_FOUND'].includes(e.reason))
          return deleted(e.reason);
        const shouldRetry =
          e.code !== 4002 && (retryOnClose || e.code !== 4001 || e.reason === 'Execution uncertain');
        disconnected(
          e.reason === 'GRAPH_BUSY'
            ? 'This graph is already open in another tab.'
            : e.reason || 'Connection lost',
          shouldRetry,
        );
      };
      ws.onmessage = (e) => {
        if (ws !== socket || closed) return;
        let msg: ReturnType<typeof Outgoing.parse>;
        try {
          msg = Outgoing.parse(JSON.parse(e.data));
        } catch {
          ws.close(4002);
          return;
        }
        if (msg.epoch !== epoch || msg.sessionId !== graphId) {
          ws.close(4002);
          return;
        }
        if (msg.type === 'graph.committed') {
          clearHandshake();
          if (msg.status !== 'error' && msg.eventSequence === sequence) {
            dirty = false;
            unconfirmed = false;
          }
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
        if (msg.params.method === 'hydrate') clearHandshake();
        const isCurrent = () => ws === socket && !closed;
        const task = async () => {
          if (!isCurrent()) return;
          const reply = (result: Reply) => {
            if (!isCurrent()) return;
            try {
              send({ type: 'response', requestId: msg.requestId, result });
            } catch (sendErr) {
              const message =
                sendErr instanceof Error ? sendErr.message.slice(0, 500) : 'Response could not be sent';
              const code = sendErr instanceof Fault ? sendErr.code : 'INVALID_INPUT';
              try {
                send({
                  type: 'response',
                  requestId: msg.requestId,
                  result: { kind: 'failure', code, message },
                });
              } catch {
                // Socket closed or could not transmit fallback failure.
              }
            }
          };
          try {
            reply(await handle(msg.params, isCurrent));
          } catch (err) {
            const message = err instanceof Error ? err.message.slice(0, 500) : 'Calculator error';
            const code =
              err instanceof Fault
                ? err.code
                : typeof err === 'object' && err && 'code' in err
                  ? String(err.code)
                  : 'INVALID_INPUT';
            reply({ kind: 'failure', code, message });
            if (msg.params.method === 'hydrate' && isCurrent()) update({ error: message });
          }
        };
        opChain = opChain.then(task, task);
      };
    } finally {
      connecting = false;
    }
  }
  update({});
  try {
    await connect();
  } catch (err) {
    disconnected(err instanceof Error ? err.message : 'Could not open calculator', false);
  }
  return { destroy };
}
