import { create } from 'zustand';
import { isJobPausedStatus, isJobRunningStatus } from '../drivers/ruida/control';
import { machineUmToJobPoint, type MachinePoint, type RuidaOrigin } from '../drivers/ruida/job';
import { FRAME_SPEED_MM_S, MAX_JOG_SPEED_MM_S, planFrame, planJog } from '../drivers/ruida/motion';
import { RUIDA_PARAMS } from '../drivers/ruida/query';
import { HL1060_BED, type Bed } from '../model/bed';
import type { Point } from '../model/types';
import { RuidaConnection } from '../transport/ruidaConnection';
import type { SerialLink } from '../transport/serialLink';
import { startStatusPoller, type MachineSample } from '../transport/statusPoller';
import { requestWebSerialLink, webSerialUnavailableReason } from '../transport/webSerial';
import { encodeCurrentJob, useJobStore } from './jobStore';

export type MachineStatus = 'disconnected' | 'connecting' | 'connected';
export type MotionState = 'idle' | 'jogging' | 'framing';
/** `sending` while bytes go out; afterwards the controller's status word decides between running, paused and idle. */
export type JobState = 'idle' | 'sending' | 'running' | 'paused';

export interface MachineInfo {
  readonly firmware: string;
  readonly cardId: number;
  readonly machineType: number;
}

/** Jog step sizes offered in the panel, in mm. */
export const JOG_STEPS_MM: readonly number[] = [0.1, 1, 10, 50];
/** Jog speeds offered in the panel, in mm/s; the controller's own manual speeds are 50 and 200. */
export const JOG_SPEEDS_MM_S: readonly number[] = [10, 50, 100, MAX_JOG_SPEED_MM_S];

export interface MachineState {
  /** Why connecting is impossible in this browser or page, or null. */
  readonly unavailableReason: string | null;
  readonly status: MachineStatus;
  readonly linkName: string | null;
  readonly info: MachineInfo | null;
  /** Latest position and status read; null until the first poll succeeds. */
  readonly sample: MachineSample | null;
  readonly error: string | null;
  /** Wall-clock time the last stop command was sent, for the panel. */
  readonly stopSentAt: number | null;
  readonly jogStepMm: number;
  readonly jogSpeedMmS: number;
  readonly motion: MotionState;
  readonly job: JobState;
  /** The user has confirmed lid, chiller, exhaust and material; cleared after every start. */
  readonly readyToCut: boolean;
  /** Name of the job last streamed, for the panel. */
  readonly lastJobName: string | null;

  /** Opens the port chooser (needs a user click) and connects. */
  connect(): Promise<void>;
  /** Connects over an already open link; the Web Serial path and tests both use it. */
  connectUsing(link: SerialLink): Promise<void>;
  disconnect(): Promise<void>;
  /** Sends the stop command ahead of everything else queued and cancels any jog or frame in progress. */
  stop(): Promise<void>;
  setJogStep(mm: number): void;
  setJogSpeed(mmPerSecond: number): void;
  /** Laser-off move by (dx, dy) document mm from the reported head position. Refused if it leaves the bed. */
  jog(dxMm: number, dyMm: number): Promise<void>;
  /** Traces the current job's bounding box with the laser off and returns to where the head was. */
  frame(): Promise<void>;
  setReadyToCut(ready: boolean): void;
  /** Encodes the job on screen and streams it; the controller starts at once. Needs `readyToCut`. */
  startJob(): Promise<void>;
  pauseJob(): Promise<void>;
  resumeJob(): Promise<void>;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The head position in document mm, for the canvas marker. */
export function headDocumentPoint(sample: MachineSample, origin: RuidaOrigin, bed: Bed): Point {
  return machineUmToJobPoint(sampleToMachine(sample), bed, origin);
}

function sampleToMachine(sample: MachineSample): MachinePoint {
  return { xUm: Math.round(sample.xMm * 1000), yUm: Math.round(sample.yMm * 1000) };
}

let connection: RuidaConnection | null = null;
let stopPolling: (() => void) | null = null;
/** Bumped by stop() and disconnect(); a motion sequence aborts when it no longer matches. */
let motionToken = 0;

export const useMachineStore = create<MachineState>((set, get) => {
  const teardown = () => {
    motionToken += 1;
    stopPolling?.();
    stopPolling = null;
    connection = null;
  };

  /** Moves one axis to an absolute machine coordinate and waits for the head to stop. */
  const moveAxisAndWait = async (conn: RuidaConnection, axis: 'x' | 'y', um: number, token: number) => {
    if (token !== motionToken) return false;
    await conn.moveAbsolute(axis, um / 1000);
    await conn.waitUntilIdle();
    return token === motionToken;
  };

  /** Goes to `target` one axis at a time (X first). Returns false when cancelled. */
  const goTo = async (conn: RuidaConnection, from: MachinePoint, target: MachinePoint, token: number) => {
    if (target.xUm !== from.xUm && !(await moveAxisAndWait(conn, 'x', target.xUm, token))) return false;
    if (target.yUm !== from.yUm && !(await moveAxisAndWait(conn, 'y', target.yUm, token))) return false;
    return true;
  };

  const runMotion = async (kind: MotionState, body: (conn: RuidaConnection, token: number) => Promise<void>) => {
    const conn = connection;
    if (!conn || get().status !== 'connected') return;
    if (get().motion !== 'idle') {
      set({ error: 'The head is already moving. Press Stop first.' });
      return;
    }
    const token = ++motionToken;
    set({ motion: kind, error: null });
    try {
      await body(conn, token);
    } catch (error) {
      set({ error: message(error) });
    } finally {
      if (get().motion === kind) set({ motion: 'idle' });
    }
  };

  return {
    unavailableReason: webSerialUnavailableReason(),
    status: 'disconnected',
    linkName: null,
    info: null,
    sample: null,
    error: null,
    stopSentAt: null,
    jogStepMm: 10,
    jogSpeedMmS: 50,
    motion: 'idle',
    job: 'idle',
    readyToCut: false,
    lastJobName: null,

    async connect() {
      if (get().status !== 'disconnected') return;
      // The port chooser only opens from a user gesture, so request it before any await.
      const pending = requestWebSerialLink();
      set({ status: 'connecting', error: null });
      let link: SerialLink;
      try {
        link = await pending;
      } catch (error) {
        const cancelled = error instanceof DOMException && error.name === 'NotFoundError';
        set({ status: 'disconnected', error: cancelled ? null : `Could not open the port — ${message(error)}` });
        return;
      }
      await get().connectUsing(link);
    },

    async connectUsing(link) {
      if (connection) await get().disconnect();
      const next = new RuidaConnection(link);
      set({ status: 'connecting', linkName: link.name, error: null, info: null, sample: null, motion: 'idle' });
      try {
        const version = await next.query(RUIDA_PARAMS.mainboardVersion);
        const card = await next.query(RUIDA_PARAMS.cardId);
        const type = await next.query(RUIDA_PARAMS.machineType);
        connection = next;
        next.onClose((reason) => {
          if (connection !== next) return;
          teardown();
          set({
            status: 'disconnected',
            linkName: null,
            sample: null,
            motion: 'idle',
            error: reason === null ? null : `Connection lost — ${reason}`,
          });
        });
        set({
          status: 'connected',
          info: { firmware: version.text ?? '', cardId: card.value ?? 0, machineType: type.value ?? 0 },
        });
        stopPolling = startStatusPoller(next, {
          onSample: (sample) => {
            const current = get().job;
            // While sending, the stream decides; afterwards the controller's status word does.
            const job: JobState =
              current === 'sending'
                ? 'sending'
                : isJobPausedStatus(sample.statusRaw)
                  ? 'paused'
                  : isJobRunningStatus(sample.statusRaw)
                    ? 'running'
                    : 'idle';
            set(job === current ? { sample } : { sample, job });
          },
          onError: (error) => set({ error: message(error) }),
        });
      } catch (error) {
        await next.close();
        set({
          status: 'disconnected',
          linkName: null,
          error: `No answer from the controller — ${message(error)}. Is the laser on and LightBurn closed?`,
        });
      }
    },

    async disconnect() {
      const current = connection;
      teardown();
      set({ status: 'disconnected', linkName: null, sample: null, info: null, motion: 'idle', job: 'idle' });
      await current?.close();
    },

    async stop() {
      const current = connection;
      if (!current) return;
      motionToken += 1;
      set({ motion: 'idle', readyToCut: false });
      try {
        await current.stop();
        set({ stopSentAt: Date.now(), job: get().job === 'sending' ? 'idle' : get().job });
      } catch (error) {
        set({ error: `Stop failed — ${message(error)}` });
      }
    },

    setJogStep(mm) {
      if (Number.isFinite(mm) && mm > 0 && mm <= 500) set({ jogStepMm: mm });
    },
    setJogSpeed(mmPerSecond) {
      if (Number.isFinite(mmPerSecond) && mmPerSecond > 0 && mmPerSecond <= MAX_JOG_SPEED_MM_S) {
        set({ jogSpeedMmS: mmPerSecond });
      }
    },

    async jog(dxMm, dyMm) {
      if (get().job !== 'idle') {
        set({ error: 'A job is running. Stop it before jogging.' });
        return;
      }
      await runMotion('jogging', async (conn, token) => {
        const sample = get().sample;
        if (!sample) throw new Error('No position from the controller yet.');
        const from = sampleToMachine(sample);
        const target = planJog(from, dxMm, dyMm, HL1060_BED, useJobStore.getState().origin);
        await conn.setSpeed(get().jogSpeedMmS);
        await goTo(conn, from, target, token);
      });
    },

    async frame() {
      if (get().job !== 'idle') {
        set({ error: 'A job is running. Stop it before framing.' });
        return;
      }
      await runMotion('framing', async (conn, token) => {
        const sample = get().sample;
        if (!sample) throw new Error('No position from the controller yet.');
        const built = useJobStore.getState().built;
        if (!built?.job.bounds) throw new Error('No job to frame.');
        if (built.problem) throw new Error(built.problem);
        const corners = planFrame(built.job.bounds, HL1060_BED, useJobStore.getState().origin);
        const start = sampleToMachine(sample);
        await conn.setSpeed(FRAME_SPEED_MM_S);
        let at = start;
        for (const corner of corners) {
          if (!(await goTo(conn, at, corner, token))) return;
          at = corner;
        }
        await goTo(conn, at, start, token);
      });
    },

    setReadyToCut(ready) {
      set({ readyToCut: ready });
    },

    async startJob() {
      const conn = connection;
      if (!conn || get().status !== 'connected') return;
      if (get().motion !== 'idle' || get().job !== 'idle') {
        set({ error: 'The machine is busy. Wait or press Stop.' });
        return;
      }
      if (!get().readyToCut) {
        set({ error: 'Tick "Ready to cut" first: lid closed, chiller and exhaust on, material in place.' });
        return;
      }
      set({ job: 'sending', error: null, readyToCut: false });
      try {
        const encoded = await encodeCurrentJob();
        set({ lastJobName: encoded.fileName });
        const complete = await conn.sendJob(encoded.bytes, { maxPowerCapPct: encoded.maxPowerCapPct });
        if (!complete) {
          set({ job: 'idle', error: 'Stopped while sending; the controller got only part of the job.' });
          return;
        }
        // The poller takes over: the status word shows running until the controller finishes.
        set({ job: 'running' });
      } catch (error) {
        set({ job: 'idle', error: `Not started — ${message(error)}` });
      }
    },

    async pauseJob() {
      const conn = connection;
      if (!conn || get().job !== 'running') return;
      try {
        await conn.pause();
      } catch (error) {
        set({ error: `Pause failed — ${message(error)}` });
      }
    },

    async resumeJob() {
      const conn = connection;
      if (!conn || get().job !== 'paused') return;
      try {
        await conn.resume();
      } catch (error) {
        set({ error: `Resume failed — ${message(error)}` });
      }
    },
  };
});
