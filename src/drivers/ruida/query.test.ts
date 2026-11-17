import { describe, expect, it } from 'vitest';
import { encodeStop, isStop } from './control';
import {
  encodeQuery,
  isQuery,
  micrometresToMm,
  parseReply,
  RUIDA_PARAMS,
  RUIDA_UNKNOWN_PARAM_VALUE,
  RuidaReplyError,
} from './query';
import { RUIDA_MAGIC_644X, swizzle, unswizzle } from './swizzle';

/** Bytes captured on the RDC6445S on 2026-11-14 (docs/probes/ruida-usb-probe.log). */
const CAPTURED = {
  cardIdWire: [0xd4, 0x89, 0x0d, 0xf7],
  cardIdReplyWire: [0xd4, 0x09, 0x0d, 0xf7, 0x0f, 0xc1, 0x49, 0xfb, 0x99],
  versionReplyPlain: [
    0xda, 0x01, 0x05, 0x7f, 0x52, 0x44, 0x4c, 0x43, 0x2d, 0x56, 0x32, 0x36, 0x2e, 0x30, 0x31, 0x2e, 0x31, 0x36, 0x00,
  ],
  statusReplyPlain: [0xda, 0x01, 0x04, 0x00, 0x00, 0x40, 0x40, 0x00, 0x00],
  positionXBefore: [0xda, 0x01, 0x04, 0x21, 0x00, 0x00, 0x06, 0x6f, 0x78],
  positionXAfter: [0xda, 0x01, 0x04, 0x21, 0x00, 0x00, 0x0c, 0x4a, 0x7b],
  unknownParam: [0xda, 0x01, 0x00, 0x02, 0x0f, 0x11, 0x64, 0x00, 0x00],
};

describe('encodeQuery', () => {
  it('writes DA 00 plus the address and scrambles to the bytes seen on the wire', () => {
    const plain = encodeQuery(RUIDA_PARAMS.cardId);
    expect([...plain]).toEqual([0xda, 0x00, 0x05, 0x7e]);
    expect([...swizzle(plain, RUIDA_MAGIC_644X)]).toEqual(CAPTURED.cardIdWire);
  });

  it('rejects address bytes with the top bit set', () => {
    expect(() => encodeQuery({ hi: 0x80, lo: 0, name: 'bad', kind: 'int35' })).toThrow(RangeError);
  });

  it('recognises only well-formed get-queries', () => {
    expect(isQuery(encodeQuery(RUIDA_PARAMS.positionX))).toBe(true);
    expect(isQuery(new Uint8Array([0xda, 0x01, 0x04, 0x21]))).toBe(false);
    expect(isQuery(new Uint8Array([0xda, 0x00, 0x04]))).toBe(false);
    expect(isQuery(new Uint8Array([0xd8, 0x00, 0x00, 0x00]))).toBe(false);
  });
});

describe('parseReply', () => {
  it('decodes the captured card ID reply after unscrambling', () => {
    const plain = unswizzle(new Uint8Array(CAPTURED.cardIdReplyWire), RUIDA_MAGIC_644X);
    const parsed = parseReply(plain, RUIDA_PARAMS.cardId);
    expect(parsed?.consumed).toBe(9);
    expect(parsed?.reply.value).toBe(0x79107910);
    expect(parsed?.reply.text).toBeNull();
  });

  it('decodes the firmware version as a string', () => {
    const parsed = parseReply(new Uint8Array(CAPTURED.versionReplyPlain), RUIDA_PARAMS.mainboardVersion);
    expect(parsed?.reply.text).toBe('RDLC-V26.01.16');
    expect(parsed?.reply.value).toBeNull();
    expect(parsed?.consumed).toBe(CAPTURED.versionReplyPlain.length);
  });

  it('decodes positions in micrometres, matching the jog measured on the machine', () => {
    const before = parseReply(new Uint8Array(CAPTURED.positionXBefore), RUIDA_PARAMS.positionX);
    const after = parseReply(new Uint8Array(CAPTURED.positionXAfter), RUIDA_PARAMS.positionX);
    expect(before?.reply.value).toBe(112632);
    expect(after?.reply.value).toBe(206203);
    expect(micrometresToMm((after?.reply.value ?? 0) - (before?.reply.value ?? 0))).toBeCloseTo(93.571, 3);
  });

  it('decodes the status word', () => {
    const parsed = parseReply(new Uint8Array(CAPTURED.statusReplyPlain), RUIDA_PARAMS.machineStatus);
    expect(parsed?.reply.value).toBe(0x08100000);
  });

  it('returns the sentinel for an unknown address', () => {
    const param = { hi: 0x00, lo: 0x02, name: 'unknown', kind: 'int35' } as const;
    expect(parseReply(new Uint8Array(CAPTURED.unknownParam), param)?.reply.value).toBe(RUIDA_UNKNOWN_PARAM_VALUE);
  });

  it('waits for more bytes while a reply is incomplete', () => {
    const full = new Uint8Array(CAPTURED.positionXAfter);
    for (let n = 0; n < full.length; n++) {
      expect(parseReply(full.subarray(0, n), RUIDA_PARAMS.positionX)).toBeNull();
    }
    const text = new Uint8Array(CAPTURED.versionReplyPlain);
    expect(parseReply(text.subarray(0, text.length - 1), RUIDA_PARAMS.mainboardVersion)).toBeNull();
  });

  it('leaves trailing bytes for the caller', () => {
    const plain = new Uint8Array([...CAPTURED.statusReplyPlain, 0xda, 0x01]);
    expect(parseReply(plain, RUIDA_PARAMS.machineStatus)?.consumed).toBe(9);
  });

  it('rejects a reply with the wrong header or address', () => {
    expect(() => parseReply(new Uint8Array([0xcc, 0x01, 0x04, 0x00, 0, 0, 0, 0, 0]), RUIDA_PARAMS.machineStatus)).toThrow(
      RuidaReplyError,
    );
    expect(() => parseReply(new Uint8Array(CAPTURED.statusReplyPlain), RUIDA_PARAMS.positionX)).toThrow(
      /expected 04 21/,
    );
  });

  it('rejects a value byte with the top bit set', () => {
    const bad = new Uint8Array([0xda, 0x01, 0x04, 0x21, 0x80, 0, 0, 0, 0]);
    expect(() => parseReply(bad, RUIDA_PARAMS.positionX)).toThrow(RuidaReplyError);
  });
});

describe('stop command', () => {
  it('is D8 01 and recognised exactly', () => {
    expect([...encodeStop()]).toEqual([0xd8, 0x01]);
    expect(isStop(encodeStop())).toBe(true);
    expect(isStop(new Uint8Array([0xd8, 0x00]))).toBe(false);
    expect(isStop(new Uint8Array([0xd8, 0x01, 0x00]))).toBe(false);
  });
});
