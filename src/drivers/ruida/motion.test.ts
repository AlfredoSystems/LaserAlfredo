import { describe, expect, it } from 'vitest';
import { HL1060_BED } from '../../model/bed';
import { machinePointInBed, MotionRefused, planFrame, planJog } from './motion';

describe('planJog', () => {
  it('moves in document directions for a rear-left machine zero', () => {
    const target = planJog({ xUm: 153164, yUm: 51401 }, 10, -5, HL1060_BED, 'top-left');
    expect(target).toEqual({ xUm: 163164, yUm: 46401 });
  });

  it('flips the axes the machine zero flips', () => {
    expect(planJog({ xUm: 100000, yUm: 100000 }, 10, 0, HL1060_BED, 'top-right')).toEqual({ xUm: 90000, yUm: 100000 });
    expect(planJog({ xUm: 100000, yUm: 100000 }, 0, 10, HL1060_BED, 'bottom-left')).toEqual({ xUm: 100000, yUm: 90000 });
    expect(planJog({ xUm: 100000, yUm: 100000 }, 10, 10, HL1060_BED, 'bottom-right')).toEqual({ xUm: 90000, yUm: 90000 });
  });

  it('refuses a jog that leaves the bed, in any direction', () => {
    expect(() => planJog({ xUm: 995000, yUm: 300000 }, 10, 0, HL1060_BED, 'top-left')).toThrow(MotionRefused);
    expect(() => planJog({ xUm: 5000, yUm: 300000 }, -10, 0, HL1060_BED, 'top-left')).toThrow(MotionRefused);
    expect(() => planJog({ xUm: 500000, yUm: 2000, }, 0, -10, HL1060_BED, 'top-left')).toThrow(/outside/);
    expect(() => planJog({ xUm: 500000, yUm: 598000 }, 0, 10, HL1060_BED, 'top-left')).toThrow(MotionRefused);
    expect(() => planJog({ xUm: 0, yUm: 0 }, Number.NaN, 0, HL1060_BED, 'top-left')).toThrow(MotionRefused);
  });

  it('allows landing exactly on the bed edge', () => {
    expect(planJog({ xUm: 990000, yUm: 300000 }, 10, 0, HL1060_BED, 'top-left')).toEqual({ xUm: 1000000, yUm: 300000 });
  });
});

describe('planFrame', () => {
  const bounds = { minX: 10, minY: 10, maxX: 60, maxY: 40 };

  it('traces the box clockwise from the top-left corner and returns to it', () => {
    expect(planFrame(bounds, HL1060_BED, 'top-left')).toEqual([
      { xUm: 10000, yUm: 10000 },
      { xUm: 60000, yUm: 10000 },
      { xUm: 60000, yUm: 40000 },
      { xUm: 10000, yUm: 40000 },
      { xUm: 10000, yUm: 10000 },
    ]);
  });

  it('maps through the machine zero like the job encoder does', () => {
    const corners = planFrame(bounds, HL1060_BED, 'top-right');
    expect(corners[0]).toEqual({ xUm: 990000, yUm: 10000 });
    expect(corners[2]).toEqual({ xUm: 940000, yUm: 40000 });
  });

  it('refuses a box that leaves the bed', () => {
    expect(() => planFrame({ minX: -1, minY: 0, maxX: 50, maxY: 50 }, HL1060_BED, 'top-left')).toThrow(MotionRefused);
    expect(() => planFrame({ minX: 0, minY: 0, maxX: 1000.01, maxY: 50 }, HL1060_BED, 'top-left')).toThrow(/Frame/);
  });
});

describe('machinePointInBed', () => {
  it('checks machine micrometres against the bed', () => {
    expect(machinePointInBed({ xUm: 0, yUm: 0 }, HL1060_BED)).toBe(true);
    expect(machinePointInBed({ xUm: 1000000, yUm: 600000 }, HL1060_BED)).toBe(true);
    expect(machinePointInBed({ xUm: 1000001, yUm: 0 }, HL1060_BED)).toBe(false);
    expect(machinePointInBed({ xUm: 0, yUm: -1 }, HL1060_BED)).toBe(false);
  });
});
