import { micrometresToMm, RUIDA_PARAMS } from '../drivers/ruida/query';
import type { RuidaConnection } from './ruidaConnection';

/** One round of position and status reads. Positions are machine coordinates in mm. */
export interface MachineSample {
  readonly xMm: number;
  readonly yMm: number;
  readonly statusRaw: number;
  /** `performance.now()`-style timestamp of the last read in the round. */
  readonly at: number;
}

export interface StatusPollerOptions {
  /** Time from the start of one round to the start of the next. */
  readonly intervalMs?: number;
  readonly onSample: (sample: MachineSample) => void;
  readonly onError: (error: Error) => void;
  readonly now?: () => number;
}

export const DEFAULT_POLL_INTERVAL_MS = 200;

/**
 * Reads X, Y and the status word in a loop until the returned function is
 * called or the connection closes. A failed round is reported and the loop
 * carries on; three queries at about 20 ms each fit comfortably in 200 ms.
 */
export function startStatusPoller(connection: RuidaConnection, options: StatusPollerOptions): () => void {
  const intervalMs = options.intervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const now = options.now ?? (() => Date.now());
  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const round = async (): Promise<void> => {
    const started = now();
    try {
      const x = await connection.query(RUIDA_PARAMS.positionX);
      const y = await connection.query(RUIDA_PARAMS.positionY);
      const status = await connection.query(RUIDA_PARAMS.machineStatus);
      if (!active) return;
      options.onSample({
        xMm: micrometresToMm(x.value ?? 0),
        yMm: micrometresToMm(y.value ?? 0),
        statusRaw: status.value ?? 0,
        at: now(),
      });
    } catch (error) {
      if (!active) return;
      options.onError(error instanceof Error ? error : new Error(String(error)));
    }
    if (!active || !connection.isOpen) return;
    timer = setTimeout(() => void round(), Math.max(0, intervalMs - (now() - started)));
  };

  void round();
  return () => {
    active = false;
    clearTimeout(timer);
  };
}
