import { create } from 'zustand';
import { machineUmToJobPoint, type RuidaOrigin } from '../drivers/ruida/job';
import { RUIDA_PARAMS } from '../drivers/ruida/query';
import type { Bed } from '../model/bed';
import type { Point } from '../model/types';
import { RuidaConnection } from '../transport/ruidaConnection';
import type { SerialLink } from '../transport/serialLink';
import { startStatusPoller, type MachineSample } from '../transport/statusPoller';
import { requestWebSerialLink, webSerialUnavailableReason } from '../transport/webSerial';

export type MachineStatus = 'disconnected' | 'connecting' | 'connected';

export interface MachineInfo {
  readonly firmware: string;
  readonly cardId: number;
  readonly machineType: number;
}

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

  /** Opens the port chooser (needs a user click) and connects. */
  connect(): Promise<void>;
  /** Connects over an already open link; the Web Serial path and tests both use it. */
  connectUsing(link: SerialLink): Promise<void>;
  disconnect(): Promise<void>;
  /** Sends the stop command ahead of everything else queued. */
  stop(): Promise<void>;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The head position in document mm, for the canvas marker. */
export function headDocumentPoint(sample: MachineSample, origin: RuidaOrigin, bed: Bed): Point {
  return machineUmToJobPoint({ xUm: sample.xMm * 1000, yUm: sample.yMm * 1000 }, bed, origin);
}

let connection: RuidaConnection | null = null;
let stopPolling: (() => void) | null = null;

export const useMachineStore = create<MachineState>((set, get) => {
  const teardown = () => {
    stopPolling?.();
    stopPolling = null;
    connection = null;
  };

  return {
    unavailableReason: webSerialUnavailableReason(),
    status: 'disconnected',
    linkName: null,
    info: null,
    sample: null,
    error: null,
    stopSentAt: null,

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
      set({ status: 'connecting', linkName: link.name, error: null, info: null, sample: null });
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
            error: reason === null ? null : `Connection lost — ${reason}`,
          });
        });
        set({
          status: 'connected',
          info: { firmware: version.text ?? '', cardId: card.value ?? 0, machineType: type.value ?? 0 },
        });
        stopPolling = startStatusPoller(next, {
          onSample: (sample) => set({ sample, error: null }),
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
      set({ status: 'disconnected', linkName: null, sample: null, info: null });
      await current?.close();
    },

    async stop() {
      const current = connection;
      if (!current) return;
      try {
        await current.stop();
        set({ stopSentAt: Date.now() });
      } catch (error) {
        set({ error: `Stop failed — ${message(error)}` });
      }
    },
  };
});
