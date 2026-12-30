import assert from 'node:assert/strict';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import net from 'node:net';
import { afterEach, describe, it } from 'node:test';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';

import { createMCPServer, createServer } from '../src/server.js';
import { TOOL_DEFINITIONS, type Dispatch } from '../src/tools.js';
import {
  MAX_REQUEST_BYTES,
  handleMcp,
  scopeFor,
  type McpActivity,
  type ToolScope,
} from '../src/transport.js';

const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

const SAMPLE_SPEC = {
  schemaVersion: '1.0' as const,
  id: 'g-1',
  title: 'Quadratic Demo',
  calculatorType: '2d' as const,
  expressions: [{ id: 'f', type: 'expression' as const, latex: 'y=x^{2}' }],
  viewport: { left: -10, right: 10, bottom: -10, top: 10 },
  settings: { angleMode: 'radians' as const, showGrid: true },
};

const READ_TOOLS = [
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
  'list_snapshots',
] as const;

const WRITE_TOOLS = [
  'create_graph',
  'create_session',
  'save_graph',
  'save_snapshot',
  'import_graph',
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
] as const;

const DELETE_TOOLS = ['delete_graph'] as const;

interface HttpTestResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface StartedServer {
  url: URL;
  port: number;
  close(): Promise<void>;
}

async function startLoopback(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
): Promise<StartedServer> {
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  return {
    port: addr.port,
    url: new URL(`http://127.0.0.1:${addr.port}/mcp`),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      }),
  };
}

function sendHttp(
  url: URL,
  options: {
    method: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  },
): Promise<HttpTestResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      {
        method: options.method,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('error', (err) => {
      // Allow server-initiated 413 responses when we are still writing an oversized body.
      if (
        (err as NodeJS.ErrnoException).code === 'ECONNRESET' ||
        (err as NodeJS.ErrnoException).code === 'EPIPE'
      ) {
        return;
      }
      reject(err);
    });
    if (options.body !== undefined) {
      req.end(options.body);
    } else {
      req.end();
    }
  });
}

function sendRawHttp(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', (err) => {
      if (chunks.length > 0 && (err as NodeJS.ErrnoException).code === 'ECONNRESET') {
        resolve(Buffer.concat(chunks).toString('utf8'));
        return;
      }
      reject(err);
    });
  });
}

function makeScopedDispatch(
  graphs: Map<string, { title: string; revision: number }>,
  scopes: ReadonlySet<ToolScope>,
  calls: Array<{ name: string; args: Record<string, unknown> }>,
): Dispatch {
  return async (name, args) => {
    calls.push({ name, args });
    const required = scopeFor(name);
    if (!required || !scopes.has(required)) {
      return { status: 'error', code: 'UNAUTHORIZED', message: `Missing scope for ${name}` };
    }
    if (name === 'list_graphs') {
      return {
        status: 'ok',
        graphs: [...graphs.entries()].map(([graphId, meta]) => ({
          graphId,
          title: meta.title,
          revision: meta.revision,
          live: true,
        })),
      };
    }
    if (name === 'create_graph' || name === 'create_session') {
      const id = `g-${graphs.size + 1}`;
      graphs.set(id, { title: typeof args.title === 'string' ? args.title : 'Untitled', revision: 0 });
      return { status: 'applied', graphId: id, revision: 0, url: `https://example.test/session/${id}` };
    }
    if (name === 'get_screenshot' || name === 'capture_screenshot') {
      return {
        status: 'ok',
        graphId: args.graphId,
        revision: 1,
        mimeType: 'image/png',
        data: SAMPLE_PNG_BASE64,
      };
    }
    if (typeof args.graphId === 'string') {
      const found = graphs.get(args.graphId);
      if (!found) {
        return { status: 'error', code: 'GRAPH_NOT_FOUND', message: 'Graph not found' };
      }
      if (name === 'delete_graph') {
        graphs.delete(args.graphId);
        return { status: 'applied', graphId: args.graphId, deleted: true, revision: found.revision };
      }
      if (name === 'get_graph' || name === 'get_graph_state' || name === 'get_graph_summary') {
        return {
          status: 'ok',
          graphId: args.graphId,
          revision: found.revision,
          live: true,
          spec: { ...SAMPLE_SPEC, id: args.graphId, title: found.title },
        };
      }
      return { status: 'applied', graphId: args.graphId, revision: found.revision + 1, tool: name };
    }
    return { status: 'ok', tool: name };
  };
}

describe('createMCPServer alias', () => {
  it('re-exports createServer verbatim and validates dispatch', () => {
    assert.strictEqual(createMCPServer, createServer);
    assert.throws(() => createMCPServer(undefined as unknown as Dispatch), TypeError);
  });
});

describe('scopeFor', () => {
  it('classifies all 36 registered tools and aliases with matching canonical scopes', () => {
    const allClassified = [...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS];
    assert.equal(allClassified.length, 36);
    assert.equal(new Set(allClassified).size, 36);

    const registeredNames = TOOL_DEFINITIONS.map((t) => t.name).sort();
    assert.deepStrictEqual([...allClassified].sort(), registeredNames);

    for (const name of READ_TOOLS) {
      assert.equal(scopeFor(name), 'graphs:read', name);
    }
    for (const name of WRITE_TOOLS) {
      assert.equal(scopeFor(name), 'graphs:write', name);
    }
    for (const name of DELETE_TOOLS) {
      assert.equal(scopeFor(name), 'graphs:delete', name);
    }

    for (const def of TOOL_DEFINITIONS) {
      assert.equal(
        scopeFor(def.name),
        scopeFor(def.canonicalName),
        `${def.name} scope must match canonical ${def.canonicalName}`,
      );
    }
  });

  it('denies unknown, prototype, internal, and malformed names by default', () => {
    const denied = [
      '',
      ' ',
      'unknown_tool',
      'LIST_GRAPHS',
      ' list_graphs',
      'list_graphs ',
      'toString',
      'constructor',
      '__proto__',
      'hasOwnProperty',
      'status',
      'stop',
      'pair',
      'pause_access',
      'export_image',
      'delete_all_graphs',
    ];
    for (const name of denied) {
      assert.equal(scopeFor(name), undefined, `expected undefined for "${name}"`);
    }
    assert.equal(scopeFor(undefined as unknown as string), undefined);
    assert.equal(scopeFor(null as unknown as string), undefined);
  });
});

describe('handleMcp over isolated loopback HTTP', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('throws TypeError when handleMcp is called without a dispatch function', async () => {
    await assert.rejects(
      () =>
        handleMcp(
          {} as IncomingMessage,
          {} as ServerResponse,
          undefined as unknown as Dispatch,
          new AbortController().signal,
        ),
      TypeError,
    );
  });

  it('preserves full parity with InMemoryTransport for auto and legacy MCP clients', async () => {
    const backingGraphs = new Map([['alpha-1', { title: 'Alpha Graph', revision: 3 }]]);
    const allScopes = new Set<ToolScope>(['graphs:read', 'graphs:write', 'graphs:delete']);
    const httpCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const memCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

    const httpServer = await startLoopback((req, res) =>
      handleMcp(
        req,
        res,
        makeScopedDispatch(backingGraphs, allScopes, httpCalls),
        new AbortController().signal,
      ),
    );
    cleanups.push(() => httpServer.close());

    // Baseline: InMemoryTransport (same createMCPServer factory)
    const memServer = createMCPServer(makeScopedDispatch(backingGraphs, allScopes, memCalls));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const memClient = new Client(
      { name: 'mem-baseline', version: '1.0.0' },
      { versionNegotiation: { mode: 'legacy' } },
    );
    await memServer.connect(serverTransport);
    await memClient.connect(clientTransport);
    cleanups.push(async () => {
      await memClient.close();
      await memServer.close();
    });

    const normalizeJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
    const memTools = normalizeJson(await memClient.listTools());
    const memResources = normalizeJson(await memClient.listResources());
    const memTemplates = normalizeJson(await memClient.listResourceTemplates());
    const memPrompts = normalizeJson(await memClient.listPrompts());

    for (const mode of ['auto', 'legacy'] as const) {
      const client = new Client(
        { name: `http-${mode}`, version: '1.0.0' },
        { versionNegotiation: { mode } },
      );
      const transport = new StreamableHTTPClientTransport(httpServer.url);
      await client.connect(transport);
      cleanups.push(() => client.close());

      assert.deepStrictEqual(client.getServerVersion(), memClient.getServerVersion());
      assert.equal(client.getInstructions(), memClient.getInstructions());
      const httpTools = normalizeJson(await client.listTools());
      const httpResources = normalizeJson(await client.listResources());
      const httpTemplates = normalizeJson(await client.listResourceTemplates());
      const httpPrompts = normalizeJson(await client.listPrompts());
      if (mode === 'legacy') {
        assert.deepStrictEqual(httpTools, memTools);
        assert.deepStrictEqual(httpResources, memResources);
        assert.deepStrictEqual(httpTemplates, memTemplates);
        assert.deepStrictEqual(httpPrompts, memPrompts);
      } else {
        assert.deepStrictEqual(httpTools.tools, memTools.tools);
        assert.deepStrictEqual(httpResources.resources, memResources.resources);
        assert.deepStrictEqual(httpTemplates.resourceTemplates, memTemplates.resourceTemplates);
        assert.deepStrictEqual(httpPrompts.prompts, memPrompts.prompts);
      }
      assert.equal(transport.sessionId, undefined, `${mode} mode must remain stateless`);

      httpCalls.length = 0;
      const aliased = await client.callTool({
        name: 'apply_operations',
        arguments: {
          session_id: 'alpha-1',
          expected_revision: 3,
          operations: [{ op: 'set_color', expressionId: 'f', color: '#2563eb' }],
        },
      });
      assert.notEqual(aliased.isError, true);
      assert.equal(httpCalls.length, 1);
      assert.equal(httpCalls[0].name, 'apply_operations');
      assert.deepStrictEqual(httpCalls[0].args, {
        graphId: 'alpha-1',
        expectedRevision: 3,
        operations: [{ op: 'set_color', expressionId: 'f', color: '#2563eb' }],
      });

      const shot = await client.callTool({
        name: 'capture_screenshot',
        arguments: { graphId: 'alpha-1', width: 320, height: 240 },
      });
      assert.notEqual(shot.isError, true);
      const content = shot.content as Array<{ type: string; data?: string; text?: string }>;
      assert.equal(content[0].type, 'image');
      assert.equal(content[0].data, SAMPLE_PNG_BASE64);
      assert.ok(!content[1].text?.includes(SAMPLE_PNG_BASE64));
    }

    // Stateless cross-request persistence: separate client sees graph created by another client.
    const writer = new Client(
      { name: 'writer', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await writer.connect(new StreamableHTTPClientTransport(httpServer.url));
    cleanups.push(() => writer.close());
    const created = await writer.callTool({ name: 'create_graph', arguments: { title: 'Shared Test' } });
    const createdId = (created.structuredContent as { graphId: string }).graphId;

    const reader = new Client(
      { name: 'reader', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await reader.connect(new StreamableHTTPClientTransport(httpServer.url));
    cleanups.push(() => reader.close());
    const readBack = await reader.callTool({ name: 'get_graph', arguments: { graphId: createdId } });
    assert.notEqual(readBack.isError, true);
    assert.equal((readBack.structuredContent as { graphId: string }).graphId, createdId);
  });

  it('scopes dynamic resources, listings, completions, and tool calls per request', async () => {
    const tenantAGraphs = new Map([['tenant-a-1', { title: 'Tenant A', revision: 1 }]]);
    const tenantBGraphs = new Map([['tenant-b-1', { title: 'Tenant B', revision: 2 }]]);
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];

    const server = await startLoopback((req, res) => {
      const token = req.headers.authorization;
      let dispatch: Dispatch;
      if (token === 'Bearer tenant-a') {
        dispatch = makeScopedDispatch(tenantAGraphs, new Set<ToolScope>(['graphs:read']), calls);
      } else if (token === 'Bearer tenant-b') {
        dispatch = makeScopedDispatch(tenantBGraphs, new Set<ToolScope>(['graphs:read']), calls);
      } else {
        dispatch = makeScopedDispatch(tenantAGraphs, new Set<ToolScope>(), calls);
      }
      return handleMcp(req, res, dispatch, new AbortController().signal);
    });
    cleanups.push(() => server.close());

    const connectAs = async (token: string) => {
      const client = new Client(
        { name: token, version: '1.0.0' },
        { versionNegotiation: { mode: 'auto' } },
      );
      await client.connect(
        new StreamableHTTPClientTransport(server.url, {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }),
      );
      cleanups.push(() => client.close());
      return client;
    };

    const clientA = await connectAs('tenant-a');
    const clientB = await connectAs('tenant-b');
    const clientNone = await connectAs('no-scope');

    const resA = (await clientA.listResources()).resources.filter((r) =>
      r.uri.startsWith('desmos://graphs/'),
    );
    assert.deepStrictEqual(
      resA.map((r) => r.uri),
      ['desmos://graphs/tenant-a-1'],
    );
    const resB = (await clientB.listResources()).resources.filter((r) =>
      r.uri.startsWith('desmos://graphs/'),
    );
    assert.deepStrictEqual(
      resB.map((r) => r.uri),
      ['desmos://graphs/tenant-b-1'],
    );
    const resNone = (await clientNone.listResources()).resources.filter((r) =>
      r.uri.startsWith('desmos://graphs/'),
    );
    assert.deepStrictEqual(resNone, []);

    const compA = await clientA.complete({
      ref: { type: 'ref/resource', uri: 'desmos://graphs/{graphId}' },
      argument: { name: 'graphId', value: 'tenant-' },
    });
    assert.deepStrictEqual(compA.completion.values, ['tenant-a-1']);

    const compPromptB = await clientB.complete({
      ref: { type: 'ref/prompt', name: 'repair_graph' },
      argument: { name: 'graphId', value: 'tenant-' },
    });
    assert.deepStrictEqual(compPromptB.completion.values, ['tenant-b-1']);

    const compNone = await clientNone.complete({
      ref: { type: 'ref/resource', uri: 'desmos://graphs/{graphId}' },
      argument: { name: 'graphId', value: 'tenant-' },
    });
    assert.deepStrictEqual(compNone.completion.values, []);

    await assert.rejects(() => clientA.readResource({ uri: 'desmos://graphs/tenant-b-1' }));
    await assert.rejects(
      () => clientNone.readResource({ uri: 'desmos://graphs/tenant-a-1' }),
      (err: unknown) => (err instanceof Error ? err.message : String(err)).includes('UNAUTHORIZED'),
    );

    const deniedWrite = await clientA.callTool({
      name: 'create_graph',
      arguments: { title: 'Blocked' },
    });
    assert.equal(deniedWrite.isError, true);
    assert.equal((deniedWrite.structuredContent as { code: string }).code, 'UNAUTHORIZED');
  });

  it('enforces HTTP methods, notifications, media types, framing, and body bounds', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const dispatch = makeScopedDispatch(
      new Map([['g-1', { title: 'One', revision: 0 }]]),
      new Set<ToolScope>(['graphs:read', 'graphs:write']),
      calls,
    );
    const server = await startLoopback((req, res) =>
      handleMcp(req, res, dispatch, new AbortController().signal),
    );
    cleanups.push(() => server.close());

    // Unsupported methods return 405 with Allow: POST.
    for (const method of ['GET', 'DELETE', 'PUT', 'PATCH', 'OPTIONS']) {
      const res = await sendHttp(server.url, { method });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.allow, 'POST', method);
    }
    const headRes = await sendHttp(server.url, { method: 'HEAD' });
    assert.equal(headRes.status, 405);
    assert.equal(headRes.headers.allow, 'POST');
    assert.equal(headRes.body, '');

    const traceRaw = await sendRawHttp(
      server.port,
      'TRACE /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
    );
    assert.match(traceRaw, /^HTTP\/1\.1 405 /);
    assert.match(traceRaw, /\r\nallow: POST\r\n/i);

    // Notification returns 202 with empty body.
    const notif = await sendHttp(server.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notif.status, 202);
    assert.equal(notif.body, '');

    // Wrong Content-Type returns 415 from SDK.
    const wrongType = await sendHttp(server.url, {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
        accept: 'application/json, text/event-stream',
      },
      body: '{}',
    });
    assert.equal(wrongType.status, 415);

    // Invalid JSON returns SDK 400 / -32700.
    const badJson = await sendHttp(server.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: '{invalid',
    });
    assert.equal(badJson.status, 400);
    assert.equal((JSON.parse(badJson.body) as { error: { code: number } }).error.code, -32700);

    // Empty body returns 400 / -32700.
    const emptyBody = await sendHttp(server.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: '',
    });
    assert.equal(emptyBody.status, 400);

    // Invalid UTF-8 returns 400.
    const badUtf8 = await sendHttp(server.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: Buffer.from([0xff, 0xfe, 0xfd]),
    });
    assert.equal(badUtf8.status, 400);

    // Deeply nested JSON returns 400 without crashing.
    const nested = '['.repeat(20_000) + ']'.repeat(20_000);
    const nestedRes = await sendHttp(server.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: nested,
    });
    assert.equal(nestedRes.status, 400);

    // Declared Content-Length over limit returns 413 without sending body.
    const declaredTooLarge = await sendRawHttp(
      server.port,
      `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: ${MAX_REQUEST_BYTES + 1}\r\nConnection: close\r\n\r\n`,
    );
    assert.match(declaredTooLarge, /^HTTP\/1\.1 413 /);

    // Chunked body over limit returns 413 cleanly to real fetch() clients.
    const chunkStream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 11; i += 1) {
          controller.enqueue(new Uint8Array(1024 * 1024));
        }
        controller.close();
      },
    });
    const fetchChunked413 = await fetch(server.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: chunkStream,
      duplex: 'half',
    } as RequestInit);
    assert.equal(fetchChunked413.status, 413);

    // Fixed-length body over limit returns 413 cleanly to real fetch() clients.
    const fetchFixed413 = await fetch(server.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: 'a'.repeat(MAX_REQUEST_BYTES + 1024),
    });
    assert.equal(fetchFixed413.status, 413);

    // Large non-JSON body returns 415 cleanly to real fetch() clients.
    const fetchLarge415 = await fetch(server.url, {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
        accept: 'application/json, text/event-stream',
      },
      body: 'x'.repeat(256 * 1024),
    });
    assert.equal(fetchLarge415.status, 415);

    // Valid body > 4 MiB SDK default (still <= 10 MiB MAX_REQUEST_BYTES) succeeds.
    const largeTitlePad = 'x'.repeat(4 * 1024 * 1024 + 512 * 1024);
    const largeBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'create_graph', arguments: { title: 'Large', description: largeTitlePad } },
    });
    assert.ok(Buffer.byteLength(largeBody) > 4 * 1024 * 1024);
    assert.ok(Buffer.byteLength(largeBody) < MAX_REQUEST_BYTES);
    const largeRes = await sendHttp(server.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: largeBody,
    });
    assert.equal(largeRes.status, 200);
    assert.ok(
      largeRes.body.includes('"isError":true') && largeRes.body.includes('description'),
      'oversized description passes 4 MiB gate and reaches create_graph validation',
    );

    // Malformed URLs and duplicate singleton headers return 400.
    const badRequests = [
      'POST //evil.test/mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
      'POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Type: text/plain\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
      'POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n',
      'POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nTransfer-Encoding: gzip\r\nConnection: close\r\n\r\n',
      'POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: abc\r\nConnection: close\r\n\r\n',
      'POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nMCP-Protocol-Version: 2025-11-25\r\nMCP-Protocol-Version: 2026-07-28\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
    ];
    for (const raw of badRequests) {
      const reply = await sendRawHttp(server.port, raw);
      assert.match(reply, /^HTTP\/1\.1 400 /, raw.split('\r\n')[0]);
    }
    assert.equal(calls.length, 0);
  });

  it('handles pre-abort, mid-body abort, client disconnect, and thrown dispatch errors safely', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    let calls = 0;

    const server = await startLoopback((req, res) => {
      if (req.url === '/pre-aborted') {
        return handleMcp(
          req,
          res,
          async () => {
            calls += 1;
            return { status: 'ok' };
          },
          preAborted.signal,
        );
      }
      if (req.url === '/abort-mid-body') {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 50);
        return handleMcp(
          req,
          res,
          async () => {
            calls += 1;
            return { status: 'ok' };
          },
          controller.signal,
        );
      }
      return handleMcp(
        req,
        res,
        async () => {
          throw new Error('secret-tok-xyz C:\\private\\db.sqlite\n    at internal.ts:9');
        },
        new AbortController().signal,
      );
    });
    cleanups.push(() => server.close());

    const preRes = await sendHttp(new URL(`http://127.0.0.1:${server.port}/pre-aborted`), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(preRes.status, 503);
    assert.equal(calls, 0);

    // Stall mid-body; handler must abort with 503 quickly without hanging.
    const midStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        `http://127.0.0.1:${server.port}/abort-mid-body`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'content-length': '100',
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', () => {});
      req.write('{"partial":');
      setTimeout(() => reject(new Error('mid-body abort timed out')), 3000).unref();
    });
    assert.equal(midStatus, 503);
    assert.equal(calls, 0);

    // Unexpected dispatch throw never leaks secret strings or stack traces over HTTP.
    const client = new Client(
      { name: 'error-check', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(new StreamableHTTPClientTransport(server.url));
    cleanups.push(() => client.close());
    const failed = await client.callTool({ name: 'list_graphs', arguments: {} });
    assert.equal(failed.isError, true);
    const text = JSON.stringify(failed);
    assert.ok(!text.includes('secret-tok-xyz'));
    assert.ok(!text.includes('db.sqlite'));
    assert.ok(!text.includes('internal.ts'));

    // Client disconnecting mid-SSE leaves server healthy.
    let releaseSlow!: () => void;
    const slowStarted = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let allowFinish!: () => void;
    const slowDone = new Promise<void>((resolve) => {
      allowFinish = resolve;
    });
    const slowServer = await startLoopback((req, res) =>
      handleMcp(
        req,
        res,
        async (name) => {
          if (name === 'list_graphs') {
            releaseSlow();
            await slowDone;
          }
          return { status: 'ok', graphs: [] };
        },
        new AbortController().signal,
      ),
    );
    cleanups.push(async () => {
      allowFinish();
      await slowServer.close();
    });

    const socket = net.connect({ host: '127.0.0.1', port: slowServer.port }, () => {
      const body = JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'list_graphs', arguments: {} },
      });
      socket.write(
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
      );
    });
    await slowStarted;
    socket.destroy();
    allowFinish();

    // Server still serves clean subsequent requests.
    const followUp = await sendHttp(slowServer.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/list' }),
    });
    assert.equal(followUp.status, 200);
    assert.ok(followUp.body.includes('list_graphs'));
  });
});

describe('handleMcp activity callback', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('reports only allowlisted methods and registered tool names without leaking private fields', async () => {
    const secretGraphId = 'alpha-secret-id-9f31';
    const secretToken = 'bearer-secret-jwt-987';
    const secretCookie = 'sid-secret-cookie-654';
    const secretUrlParam = 'url-secret-value-321';
    const secretLatex = 'y=999x+12345';
    const activities: McpActivity[] = [];
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const graphs = new Map([[secretGraphId, { title: 'Private Title', revision: 2 }]]);
    const dispatch = makeScopedDispatch(
      graphs,
      new Set<ToolScope>(['graphs:read', 'graphs:write']),
      calls,
    );

    const server = await startLoopback((req, res) =>
      handleMcp(req, res, dispatch, new AbortController().signal, undefined, (activity) => {
        activities.push(activity);
      }),
    );
    cleanups.push(() => server.close());

    const legacyClient = new Client(
      { name: 'activity-legacy', version: '1.0.0' },
      { versionNegotiation: { mode: 'legacy' } },
    );
    await legacyClient.connect(new StreamableHTTPClientTransport(server.url));
    cleanups.push(() => legacyClient.close());
    assert.ok(activities.some((a) => a.method === 'initialize'));
    assert.ok(activities.some((a) => a.method === 'notifications/initialized'));

    const client = new Client(
      { name: 'activity-check', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`${server.url.href}?graphId=${secretGraphId}&token=${secretUrlParam}`),
        {
          requestInit: {
            headers: {
              authorization: `Bearer ${secretToken}`,
              cookie: `session=${secretCookie}`,
            },
          },
        },
      ),
    );
    cleanups.push(() => client.close());

    await client.listTools();
    await client.listResources();
    await client.listResourceTemplates();
    await client.listPrompts();
    await client.getPrompt({ name: 'explain_graph', arguments: { graphId: secretGraphId } });
    await client.complete({
      ref: { type: 'ref/resource', uri: 'desmos://graphs/{graphId}' },
      argument: { name: 'graphId', value: secretGraphId },
    });
    await client.readResource({ uri: `desmos://graphs/${secretGraphId}` });
    await client.callTool({ name: 'get_graph', arguments: { graphId: secretGraphId } });
    await client.callTool({
      name: 'apply_operations',
      arguments: {
        graphId: secretGraphId,
        expectedRevision: 2,
        operations: [
          { op: 'upsert_expression', expression: { id: 'e1', type: 'expression', latex: secretLatex } },
        ],
      },
    });

    assert.deepStrictEqual(
      activities.filter((a) => a.method === 'tools/call'),
      [
        { method: 'tools/call', tool: 'get_graph' },
        { method: 'tools/call', tool: 'apply_operations' },
      ],
    );
    for (const expected of [
      'tools/list',
      'resources/list',
      'resources/templates/list',
      'prompts/list',
      'prompts/get',
      'completion/complete',
      'resources/read',
    ]) {
      assert.ok(
        activities.some((a) => a.method === expected && !('tool' in a)),
        `expected activity for ${expected}`,
      );
    }
    for (const activity of activities) {
      assert.deepStrictEqual(
        Object.keys(activity).sort(),
        activity.method === 'tools/call' ? ['method', 'tool'] : ['method'],
      );
    }
    const serialized = JSON.stringify(activities);
    for (const secret of [
      secretGraphId,
      secretToken,
      secretCookie,
      secretUrlParam,
      secretLatex,
      'Private Title',
    ]) {
      assert.ok(!serialized.includes(secret), `activity leaked ${secret}`);
    }
  });

  it('maps untrusted methods and tool names to unknown and ignores forged headers and non-requests', async () => {
    const activities: McpActivity[] = [];
    const dispatch = makeScopedDispatch(new Map(), new Set<ToolScope>(['graphs:read']), []);
    const server = await startLoopback((req, res) =>
      handleMcp(req, res, dispatch, new AbortController().signal, undefined, (activity) => {
        activities.push(activity);
      }),
    );
    cleanups.push(() => server.close());

    const postJson = (body: string, extraHeaders?: Record<string, string>) =>
      sendHttp(server.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...extraHeaders,
        },
        body,
      });

    const cases: Array<{ body: string; expected?: McpActivity; headers?: Record<string, string> }> = [
      { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }), expected: { method: 'ping' } },
      {
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: 1 },
        }),
        expected: { method: 'notifications/cancelled' },
      },
      {
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: { progressToken: 'tok-secret', progress: 1 },
        }),
        expected: { method: 'notifications/progress' },
      },
      {
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'custom/https://evil.test/session/secret-graph-id',
          params: { name: 'list_graphs' },
        }),
        expected: { method: 'unknown' },
      },
      {
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'TOOLS/CALL',
          params: { name: 'list_graphs' },
        }),
        expected: { method: 'unknown' },
      },
      {
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call ',
          params: { name: 'list_graphs' },
        }),
        expected: { method: 'unknown' },
      },
      {
        body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: '__proto__' }),
        expected: { method: 'unknown' },
      },
      {
        body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'constructor' }),
        expected: { method: 'unknown' },
      },
      {
        body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'toString' }),
        expected: { method: 'unknown' },
      },
      {
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 8,
          method: 'tools/call',
          params: { name: 'evil-tool-secret-graph-id', arguments: { token: 'sk-secret' } },
        }),
        expected: { method: 'tools/call', tool: 'unknown' },
      },
      {
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: { name: 'LIST_GRAPHS' },
        }),
        expected: { method: 'tools/call', tool: 'unknown' },
      },
      {
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: ' list_graphs' },
        }),
        expected: { method: 'tools/call', tool: 'unknown' },
      },
      {
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: '__proto__' },
        }),
        expected: { method: 'tools/call', tool: 'unknown' },
      },
      {
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: { name: 'constructor' },
        }),
        expected: { method: 'tools/call', tool: 'unknown' },
      },
      {
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 13,
          method: 'tools/call',
          params: { name: 'toString' },
        }),
        expected: { method: 'tools/call', tool: 'unknown' },
      },
      {
        body: JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'tools/call' }),
        expected: { method: 'tools/call', tool: 'unknown' },
      },
      {
        body: JSON.stringify({ jsonrpc: '2.0', id: 15, method: 'tools/call', params: [] }),
        expected: { method: 'tools/call', tool: 'unknown' },
      },
      {
        body: JSON.stringify({ jsonrpc: '2.0', id: 16, method: 'tools/call', params: { name: 42 } }),
        expected: { method: 'tools/call', tool: 'unknown' },
      },
      {
        body: JSON.stringify({ jsonrpc: '2.0', id: 17, method: 'tools/list' }),
        headers: { 'mcp-method': 'tools/call', 'mcp-name': 'delete_graph' },
        expected: { method: 'tools/list' },
      },
      // Non-requests and JSON-RPC responses/batches must not emit activity.
      {
        body: '{"jsonrpc":"2.0","id":18,"__proto__":{"method":"tools/call","params":{"name":"get_graph"}}}',
      },
      { body: 'null' },
      { body: '123' },
      { body: '"ping"' },
      { body: '[]' },
      { body: '{}' },
      { body: JSON.stringify({ method: 'tools/list' }) },
      { body: JSON.stringify({ jsonrpc: '2.0', id: 19, method: 123 }) },
      { body: JSON.stringify({ jsonrpc: '2.0', id: 20, result: {} }) },
      { body: JSON.stringify({ jsonrpc: '2.0', id: 21, error: { code: -32600, message: 'bad' } }) },
      { body: JSON.stringify([{ jsonrpc: '2.0', id: 22, method: 'tools/list' }]) },
    ];

    for (const item of cases) {
      await postJson(item.body, item.headers);
    }

    assert.deepStrictEqual(
      activities,
      cases.flatMap((item) => (item.expected ? [item.expected] : [])),
    );
    const serialized = JSON.stringify(activities);
    for (const secret of ['secret-graph-id', 'evil.test', 'sk-secret', 'tok-secret', 'delete_graph']) {
      assert.ok(!serialized.includes(secret), `activity leaked ${secret}`);
    }
  });

  it('does not emit activity on denied, malformed, oversized, or aborted requests', async () => {
    const activities: McpActivity[] = [];
    const dispatch = makeScopedDispatch(
      new Map([['g-1', { title: 'One', revision: 0 }]]),
      new Set<ToolScope>(['graphs:read']),
      [],
    );
    const metadata = 'https://example.test/.well-known/oauth-protected-resource/mcp';
    const server = await startLoopback((req, res) => {
      const controller = new AbortController();
      if (req.url === '/pre-aborted') {
        controller.abort();
      }
      return handleMcp(
        req,
        res,
        dispatch,
        controller.signal,
        { scopes: ['graphs:read'], metadata },
        (activity) => {
          activities.push(activity);
        },
      );
    });
    cleanups.push(() => server.close());

    const denied = await sendHttp(server.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'delete_graph',
          arguments: { graphId: 'g-1', expectedRevision: 0, confirm: true },
        },
      }),
    });
    assert.equal(denied.status, 403);
    assert.match(denied.headers['www-authenticate'] ?? '', /insufficient_scope/);
    assert.match(denied.headers['www-authenticate'] ?? '', /graphs:delete/);
    assert.deepStrictEqual(activities, []);

    assert.equal((await sendHttp(server.url, { method: 'GET' })).status, 405);
    assert.equal(
      (
        await sendHttp(server.url, {
          method: 'POST',
          headers: { 'content-type': 'text/plain', accept: 'application/json, text/event-stream' },
          body: '{}',
        })
      ).status,
      415,
    );
    assert.equal(
      (
        await sendHttp(server.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: '{bad',
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await sendHttp(server.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: '',
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await sendHttp(server.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: Buffer.from([0xff, 0xfe]),
        })
      ).status,
      400,
    );
    assert.match(
      await sendRawHttp(
        server.port,
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: ${MAX_REQUEST_BYTES + 1}\r\nConnection: close\r\n\r\n`,
      ),
      /^HTTP\/1\.1 413 /,
    );
    assert.equal(
      (
        await sendHttp(new URL(`http://127.0.0.1:${server.port}/pre-aborted`), {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
        })
      ).status,
      503,
    );
    assert.deepStrictEqual(activities, []);

    const allowed = await sendHttp(server.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_graph', arguments: { graphId: 'g-1' } },
      }),
    });
    assert.equal(allowed.status, 200);
    assert.deepStrictEqual(activities, [{ method: 'tools/call', tool: 'get_graph' }]);
  });
});
