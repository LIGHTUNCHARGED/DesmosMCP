import type { IncomingMessage, ServerResponse } from 'node:http';
import { createMcpHandler, isJsonContentType, type McpHttpHandler } from '@modelcontextprotocol/server';

import { MAX_BYTES } from './protocol.js';
import { createMCPServer } from './server.js';
import type { Dispatch } from './tools.js';

export type ToolScope = 'graphs:read' | 'graphs:write' | 'graphs:delete';

export type McpActivity = { method: string; tool?: string };

/** Maximum encoded HTTP POST request body accepted by handleMcp (10 MiB, matching protocol MAX_BYTES). */
export const MAX_REQUEST_BYTES = MAX_BYTES;

const MAX_URL_LENGTH = 2048;
const LINGERING_CLOSE_MS = 500;
const LINGERING_DRAIN_BYTES = 16 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const DIGITS_RE = /^\d+$/;

const UNIQUE_HEADERS = new Set([
  'host',
  'origin',
  'content-length',
  'transfer-encoding',
  'content-type',
  'mcp-protocol-version',
  'mcp-method',
  'mcp-name',
  'mcp-session-id',
]);

// Strip hop-by-hop headers plus credentials (auth is already enforced by the caller).
const STRIPPED_REQUEST_HEADERS = new Set([
  'authorization',
  'cookie',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'expect',
  'content-length',
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
]);

const FETCH_METHODS = new Set(['GET', 'POST', 'DELETE', 'PUT', 'PATCH', 'OPTIONS']);

const MCP_METHODS: ReadonlySet<string> = new Set([
  'initialize',
  'ping',
  'notifications/initialized',
  'notifications/cancelled',
  'notifications/progress',
  'tools/list',
  'tools/call',
  'resources/list',
  'resources/read',
  'resources/templates/list',
  'prompts/list',
  'prompts/get',
  'completion/complete',
]);

// Explicit default-deny classification for all 36 registered tool names and aliases.
const TOOL_SCOPES: ReadonlyMap<string, ToolScope> = new Map<string, ToolScope>([
  // graphs:read (13)
  ['list_graphs', 'graphs:read'],
  ['get_graph', 'graphs:read'],
  ['open_graph', 'graphs:read'],
  ['get_graph_state', 'graphs:read'],
  ['get_graph_summary', 'graphs:read'],
  ['validate_graph', 'graphs:read'],
  ['list_revisions', 'graphs:read'],
  ['export_graph', 'graphs:read'],
  ['evaluate_expression', 'graphs:read'],
  ['evaluate_math', 'graphs:read'],
  ['get_screenshot', 'graphs:read'],
  ['capture_screenshot', 'graphs:read'],
  ['list_snapshots', 'graphs:read'],

  // graphs:write (22)
  ['create_graph', 'graphs:write'],
  ['create_session', 'graphs:write'],
  ['save_graph', 'graphs:write'],
  ['save_snapshot', 'graphs:write'],
  ['import_graph', 'graphs:write'],
  ['undo_graph', 'graphs:write'],
  ['redo_graph', 'graphs:write'],
  ['restore_revision', 'graphs:write'],
  ['load_graph', 'graphs:write'],
  ['restore_snapshot', 'graphs:write'],
  ['batch_mutate', 'graphs:write'],
  ['apply_operations', 'graphs:write'],
  ['upsert_expressions', 'graphs:write'],
  ['delete_expressions', 'graphs:write'],
  ['add_expression', 'graphs:write'],
  ['update_expression', 'graphs:write'],
  ['remove_expression', 'graphs:write'],
  ['set_slider', 'graphs:write'],
  ['set_color', 'graphs:write'],
  ['set_viewport', 'graphs:write'],
  ['configure_ticker', 'graphs:write'],
  ['update_settings', 'graphs:write'],

  // graphs:delete (1)
  ['delete_graph', 'graphs:delete'],
]);

/**
 * Return the required OAuth scope for an MCP tool name or alias.
 * Defaults to undefined (deny) for any unclassified name.
 */
export function scopeFor(name: string): ToolScope | undefined {
  if (typeof name !== 'string') {
    return undefined;
  }
  return TOOL_SCOPES.get(name);
}

function extractMcpActivity(parsedBody: unknown): McpActivity | undefined {
  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
    return undefined;
  }
  const body = parsedBody as Record<string, unknown>;
  if (body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
    return undefined;
  }
  const method = MCP_METHODS.has(body.method) ? body.method : 'unknown';
  if (method !== 'tools/call') {
    return { method };
  }
  const params = body.params;
  const rawName =
    params && typeof params === 'object' && !Array.isArray(params)
      ? (params as Record<string, unknown>).name
      : undefined;
  const tool = typeof rawName === 'string' && scopeFor(rawName) !== undefined ? rawName : 'unknown';
  return { method, tool };
}

class HttpRequestError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly headers?: Record<string, string>,
  ) {
    super(message);
  }
}

class RequestAbortedError extends Error {
  constructor() {
    super('Request aborted');
  }
}

function hasDuplicateHeaders(req: IncomingMessage): boolean {
  const seen = new Set<string>();
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i].toLowerCase();
    if (!UNIQUE_HEADERS.has(name)) {
      continue;
    }
    if (seen.has(name)) {
      return true;
    }
    seen.add(name);
  }
  return false;
}

function safeRequestUrl(rawUrl: string | undefined): URL | null {
  if (
    !rawUrl ||
    !rawUrl.startsWith('/') ||
    rawUrl.startsWith('//') ||
    rawUrl.length > MAX_URL_LENGTH ||
    rawUrl.includes('\\') ||
    CONTROL_CHAR_RE.test(rawUrl)
  ) {
    return null;
  }
  try {
    return new URL(rawUrl, 'http://localhost');
  } catch {
    return null;
  }
}

function buildWebHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const rawName = req.rawHeaders[i];
    const lowerName = rawName.toLowerCase();
    if (lowerName.startsWith(':') || STRIPPED_REQUEST_HEADERS.has(lowerName)) {
      continue;
    }
    headers.append(rawName, req.rawHeaders[i + 1]);
  }
  return headers;
}

function finishWithLinger(
  req: IncomingMessage,
  res: ServerResponse,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted || req.complete || req.destroyed || res.destroyed || res.writableEnded) {
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let finished = false;
    let drained = 0;

    const timer = setTimeout(() => done(), LINGERING_CLOSE_MS);
    timer.unref();

    const done = () => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', done);
      req.off('close', done);
      req.off('error', done);
      res.off('close', done);
      res.off('error', done);
      signal.removeEventListener('abort', done);
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
      resolve();
    };

    const onData = (chunk: Buffer | string) => {
      drained += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
      if (drained >= LINGERING_DRAIN_BYTES) {
        done();
      }
    };

    req.on('data', onData);
    req.once('end', done);
    req.once('close', done);
    req.once('error', done);
    res.once('close', done);
    res.once('error', done);
    signal.addEventListener('abort', done, { once: true });
    req.resume();
  });
}

async function sendErrorResponse(
  res: ServerResponse,
  status: number,
  message: string,
  extraHeaders?: Record<string, string>,
  linger?: { req: IncomingMessage; signal: AbortSignal },
): Promise<void> {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const payload = Buffer.from(JSON.stringify({ error: message }));
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': payload.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    connection: 'close',
    ...extraHeaders,
  });
  if (linger && !linger.req.complete && !linger.signal.aborted && (status === 413 || status === 415)) {
    res.write(payload);
    await finishWithLinger(linger.req, res, linger.signal);
    return;
  }
  res.end(payload);
}

function sendMethodNotAllowed(res: ServerResponse): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res
    .writeHead(405, {
      allow: 'POST',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    .end();
}

function readBoundedBody(req: IncomingMessage, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  const lengthHeader = req.headers['content-length'];
  const encodingHeader = req.headers['transfer-encoding'];

  if (lengthHeader !== undefined && encodingHeader !== undefined) {
    throw new HttpRequestError(400, 'Conflicting length headers');
  }
  if (encodingHeader !== undefined && encodingHeader.trim().toLowerCase() !== 'chunked') {
    throw new HttpRequestError(400, 'Unsupported transfer encoding');
  }
  if (lengthHeader !== undefined) {
    const trimmed = lengthHeader.trim();
    if (!DIGITS_RE.test(trimmed)) {
      throw new HttpRequestError(400, 'Invalid content-length');
    }
    const declared = Number(trimmed);
    if (!Number.isSafeInteger(declared) || declared > maxBytes) {
      throw new HttpRequestError(
        413,
        `Payload Too Large: Request body must not exceed ${maxBytes} bytes`,
      );
    }
  }

  if (signal.aborted || (req.destroyed && !req.complete)) {
    throw new RequestAbortedError();
  }

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      signal.removeEventListener('abort', onAbort);
    };

    const fail = (err: Error, pauseStream = false) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (pauseStream) {
        req.pause();
      }
      reject(err);
    };

    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > maxBytes) {
        fail(
          new HttpRequestError(413, `Payload Too Large: Request body must not exceed ${maxBytes} bytes`),
          true,
        );
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, size));
    };

    const onError = (err: Error) => fail(err);
    const onAbort = () => fail(new RequestAbortedError(), true);

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    signal.addEventListener('abort', onAbort, { once: true });
    req.resume();
  });
}

function waitForDrainOrAbort(res: ServerResponse, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || res.destroyed || res.writableEnded) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onStop);
      res.off('error', onStop);
      signal.removeEventListener('abort', onStop);
    };
    const onDrain = () => {
      cleanup();
      resolve(true);
    };
    const onStop = () => {
      cleanup();
      resolve(false);
    };
    res.once('drain', onDrain);
    res.once('close', onStop);
    res.once('error', onStop);
    signal.addEventListener('abort', onStop, { once: true });
  });
}

async function writeWebResponse(
  response: Response,
  res: ServerResponse,
  signal: AbortSignal,
  req: IncomingMessage,
): Promise<void> {
  if (res.writableEnded || res.destroyed) {
    await response.body?.cancel().catch(() => {});
    return;
  }

  const outHeaders: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    if (!STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) {
      outHeaders[key] = value;
    }
  });
  if (!('cache-control' in outHeaders)) {
    outHeaders['cache-control'] = 'no-store';
  }
  if (!('x-content-type-options' in outHeaders)) {
    outHeaders['x-content-type-options'] = 'nosniff';
  }

  const noBody = response.body === null || response.status === 204 || response.status === 304;
  if (noBody) {
    await response.body?.cancel().catch(() => {});
    res.writeHead(response.status, outHeaders).end();
    return;
  }

  const lingerUnread =
    req.method?.toUpperCase() === 'POST' &&
    !req.complete &&
    !signal.aborted &&
    (response.status === 413 || response.status === 415);
  if (lingerUnread) {
    const payload = Buffer.from(await response.arrayBuffer());
    outHeaders['content-length'] = String(payload.length);
    outHeaders.connection = 'close';
    res.writeHead(response.status, outHeaders);
    res.write(payload);
    await finishWithLinger(req, res, signal);
    return;
  }

  const mediaType = (response.headers.get('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase();
  const isEventStream = mediaType === 'text/event-stream';
  res.writeHead(response.status, outHeaders);
  if (isEventStream) {
    res.flushHeaders();
  }

  const reader = response.body.getReader();
  const onAbortCancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', onAbortCancel, { once: true });
  let completed = false;
  try {
    while (!signal.aborted && !res.destroyed && !res.writableEnded) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      if (value && value.byteLength > 0) {
        if (signal.aborted || res.destroyed || res.writableEnded) {
          break;
        }
        const ok = res.write(value);
        if (!ok) {
          const canContinue = await waitForDrainOrAbort(res, signal);
          if (!canContinue) {
            break;
          }
        }
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbortCancel);
    if (!completed) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }

  if (completed && !res.writableEnded && !res.destroyed) {
    res.end();
  } else if (!res.writableEnded && !res.destroyed) {
    res.destroy();
  }
}

/**
 * Serve one stateless Streamable HTTP MCP request using @modelcontextprotocol/server v2
 * createMcpHandler. Authentication and authorization must already be enforced by the caller.
 */
export async function handleMcp(
  req: IncomingMessage,
  res: ServerResponse,
  dispatch: Dispatch,
  signal: AbortSignal,
  authorization?: { scopes: readonly string[]; metadata: string },
  onActivity?: (activity: McpActivity) => void,
): Promise<void> {
  if (typeof dispatch !== 'function') {
    throw new TypeError('handleMcp requires a dispatch function');
  }
  if (res.writableEnded || res.destroyed) {
    return;
  }
  if (signal.aborted) {
    await sendErrorResponse(res, 503, 'Request aborted');
    return;
  }

  const method = (req.method ?? '').toUpperCase();
  if (method === 'HEAD' || !FETCH_METHODS.has(method)) {
    sendMethodNotAllowed(res);
    return;
  }

  const url = safeRequestUrl(req.url);
  if (!url || hasDuplicateHeaders(req)) {
    await sendErrorResponse(res, 400, 'Invalid request');
    return;
  }

  let headers: Headers;
  try {
    headers = buildWebHeaders(req);
  } catch {
    await sendErrorResponse(res, 400, 'Invalid request headers');
    return;
  }

  const controller = new AbortController();
  const abortRequest = () => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };
  const onResClose = () => {
    if (!res.writableFinished) {
      abortRequest();
    }
  };
  const onResError = () => {
    abortRequest();
  };
  const onReqError = () => {
    abortRequest();
  };

  signal.addEventListener('abort', abortRequest, { once: true });
  res.once('close', onResClose);
  res.on('error', onResError);
  req.on('error', onReqError);

  let handler: McpHttpHandler | undefined;
  let webResponse: Response | undefined;
  let bodyConsumed = false;

  try {
    let request: Request;
    let parsedBody: unknown;
    let hasParsedBody = false;

    if (method === 'POST') {
      const contentType = headers.get('content-type');
      if (!isJsonContentType(contentType)) {
        // Delegate to SDK handler without reading the body so it produces the standard 415 response.
        request = new Request(url, { method, headers, signal: controller.signal });
      } else {
        const rawBody = await readBoundedBody(req, MAX_REQUEST_BYTES, controller.signal);
        let text: string;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(rawBody);
        } catch {
          await sendErrorResponse(res, 400, 'Invalid UTF-8 request body');
          return;
        }

        if (text.length === 0) {
          request = new Request(url, { method, headers, signal: controller.signal });
        } else {
          try {
            parsedBody = JSON.parse(text);
            hasParsedBody = true;
            request = new Request(url, { method, headers, signal: controller.signal });
          } catch (err) {
            if (err instanceof RangeError) {
              await sendErrorResponse(res, 400, 'Invalid JSON request body');
              return;
            }
            // Body is already bounded; let SDK return its standard Parse error (400 / -32700) or 406.
            request = new Request(url, {
              method,
              headers,
              body: new Uint8Array(rawBody),
              signal: controller.signal,
            });
          }
        }
      }
    } else {
      request = new Request(url, { method, headers, signal: controller.signal });
    }

    // Advertise step-up scopes to the host before the SDK starts streaming.
    // Tenant dispatch independently authorizes every operation and resource.
    if (
      authorization &&
      hasParsedBody &&
      parsedBody &&
      typeof parsedBody === 'object' &&
      'method' in parsedBody &&
      parsedBody.method === 'tools/call' &&
      'params' in parsedBody &&
      parsedBody.params &&
      typeof parsedBody.params === 'object' &&
      'name' in parsedBody.params &&
      typeof parsedBody.params.name === 'string'
    ) {
      const scope = scopeFor(parsedBody.params.name);
      if (scope && !authorization.scopes.includes(scope)) {
        res.setHeader(
          'WWW-Authenticate',
          `Bearer resource_metadata="${authorization.metadata}", error="insufficient_scope", scope="graphs:read ${scope}"`,
        );
        await sendErrorResponse(res, 403, 'Insufficient scope');
        return;
      }
    }
    if (onActivity && hasParsedBody) {
      const activity = extractMcpActivity(parsedBody);
      if (activity) {
        onActivity(activity);
      }
    }
    handler = createMcpHandler(() => createMCPServer(dispatch), {
      legacy: 'stateless',
      maxRequestBodySize: MAX_REQUEST_BYTES,
      onerror: () => {},
    });

    webResponse = await handler.fetch(request, hasParsedBody ? { parsedBody } : undefined);
    if (method === 'POST' && !req.complete) {
      res.setHeader('connection', 'close');
    }

    bodyConsumed = true;
    await writeWebResponse(webResponse, res, controller.signal, req);
  } catch (err) {
    if (webResponse && !bodyConsumed) {
      await webResponse.body?.cancel().catch(() => {});
    }
    if (err instanceof HttpRequestError) {
      await sendErrorResponse(res, err.status, err.message, err.headers, {
        req,
        signal: controller.signal,
      });
      return;
    }
    if (err instanceof RequestAbortedError || controller.signal.aborted || signal.aborted) {
      if (!res.destroyed && !res.writableEnded) {
        if (res.headersSent) {
          res.destroy();
        } else {
          await sendErrorResponse(res, 503, 'Request aborted');
        }
      }
      return;
    }
    await sendErrorResponse(res, 500, 'Internal server error');
  } finally {
    abortRequest();
    signal.removeEventListener('abort', abortRequest);
    res.off('close', onResClose);
    res.off('error', onResError);
    req.off('error', onReqError);
    await handler?.close().catch(() => {});
  }
}
