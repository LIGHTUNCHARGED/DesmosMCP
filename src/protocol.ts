import { z } from 'zod/v4';
import { Bounds, GraphSpec, LIMITS, Operation } from './domain.js';

export const VERSION = 1;
export const API_VERSION = '1.12';
export const MAX_BYTES = 10 * 1024 * 1024;
export const capabilities = [
  'snapshot',
  'restore',
  'readExpressions',
  'writeExpressions',
  'sliders',
  'tables',
  'actions',
  'editViewport',
  'evaluate',
  'validate',
  'screenshot',
] as const;
export type Capability = (typeof capabilities)[number];
export const Analysis = z.record(
  z.string(),
  z.object({
    isError: z.boolean(),
    errorMessage: z.string().max(4096).optional(),
    isGraphable: z.boolean().optional(),
  }),
);
export const Frame = z.object({
  spec: GraphSpec,
  nativeState: z.record(z.string(), z.unknown()).nullable(),
  analysis: Analysis,
});
export type Frame = z.infer<typeof Frame>;
const seq = z.int().nonnegative();
const envelope = { protocolVersion: z.literal(1), sessionId: z.uuid(), epoch: z.uuid() };
export const Hello = z.strictObject({
  ...envelope,
  type: z.literal('adapter.hello'),
  calculatorId: z.uuid(),
  kind: z.enum(['web-app', 'headless', 'extension']),
  calculatorType: z.enum(['2d', '3d', 'geometry']),
  capabilities: z.array(z.enum(capabilities)).max(32),
  recovery: Frame.optional(),
});
export type Hello = z.infer<typeof Hello>;
const check = { baseRevision: seq, eventSequence: seq };
const snapshot = { spec: GraphSpec, nativeState: Frame.shape.nativeState };
export const Command = z.discriminatedUnion('method', [
  z.strictObject({ method: z.literal('hydrate'), revision: seq, ...snapshot }),
  z.strictObject({ method: z.literal('read') }),
  z.strictObject({
    method: z.literal('apply'),
    ...check,
    spec: GraphSpec,
    operations: z.array(Operation).min(1).max(LIMITS.maxOperationsPerBatch),
    strict: z.boolean(),
  }),
  z.strictObject({ method: z.literal('restore'), ...check, ...snapshot }),
  z.strictObject({ method: z.literal('evaluate'), ...check, latex: z.string().min(1).max(16384) }),
  z.strictObject({
    method: z.literal('screenshot'),
    ...check,
    options: z.strictObject({
      width: z.int().min(1).max(4096).optional(),
      height: z.int().min(1).max(4096).optional(),
      targetPixelRatio: z.number().min(0.25).max(4).optional(),
      mathBounds: Bounds.optional(),
      format: z.enum(['svg', 'png']).optional(),
    }),
  }),
]);
export type Command = z.infer<typeof Command>;
export const Reply = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('state'),
    frame: Frame,
    eventSequence: seq,
    rejected: Analysis.optional(),
  }),
  z.strictObject({ kind: z.literal('unchanged'), eventSequence: seq }),
  z.strictObject({
    kind: z.literal('evaluation'),
    value: z.union([z.number(), z.array(z.number()).max(100000), z.null()]),
  }),
  z.strictObject({
    kind: z.literal('image'),
    data: z
      .base64()
      .min(4)
      .max(MAX_BYTES - 1024),
  }),
  z.strictObject({
    kind: z.literal('failure'),
    code: z.string().max(60),
    message: z.string().max(1000),
  }),
]);
export type Reply = z.infer<typeof Reply>;
export const Incoming = z.discriminatedUnion('type', [
  z.strictObject({ ...envelope, type: z.literal('response'), requestId: z.uuid(), result: Reply }),
  z.strictObject({ ...envelope, type: z.literal('event.stateChanged'), ...check }),
  z.strictObject({ ...envelope, type: z.literal('event.heartbeat') }),
]);
export const Outgoing = z.discriminatedUnion('type', [
  z.strictObject({ ...envelope, type: z.literal('request'), requestId: z.uuid(), params: Command }),
  z.strictObject({
    ...envelope,
    type: z.literal('graph.committed'),
    revision: seq,
    eventSequence: seq,
    paused: z.boolean(),
    actor: z.string(),
    action: z.string(),
    status: z.string(),
  }),
]);
export type Notice = {
  revision: number;
  eventSequence: number;
  paused: boolean;
  actor: string;
  action: string;
  status: string;
};
export interface Adapter {
  hello: Hello;
  request(command: Command): Promise<Reply>;
  notify(notice: Notice): void;
  disconnect(reason: string): void;
}

export class Fault extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
export function errors(analysis: Frame['analysis']) {
  return Object.entries(analysis)
    .filter(([, a]) => a.isError)
    .map(([id, a]) => ({ id, message: a.errorMessage || 'Invalid expression' }));
}
