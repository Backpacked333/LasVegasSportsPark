import { randomBytes } from 'node:crypto';

let lastMs = -1;
let sequence = 0;

/**
 * Time-ordered UUID (version 7). Used for every application-generated identifier so that
 * primary-key indexes stay append-mostly and identifiers sort by creation time. Ids this process
 * makes within one millisecond sort in the order they were made, because the twelve bits after the
 * version count them (RFC 9562 §6.2, method 1): the outbox handles the facts of one instant in the
 * order of their ids (§4.12). The count starts at random below 2048, which leaves room for more
 * ids than one millisecond can hold.
 */
export function newId(now: number = Date.now()): string {
  const bytes = randomBytes(16);
  sequence = now === lastMs ? sequence + 1 : bytes.readUInt16BE(6) & 0x7ff;
  lastMs = now;
  const ts = BigInt(now);
  bytes[0] = Number((ts >> 40n) & 0xffn);
  bytes[1] = Number((ts >> 32n) & 0xffn);
  bytes[2] = Number((ts >> 24n) & 0xffn);
  bytes[3] = Number((ts >> 16n) & 0xffn);
  bytes[4] = Number((ts >> 8n) & 0xffn);
  bytes[5] = Number(ts & 0xffn);
  bytes[6] = ((sequence >> 8) & 0x0f) | 0x70;
  bytes[7] = sequence & 0xff;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** Branded identifier helper: `type PersonId = Id<'Person'>` keeps ids from being mixed up at compile time. */
export type Id<TBrand extends string> = string & { readonly __brand?: TBrand };
