import { describe, expect, it } from 'vitest';
import {
  encodeMoveAbsolute,
  encodeMoveRelative,
  encodeSpeed,
  encodeStop,
  isMove,
  isMovingStatus,
  isSpeed,
  isStop,
  RUIDA_STATUS_STOPPED,
} from './control';

/** Plain bytes captured in docs/probes/ruida-usb-motion.log (2026-11-19). */
describe('live-control encoders match the bytes sent to the machine', () => {
  it('relative moves, positive and negative', () => {
    expect([...encodeMoveRelative('x', 20)]).toEqual([0xd9, 0x00, 0x02, 0x00, 0x00, 0x01, 0x1c, 0x20]);
    expect([...encodeMoveRelative('x', -20)]).toEqual([0xd9, 0x00, 0x02, 0x7f, 0x7f, 0x7e, 0x63, 0x60]);
    expect([...encodeMoveRelative('y', 20)]).toEqual([0xd9, 0x01, 0x02, 0x00, 0x00, 0x01, 0x1c, 0x20]);
    expect([...encodeMoveRelative('x', -8.437)]).toEqual([0xd9, 0x00, 0x02, 0x7f, 0x7f, 0x7f, 0x3e, 0x0b]);
  });

  it('absolute moves', () => {
    expect([...encodeMoveAbsolute('x', 460.492)]).toEqual([0xd9, 0x00, 0x00, 0x00, 0x00, 0x1c, 0x0d, 0x4c]);
    expect([...encodeMoveAbsolute('x', 153.164)]).toEqual([0xd9, 0x00, 0x00, 0x00, 0x00, 0x09, 0x2c, 0x4c]);
  });

  it('speed', () => {
    expect([...encodeSpeed(20)]).toEqual([0xc9, 0x02, 0x00, 0x00, 0x01, 0x1c, 0x20]);
    expect([...encodeSpeed(100)]).toEqual([0xc9, 0x02, 0x00, 0x00, 0x06, 0x0d, 0x20]);
    expect([...encodeSpeed(200)]).toEqual([0xc9, 0x02, 0x00, 0x00, 0x0c, 0x1a, 0x40]);
    expect(() => encodeSpeed(0)).toThrow(RangeError);
    expect(() => encodeSpeed(-5)).toThrow(RangeError);
  });

  it('stop', () => {
    expect([...encodeStop()]).toEqual([0xd8, 0x01]);
  });
});

describe('command recognisers', () => {
  it('accept exactly the verified forms', () => {
    expect(isMove(encodeMoveRelative('x', 1))).toBe(true);
    expect(isMove(encodeMoveAbsolute('y', 1))).toBe(true);
    expect(isSpeed(encodeSpeed(50))).toBe(true);
    expect(isStop(encodeStop())).toBe(true);
  });

  it('reject the red-pointer options, other axes, pause, resume and start', () => {
    const pointer = encodeMoveRelative('x', 1);
    pointer[2] = 0x03;
    expect(isMove(pointer)).toBe(false);
    const absPointer = encodeMoveRelative('x', 1);
    absPointer[2] = 0x01;
    expect(isMove(absPointer)).toBe(false);
    const zAxis = encodeMoveRelative('x', 1);
    zAxis[1] = 0x02;
    expect(isMove(zAxis)).toBe(false);
    expect(isMove(new Uint8Array([0xd9, 0x00, 0x02, 0, 0, 0, 0]))).toBe(false);
    expect(isStop(new Uint8Array([0xd8, 0x00]))).toBe(false);
    expect(isStop(new Uint8Array([0xd8, 0x02]))).toBe(false);
    expect(isStop(new Uint8Array([0xd8, 0x03]))).toBe(false);
    expect(isSpeed(new Uint8Array([0xc9, 0x04, 0, 0, 0, 0, 0]))).toBe(false);
  });
});

describe('status word', () => {
  it('tells moving from idle and stopped, as measured', () => {
    expect(isMovingStatus(0x0d028000)).toBe(true);
    expect(isMovingStatus(0x08000000)).toBe(false);
    expect(isMovingStatus(RUIDA_STATUS_STOPPED)).toBe(false);
  });
});
