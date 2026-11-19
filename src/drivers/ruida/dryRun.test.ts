import { describe, expect, it } from 'vitest';
import { describeRuidaCommands } from './describe';
import { buildRuidaCommands } from './job';
import { RECTANGLE_JOB, TEST_OPTIONS, TWO_LAYER_JOB } from './testJobs';

describe('dry-run encoding', () => {
  const live = describeRuidaCommands(buildRuidaCommands(TWO_LAYER_JOB, TEST_OPTIONS));
  const dry = describeRuidaCommands(buildRuidaCommands(TWO_LAYER_JOB, { ...TEST_OPTIONS, dryRun: true }));

  it('writes every cut as a laser-off move', () => {
    expect(live.filter((line) => line.startsWith('Cut abs')).length).toBeGreaterThan(0);
    expect(dry.some((line) => line.startsWith('Cut abs'))).toBe(false);
    expect(dry.filter((line) => line.startsWith('Move abs')).length).toBe(
      live.filter((line) => line.startsWith('Cut abs') || line.startsWith('Move abs')).length,
    );
  });

  it('writes every power as 0 %', () => {
    const powers = dry.filter((line) => /power/i.test(line));
    expect(powers.length).toBeGreaterThan(0);
    for (const line of powers) expect(line).toMatch(/ 0\.00%/);
    // The same job encoded live carries real power values (65 % rounds down to 64.99 %).
    expect(live.some((line) => /Layer laser 1 max power 1 64\.99%/.test(line))).toBe(true);
  });

  it('keeps speeds, layer order, passes and coordinates identical', () => {
    const strip = (lines: string[]) =>
      lines
        .filter((line) => !/power/i.test(line))
        .map((line) => line.replace(/^Cut abs/, 'Move abs').replace(/\| a8/, '| 88'));
    expect(strip(dry)).toEqual(strip(live));
  });

  it('cannot be raised above 0 % by the power cap', () => {
    const capped = describeRuidaCommands(
      buildRuidaCommands(RECTANGLE_JOB, { ...TEST_OPTIONS, dryRun: true, maxPowerCapPct: 100 }),
    );
    expect(capped.filter((line) => /power/i.test(line)).every((line) => / 0\.00%/.test(line))).toBe(true);
  });
});
