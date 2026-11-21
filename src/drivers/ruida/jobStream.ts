import { describeRuidaCommands } from './describe';
import { decodePowerPct } from './encode';

/**
 * The gate a job must pass before its bytes are streamed to the controller.
 * Verified 2026-11-21: writing an `.rd` command stream to the USB port runs
 * it at once (nothing is stored); `D8 02`/`D8 03` pause and resume it and
 * `D8 01` aborts it and returns the head.
 *
 * A stream is accepted only when it is exactly what `buildRuidaCommands`
 * writes: our preamble, known commands throughout, `D7` at the end, and no
 * power value above the cap the user chose. Anything else is refused.
 */

/** The fixed opening every job from this driver starts with (docs/ruida-protocol.md 4.1). */
export const JOB_PREAMBLE: readonly number[] = [0xd8, 0x10, 0xf0, 0xe6, 0x01, 0xf1, 0x02, 0x00, 0xd8, 0x00];
const END_OF_FILE = 0xd7;
/** Rounding slack: the encoder rounds power down, so a value can never exceed the cap by this much. */
const POWER_TOLERANCE_PCT = 0.01;

/** `C6 <sub> <power>` subcommands that carry a 2-byte power right after the subcommand. */
const DIRECT_POWER_SUBS = new Set([0x01, 0x02, 0x21, 0x22, 0x05, 0x06, 0x07, 0x08, 0x50, 0x51, 0x55, 0x56]);
/** `C6 <sub> <layer> <power>` subcommands with a layer index before the power. */
const LAYER_POWER_SUBS = new Set([0x31, 0x32, 0x41, 0x42, 0x35, 0x36, 0x37, 0x38]);

export class JobStreamRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JobStreamRefused';
  }
}

export interface JobStreamLimits {
  /** Highest power any command may carry, in percent. */
  readonly maxPowerCapPct: number;
}

/** Splits a plain command stream at every byte with its top bit set. */
function* commands(plain: Uint8Array): Generator<Uint8Array> {
  let start = 0;
  for (let i = 1; i <= plain.length; i++) {
    if (i === plain.length || (plain[i] ?? 0) >= 0x80) {
      if (i > start) yield plain.subarray(start, i);
      start = i;
    }
  }
}

/**
 * Checks a plain (unscrambled) job stream and returns its statistics.
 * Throws `JobStreamRefused` with the first problem found.
 */
export function validateJobStream(plain: Uint8Array, limits: JobStreamLimits): { commandCount: number; maxPowerPct: number } {
  if (!Number.isFinite(limits.maxPowerCapPct)) throw new JobStreamRefused('The power cap is not a number.');
  const cap = Math.min(100, Math.max(0, limits.maxPowerCapPct));
  if (plain.length < JOB_PREAMBLE.length + 1) throw new JobStreamRefused('The job is too short to be a Ruida file.');
  for (let i = 0; i < JOB_PREAMBLE.length; i++) {
    if (plain[i] !== JOB_PREAMBLE[i]) {
      throw new JobStreamRefused('The job does not start with the preamble this driver writes.');
    }
  }
  if (plain[plain.length - 1] !== END_OF_FILE) throw new JobStreamRefused('The job does not end with D7 (end of file).');

  const bad = describeRuidaCommands(plain).find(
    (line) => line.startsWith('UNKNOWN') || line.startsWith('MALFORMED') || line.startsWith('STRAY DATA'),
  );
  if (bad) throw new JobStreamRefused(`The job contains a command this driver does not know: ${bad}`);

  let commandCount = 0;
  let maxPowerPct = 0;
  for (const command of commands(plain)) {
    commandCount += 1;
    if (command[0] !== 0xc6) continue;
    const sub = command[1] ?? -1;
    let power: Uint8Array | null = null;
    if (DIRECT_POWER_SUBS.has(sub) && command.length === 4) power = command.subarray(2, 4);
    else if (LAYER_POWER_SUBS.has(sub) && command.length === 5) power = command.subarray(3, 5);
    if (!power) continue;
    const pct = decodePowerPct(power);
    maxPowerPct = Math.max(maxPowerPct, pct);
    if (pct > cap + POWER_TOLERANCE_PCT) {
      throw new JobStreamRefused(`The job asks for ${pct.toFixed(2)} % power, above the ${cap} % cap.`);
    }
  }
  return { commandCount, maxPowerPct };
}
