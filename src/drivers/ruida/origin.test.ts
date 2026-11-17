import { describe, expect, it } from 'vitest';
import { HL1060_BED } from '../../model/bed';
import { jobPointToMachineUm, machineUmToJobPoint, type RuidaOrigin } from './job';

const ORIGINS: readonly RuidaOrigin[] = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];

describe('machineUmToJobPoint', () => {
  it('inverts jobPointToMachineUm for every machine zero', () => {
    for (const origin of ORIGINS) {
      for (const point of [
        { x: 0, y: 0 },
        { x: 123.456, y: 78.9 },
        { x: 1000, y: 600 },
      ]) {
        const back = machineUmToJobPoint(jobPointToMachineUm(point, HL1060_BED, origin), HL1060_BED, origin);
        expect(back.x).toBeCloseTo(point.x, 6);
        expect(back.y).toBeCloseTo(point.y, 6);
      }
    }
  });

  it('maps the position read from the controller after the measured jog', () => {
    const reported = { xUm: 206203, yUm: 101314 };
    expect(machineUmToJobPoint(reported, HL1060_BED, 'top-left')).toEqual({ x: 206.203, y: 101.314 });
    expect(machineUmToJobPoint(reported, HL1060_BED, 'top-right')).toEqual({ x: 1000 - 206.203, y: 101.314 });
    expect(machineUmToJobPoint(reported, HL1060_BED, 'bottom-right')).toEqual({ x: 1000 - 206.203, y: 600 - 101.314 });
  });
});
