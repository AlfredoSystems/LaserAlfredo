import { describe, expect, it } from 'vitest';
import {
  encodePause,
  encodeResume,
  isJobPausedStatus,
  isJobRunningStatus,
  isMovingStatus,
  isPause,
  isResume,
} from './control';
import { buildRuidaCommands } from './job';
import { JobStreamRefused, validateJobStream } from './jobStream';
import { RECTANGLE_JOB, TEST_OPTIONS, TWO_LAYER_JOB } from './testJobs';

describe('validateJobStream', () => {
  it('accepts what the encoder writes and reports its highest power', () => {
    const plain = buildRuidaCommands(TWO_LAYER_JOB, TEST_OPTIONS);
    const result = validateJobStream(plain, { maxPowerCapPct: 100 });
    expect(result.commandCount).toBeGreaterThan(50);
    expect(result.maxPowerPct).toBeCloseTo(64.99, 1);
  });

  it('accepts a dry run under any cap, including 0', () => {
    const plain = buildRuidaCommands(TWO_LAYER_JOB, { ...TEST_OPTIONS, dryRun: true });
    expect(validateJobStream(plain, { maxPowerCapPct: 0 }).maxPowerPct).toBe(0);
  });

  it('refuses a job whose power is above the cap', () => {
    const plain = buildRuidaCommands(TWO_LAYER_JOB, TEST_OPTIONS);
    expect(() => validateJobStream(plain, { maxPowerCapPct: 60 })).toThrow(/64\.99 % power, above the 60 % cap/);
    // Encoded with the same cap it passes: the encoder clamps, the gate checks.
    const capped = buildRuidaCommands(TWO_LAYER_JOB, { ...TEST_OPTIONS, maxPowerCapPct: 60 });
    expect(validateJobStream(capped, { maxPowerCapPct: 60 }).maxPowerPct).toBeLessThanOrEqual(60);
  });

  it('refuses streams that do not start with our preamble or end with D7', () => {
    const plain = buildRuidaCommands(RECTANGLE_JOB, TEST_OPTIONS);
    expect(() => validateJobStream(plain.subarray(1), { maxPowerCapPct: 100 })).toThrow(JobStreamRefused);
    expect(() => validateJobStream(plain.subarray(0, plain.length - 1), { maxPowerCapPct: 100 })).toThrow(/D7/);
    expect(() => validateJobStream(new Uint8Array([0xd8, 0x00]), { maxPowerCapPct: 100 })).toThrow(/too short/);
  });

  it('refuses a stream with a command the driver does not know', () => {
    const plain = buildRuidaCommands(RECTANGLE_JOB, TEST_OPTIONS);
    const tampered = new Uint8Array([...plain.subarray(0, plain.length - 1), 0xe8, 0x02, 0xd7]);
    expect(() => validateJobStream(tampered, { maxPowerCapPct: 100 })).toThrow(/does not know: UNKNOWN \| e8 02/);
  });

  it('refuses a stream with a truncated command', () => {
    const plain = buildRuidaCommands(RECTANGLE_JOB, TEST_OPTIONS);
    const tampered = new Uint8Array([...plain.subarray(0, plain.length - 1), 0x88, 0x00, 0x00, 0xd7]);
    expect(() => validateJobStream(tampered, { maxPowerCapPct: 100 })).toThrow(/MALFORMED/);
  });
});

describe('job control commands and status bits', () => {
  it('encode pause and resume and recognise them exactly', () => {
    expect([...encodePause()]).toEqual([0xd8, 0x02]);
    expect([...encodeResume()]).toEqual([0xd8, 0x03]);
    expect(isPause(encodePause())).toBe(true);
    expect(isResume(encodeResume())).toBe(true);
    expect(isPause(encodeResume())).toBe(false);
    expect(isResume(new Uint8Array([0xd8, 0x03, 0x00]))).toBe(false);
  });

  it('read the status words seen while a streamed job ran', () => {
    expect(isJobRunningStatus(0x28018401)).toBe(true);
    expect(isJobPausedStatus(0x28018401)).toBe(false);
    expect(isJobRunningStatus(0x28018403)).toBe(true);
    expect(isJobPausedStatus(0x28018403)).toBe(true);
    expect(isJobRunningStatus(0x28010600)).toBe(false);
    expect(isJobPausedStatus(0x28010600)).toBe(false);
    // Manual moves set neither bit.
    expect(isJobRunningStatus(0x0d028000)).toBe(false);
    expect(isMovingStatus(0x0d028000)).toBe(true);
    expect(isJobRunningStatus(0x08000000)).toBe(false);
  });
});
