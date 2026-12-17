import { join } from 'node:path';
import * as protobuf from 'protobufjs';

// OTLP/HTTP Protobuf codec (contracts/otlp-profile.yaml, ADR-PL-003). The .proto files are a
// vendored subset of opentelemetry-proto v1.3.2 in apps/api/proto.

const root = new protobuf.Root();
root.resolvePath = (_origin, target) => join(__dirname, '..', '..', 'proto', target.replace(/^.*[\\/]/, ''));
root.loadSync('collector.proto', { keepCase: true });
root.resolveAll();

const type = (name: string): protobuf.Type => root.lookupType(`opentelemetry.proto.collector.v1.${name}`);

export const SIGNALS = {
  metrics: { request: type('ExportMetricsServiceRequest'), response: type('ExportMetricsServiceResponse') },
  logs: { request: type('ExportLogsServiceRequest'), response: type('ExportLogsServiceResponse') },
  traces: { request: type('ExportTraceServiceRequest'), response: type('ExportTraceServiceResponse') },
} as const;
export type Signal = keyof typeof SIGNALS;

const rpcStatus = type('RpcStatus');

// Decoded messages use snake_case field names, 64-bit integers as decimal strings and bytes as Buffer.
const TO_OBJECT: protobuf.IConversionOptions = { longs: String, enums: Number, bytes: Buffer, defaults: true, oneofs: true };

export class UndecodableBody extends Error {}

export function decodeRequest<T>(signal: Signal, body: Buffer): T {
  const message = SIGNALS[signal].request;
  try {
    return message.toObject(message.decode(body), TO_OBJECT) as T;
  } catch {
    throw new UndecodableBody(`Body is not a valid ${message.name}`);
  }
}

export function encodeResponse(signal: Signal, rejected: number, errorMessage: string): Buffer {
  const message = SIGNALS[signal].response;
  const field = { metrics: 'rejected_data_points', logs: 'rejected_log_records', traces: 'rejected_spans' }[signal];
  // A full success leaves partial_success unset.
  const payload = rejected > 0 ? { partial_success: { [field]: rejected, error_message: errorMessage } } : {};
  return Buffer.from(message.encode(message.fromObject(payload)).finish());
}

// google.rpc.Status for 4xx/5xx bodies; `code` is the gRPC status code that matches the HTTP status.
const GRPC_CODES: Record<number, number> = { 400: 3, 401: 16, 403: 7, 404: 5, 405: 12, 413: 8, 415: 3, 429: 8, 503: 14 };
export function encodeStatus(httpStatus: number, message: string): Buffer {
  return Buffer.from(rpcStatus.encode(rpcStatus.fromObject({ code: GRPC_CODES[httpStatus] ?? 13, message })).finish());
}

// OTLP model, as decoded.
export interface KeyValue {
  key: string;
  value: AnyValue | null;
}
export interface AnyValue {
  value?: 'string_value' | 'bool_value' | 'int_value' | 'double_value' | 'array_value' | 'kvlist_value' | 'bytes_value';
  string_value?: string;
  bool_value?: boolean;
  int_value?: string;
  double_value?: number;
  array_value?: { values: AnyValue[] };
  kvlist_value?: { values: KeyValue[] };
  bytes_value?: Buffer;
}
export interface Resource {
  attributes: KeyValue[];
}
export interface Scope {
  name: string;
  version: string;
}

// AnyValue as JSON: int64 becomes a number when it is safe, otherwise a decimal string; bytes are base64.
export function anyValueToJson(value: AnyValue | null | undefined): unknown {
  if (!value?.value) return null;
  switch (value.value) {
    case 'string_value':
      return value.string_value;
    case 'bool_value':
      return value.bool_value;
    case 'int_value': {
      const n = Number(value.int_value);
      return Number.isSafeInteger(n) ? n : value.int_value;
    }
    case 'double_value':
      return Number.isFinite(value.double_value) ? value.double_value : String(value.double_value);
    case 'array_value':
      return (value.array_value?.values ?? []).map(anyValueToJson);
    case 'kvlist_value':
      return attributesToJson(value.kvlist_value?.values ?? []);
    case 'bytes_value':
      return value.bytes_value?.toString('base64') ?? '';
  }
}

export function attributesToJson(attributes: KeyValue[]): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const { key, value } of attributes) result[key] = anyValueToJson(value);
  return result;
}

const NANOS_PER_MS = 1_000_000n;

// fixed64 nanoseconds since the epoch; 0 means "not set".
export function nanosToDate(nanos: string | undefined): Date | null {
  if (!nanos || nanos === '0') return null;
  return new Date(Number(BigInt(nanos) / NANOS_PER_MS));
}

// Trace and span IDs: lowercase hex of the exact length, never all zeros.
export function idToHex(id: Buffer | undefined, bytes: 16 | 8): string | null {
  if (!id || id.length !== bytes || id.every((b) => b === 0)) return null;
  return id.toString('hex');
}
