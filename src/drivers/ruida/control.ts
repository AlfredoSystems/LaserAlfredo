import { encodeInt35, encodeSpeedMmS, mmToMicrometres } from './encode';

/**
 * Live-control commands, plain (unscrambled) bytes. Every command here was
 * exercised on our RDC6445S on 2026-11-19 with the laser disabled; see
 * docs/ruida-protocol.md sections 9.4a to 9.4c. None of them returns a byte.
 */

export type Axis = 'x' | 'y';

const MOVE_PREFIX = 0xd9;
const AXIS_BYTE: Record<Axis, number> = { x: 0x00, y: 0x01 };
/** Option byte: the coordinate is a target in machine micrometres. */
const OPT_ABSOLUTE = 0x00;
/** Option byte: the coordinate is a signed offset from the current position. */
const OPT_RELATIVE = 0x02;
const MOVE_LENGTH = 8;
const SPEED_PREFIX = [0xc9, 0x02] as const;
const SPEED_LENGTH = 7;

/** Bits set in the status word (`04 00`) while the head is moving: idle 0x08000000, moving 0x0D028000. */
export const RUIDA_STATUS_MOVING_MASK = 0x05028000;
/** Status word seen after a move was cut short by the stop command. */
export const RUIDA_STATUS_STOPPED = 0x08100000;

/** `D8 01`: stops the current motion within about a second. Does not pause or resume jobs. */
export function encodeStop(): Uint8Array {
  return new Uint8Array([0xd8, 0x01]);
}

/** True when `plain` is exactly the stop command. */
export function isStop(plain: Uint8Array): boolean {
  const stop = encodeStop();
  return plain.length === stop.length && stop.every((b, i) => plain[i] === b);
}

/** `D9 <axis> 00 <int35>`: move one axis to an absolute machine coordinate, laser off. */
export function encodeMoveAbsolute(axis: Axis, mm: number): Uint8Array {
  return new Uint8Array([MOVE_PREFIX, AXIS_BYTE[axis], OPT_ABSOLUTE, ...encodeInt35(mmToMicrometres(mm))]);
}

/** `D9 <axis> 02 <int35>`: move one axis by a signed offset, laser off. */
export function encodeMoveRelative(axis: Axis, mm: number): Uint8Array {
  return new Uint8Array([MOVE_PREFIX, AXIS_BYTE[axis], OPT_RELATIVE, ...encodeInt35(mmToMicrometres(mm))]);
}

/** True for a single-axis move with the absolute or relative option (never the red-pointer options). */
export function isMove(plain: Uint8Array): boolean {
  return (
    plain.length === MOVE_LENGTH &&
    plain[0] === MOVE_PREFIX &&
    (plain[1] === AXIS_BYTE.x || plain[1] === AXIS_BYTE.y) &&
    (plain[2] === OPT_ABSOLUTE || plain[2] === OPT_RELATIVE) &&
    plain.subarray(3).every((b) => b <= 0x7f)
  );
}

/**
 * `C9 02 <speed>`: speed for the moves that follow, in µm/s. A runtime
 * value only; the controller's stored manual speeds are untouched.
 */
export function encodeSpeed(mmPerSecond: number): Uint8Array {
  if (!Number.isFinite(mmPerSecond) || mmPerSecond <= 0) {
    throw new RangeError(`Speed ${mmPerSecond} mm/s must be positive.`);
  }
  return new Uint8Array([...SPEED_PREFIX, ...encodeSpeedMmS(mmPerSecond)]);
}

export function isSpeed(plain: Uint8Array): boolean {
  return (
    plain.length === SPEED_LENGTH &&
    plain[0] === SPEED_PREFIX[0] &&
    plain[1] === SPEED_PREFIX[1] &&
    plain.subarray(2).every((b) => b <= 0x7f)
  );
}

/** True while the controller reports motion in its status word. */
export function isMovingStatus(status: number): boolean {
  return (status & RUIDA_STATUS_MOVING_MASK) !== 0;
}

/**
 * Status word while a streamed job runs: `0x28018401`; paused: `0x28018403`;
 * finished or stopped: `0x28010600` (2026-11-21). Bit 0 is "job running",
 * bit 1 is "paused". Neither bit is set during manual moves (`0x0D028000`).
 */
export const RUIDA_STATUS_JOB_RUNNING_BIT = 0x01;
export const RUIDA_STATUS_JOB_PAUSED_BIT = 0x02;

export function isJobRunningStatus(status: number): boolean {
  return (status & RUIDA_STATUS_JOB_RUNNING_BIT) !== 0;
}

export function isJobPausedStatus(status: number): boolean {
  return (status & RUIDA_STATUS_JOB_PAUSED_BIT) !== 0;
}

/** `D8 02`: pauses a running job (head freezes within about 200 ms). No effect on manual moves. */
export function encodePause(): Uint8Array {
  return new Uint8Array([0xd8, 0x02]);
}

/** `D8 03`: resumes a paused job. No effect after a stop. */
export function encodeResume(): Uint8Array {
  return new Uint8Array([0xd8, 0x03]);
}

function equals(plain: Uint8Array, expected: Uint8Array): boolean {
  return plain.length === expected.length && expected.every((b, i) => plain[i] === b);
}

export function isPause(plain: Uint8Array): boolean {
  return equals(plain, encodePause());
}

export function isResume(plain: Uint8Array): boolean {
  return equals(plain, encodeResume());
}
