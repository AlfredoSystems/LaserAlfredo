import { decodeInt35 } from './encode';

/**
 * Read-only parameter queries, the one part of the live protocol verified on
 * our RDC6445S (docs/ruida-protocol.md section 9). A query is the plain
 * command `DA 00 <hi> <lo>`; the controller answers `DA 01 <hi> <lo>` followed
 * by one 5-byte int_35, or by a NUL-terminated ASCII string for the version.
 * Bytes here are unscrambled; the transport applies the swizzle.
 */

export const RUIDA_QUERY_PREFIX = 0xda;
const SUB_GET = 0x00;
const SUB_REPLY = 0x01;
const HEADER_LENGTH = 4;
const INT35_LENGTH = 5;

/** A parameter address: two 7-bit bytes, plus how its value is encoded. */
export interface RuidaParam {
  readonly hi: number;
  readonly lo: number;
  readonly name: string;
  readonly kind: 'int35' | 'string';
}

/** Parameters whose meaning was confirmed on our machine (2026-11-14). */
export const RUIDA_PARAMS = {
  /** Reads 0 on our machine. */
  machineType: { hi: 0x00, lo: 0x60, name: 'Machine type', kind: 'int35' },
  /** Bit meanings are not verified; the raw word is shown as-is. */
  machineStatus: { hi: 0x04, lo: 0x00, name: 'Machine status', kind: 'int35' },
  /** Current head X in µm from machine zero. */
  positionX: { hi: 0x04, lo: 0x21, name: 'X position', kind: 'int35' },
  /** Current head Y in µm from machine zero. */
  positionY: { hi: 0x04, lo: 0x31, name: 'Y position', kind: 'int35' },
  /** 0x79107910 on our machine. */
  cardId: { hi: 0x05, lo: 0x7e, name: 'Card ID', kind: 'int35' },
  /** "RDLC-V26.01.16" on our machine. */
  mainboardVersion: { hi: 0x05, lo: 0x7f, name: 'Mainboard version', kind: 'string' },
} as const satisfies Record<string, RuidaParam>;

/** Value every unknown address returns (`0F 11 64 00 00`). */
export const RUIDA_UNKNOWN_PARAM_VALUE = 0xf2390000;

/** Status bit S1 documents as "is moving". Not yet verified on our machine. */
export const RUIDA_STATUS_MOVING_BIT = 0x10;

export class RuidaReplyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuidaReplyError';
  }
}

export interface RuidaReply {
  readonly param: RuidaParam;
  /** Decoded int_35, or null for a string parameter. */
  readonly value: number | null;
  /** Decoded string, or null for a numeric parameter. */
  readonly text: string | null;
  /** The whole plain reply, header included. */
  readonly raw: Uint8Array;
}

function checkAddress(param: RuidaParam): void {
  for (const b of [param.hi, param.lo]) {
    if (!Number.isInteger(b) || b < 0 || b > 0x7f) {
      throw new RangeError(`Parameter address byte ${b} is not a 7-bit value.`);
    }
  }
}

/** Plain bytes of the get-query for `param`. */
export function encodeQuery(param: RuidaParam): Uint8Array {
  checkAddress(param);
  return new Uint8Array([RUIDA_QUERY_PREFIX, SUB_GET, param.hi, param.lo]);
}

/** True when `plain` is a well-formed get-query (the only read command). */
export function isQuery(plain: Uint8Array): boolean {
  return (
    plain.length === HEADER_LENGTH &&
    plain[0] === RUIDA_QUERY_PREFIX &&
    plain[1] === SUB_GET &&
    (plain[2] ?? 0x80) <= 0x7f &&
    (plain[3] ?? 0x80) <= 0x7f
  );
}

/** Where the reply to `param` ends in `plain`, or -1 when more bytes are needed. */
function replyEnd(plain: Uint8Array, param: RuidaParam): number {
  if (param.kind === 'string') {
    const nul = plain.indexOf(0x00, HEADER_LENGTH);
    return nul < 0 ? -1 : nul + 1;
  }
  return plain.length >= HEADER_LENGTH + INT35_LENGTH ? HEADER_LENGTH + INT35_LENGTH : -1;
}

/**
 * Parses the reply to a query for `param` from the front of `plain`
 * (unscrambled bytes). Returns null while the reply is still incomplete and
 * throws `RuidaReplyError` when the bytes cannot be that reply.
 */
export function parseReply(plain: Uint8Array, param: RuidaParam): { reply: RuidaReply; consumed: number } | null {
  checkAddress(param);
  if (plain.length < HEADER_LENGTH) return null;
  if (plain[0] !== RUIDA_QUERY_PREFIX || plain[1] !== SUB_REPLY) {
    throw new RuidaReplyError(`Expected a DA 01 reply, got ${hex(plain.subarray(0, 2))}.`);
  }
  if (plain[2] !== param.hi || plain[3] !== param.lo) {
    throw new RuidaReplyError(
      `Reply is for parameter ${hex(plain.subarray(2, 4))}, expected ${hex([param.hi, param.lo])}.`,
    );
  }
  const end = replyEnd(plain, param);
  if (end < 0) return null;
  const body = plain.subarray(HEADER_LENGTH, end);
  for (const b of body.subarray(0, body.length - (param.kind === 'string' ? 1 : 0))) {
    if (b > 0x7f) throw new RuidaReplyError(`Reply byte ${hex([b])} has its top bit set.`);
  }
  const raw = plain.slice(0, end);
  if (param.kind === 'string') {
    const text = String.fromCharCode(...body.subarray(0, body.length - 1));
    return { reply: { param, value: null, text, raw }, consumed: end };
  }
  return { reply: { param, value: decodeInt35(body), text: null, raw }, consumed: end };
}

/** Micrometres from the controller to millimetres. */
export function micrometresToMm(um: number): number {
  return um / 1000;
}

export function hex(bytes: ArrayLike<number>): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
}
