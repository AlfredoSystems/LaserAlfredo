import type { Bed } from '../../model/bed';
import { isInsideBed } from '../../model/bed';
import type { Bounds, Point } from '../../model/types';
import { jobPointToMachineUm, machineUmToJobPoint, type MachinePoint, type RuidaOrigin } from './job';

/**
 * Planning for manual moves. Pure: turns document-space intentions into
 * machine-coordinate targets and refuses anything that leaves the bed. The
 * transport only ever receives targets that passed through here.
 */

/** Speed used when tracing a job's bounding box. */
export const FRAME_SPEED_MM_S = 100;
/** Fastest jog the panel offers; the controller's own manual fast speed is 200 mm/s. */
export const MAX_JOG_SPEED_MM_S = 200;

export class MotionRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MotionRefused';
  }
}

function checkInBed(point: Point, bed: Bed, what: string): void {
  if (!isInsideBed(bed, point.x, point.y)) {
    throw new MotionRefused(
      `${what} would land at X ${point.x.toFixed(2)}, Y ${point.y.toFixed(2)} mm, outside the ${bed.widthMm} × ${bed.heightMm} mm bed.`,
    );
  }
}

/**
 * Target for a jog of (dx, dy) document millimetres (X right, Y down on
 * screen) from the reported head position. Absolute, so repeated jogs do not
 * drift. Throws `MotionRefused` when the target is off the bed.
 */
export function planJog(current: MachinePoint, dxMm: number, dyMm: number, bed: Bed, origin: RuidaOrigin): MachinePoint {
  if (!Number.isFinite(dxMm) || !Number.isFinite(dyMm)) throw new MotionRefused('Jog distance is not a number.');
  const here = machineUmToJobPoint(current, bed, origin);
  const there = { x: here.x + dxMm, y: here.y + dyMm };
  checkInBed(there, bed, 'Jog');
  return jobPointToMachineUm(there, bed, origin);
}

/**
 * Corners of the job's bounding box in machine coordinates, in tracing order
 * starting and ending at the document's top-left corner. Throws when the box
 * is not inside the bed.
 */
export function planFrame(bounds: Bounds, bed: Bed, origin: RuidaOrigin): MachinePoint[] {
  const corners: Point[] = [
    { x: bounds.minX, y: bounds.minY },
    { x: bounds.maxX, y: bounds.minY },
    { x: bounds.maxX, y: bounds.maxY },
    { x: bounds.minX, y: bounds.maxY },
    { x: bounds.minX, y: bounds.minY },
  ];
  for (const corner of corners) {
    if (!Number.isFinite(corner.x) || !Number.isFinite(corner.y)) throw new MotionRefused('Job bounds are not finite.');
    checkInBed(corner, bed, 'Frame');
  }
  return corners.map((corner) => jobPointToMachineUm(corner, bed, origin));
}

/** True when a machine coordinate lies on the bed. */
export function machinePointInBed(point: MachinePoint, bed: Bed): boolean {
  return isInsideBed(bed, point.xUm / 1000, point.yUm / 1000);
}
