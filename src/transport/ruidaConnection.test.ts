import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeStop } from '../drivers/ruida/control';
import { encodeQuery, RUIDA_PARAMS, type RuidaParam } from '../drivers/ruida/query';
import { RUIDA_MAGIC_644X, swizzle, unswizzle } from '../drivers/ruida/swizzle';
import { FakeSerialLink } from './fakeSerialLink';
import {
  isAllowedLiveCommand,
  RuidaConnection,
  RuidaLinkError,
  RuidaTimeoutError,
} from './ruidaConnection';
import { startStatusPoller, type MachineSample } from './statusPoller';

const plainOf = (wire: Uint8Array) => [...unswizzle(wire, RUIDA_MAGIC_644X)];
/** Lets queued work (a query reaching the link) run. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const wireOf = (plain: number[]) => swizzle(new Uint8Array(plain), RUIDA_MAGIC_644X);

/** Replies like the real controller: int_35 values, or the version string. */
function controller(values: Partial<Record<keyof typeof RUIDA_PARAMS, number>>) {
  return (written: Uint8Array): Uint8Array | null => {
    const plain = plainOf(written);
    if (plain[0] !== 0xda || plain[1] !== 0x00) return null;
    const entry = Object.entries(RUIDA_PARAMS).find(([, p]) => p.hi === plain[2] && p.lo === plain[3]);
    if (!entry) return null;
    const [key, param] = entry as [keyof typeof RUIDA_PARAMS, RuidaParam];
    if (param.kind === 'string') {
      return wireOf([0xda, 0x01, param.hi, param.lo, ...[...'RDLC-V26.01.16'].map((c) => c.charCodeAt(0)), 0]);
    }
    const value = values[key] ?? 0;
    const groups = [28, 21, 14, 7, 0].map((shift) => Math.floor(value / 2 ** shift) % 128);
    return wireOf([0xda, 0x01, param.hi, param.lo, ...groups]);
  };
}

describe('isAllowedLiveCommand', () => {
  it('admits get-queries and the stop command only', () => {
    expect(isAllowedLiveCommand(encodeQuery(RUIDA_PARAMS.positionX))).toBe(true);
    expect(isAllowedLiveCommand(encodeStop())).toBe(true);
    for (const forbidden of [
      [0xd8, 0x00], // start
      [0xd9, 0x00, 0x02, 0, 0, 0, 0, 0], // move X
      [0x88, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // move abs
      [0xa8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // cut
      [0xda, 0x01, 0x04, 0x21, 0, 0, 0, 0, 0], // set param
      [0xe8, 0x02], // file transfer
      [0xc6, 0x02, 0x3f, 0x7f], // power
    ]) {
      expect(isAllowedLiveCommand(new Uint8Array(forbidden))).toBe(false);
    }
  });
});

describe('RuidaConnection', () => {
  let link: FakeSerialLink;
  let connection: RuidaConnection;

  beforeEach(() => {
    link = new FakeSerialLink();
    connection = new RuidaConnection(link, { replyTimeoutMs: 50 });
  });
  afterEach(async () => {
    await connection.close();
  });

  it('scrambles the query, unscrambles the reply and decodes it', async () => {
    link.respondWith(controller({ positionX: 206203 }));
    const reply = await connection.query(RUIDA_PARAMS.positionX);
    expect(reply.value).toBe(206203);
    expect([...(link.writes[0] ?? [])]).toEqual([...wireOf([0xda, 0x00, 0x04, 0x21])]);
  });

  it('reads the version string', async () => {
    link.respondWith(controller({}));
    expect((await connection.query(RUIDA_PARAMS.mainboardVersion)).text).toBe('RDLC-V26.01.16');
  });

  it('assembles a reply that arrives in pieces', async () => {
    const pending = connection.query(RUIDA_PARAMS.positionY);
    await flush();
    const wire = wireOf([0xda, 0x01, 0x04, 0x31, 0x00, 0x00, 0x03, 0x11, 0x49]);
    link.push(wire.subarray(0, 3));
    link.push(wire.subarray(3, 7));
    link.push(wire.subarray(7));
    expect((await pending).value).toBe(51401);
  });

  it('runs queries one at a time, in order, and matches each reply', async () => {
    link.respondWith(controller({ positionX: 1000, positionY: 2000, machineStatus: 3 }));
    const results = await Promise.all([
      connection.query(RUIDA_PARAMS.positionX),
      connection.query(RUIDA_PARAMS.positionY),
      connection.query(RUIDA_PARAMS.machineStatus),
    ]);
    expect(results.map((r) => r.value)).toEqual([1000, 2000, 3]);
    expect(link.writes.map((w) => plainOf(w)[3])).toEqual([0x21, 0x31, 0x00]);
  });

  it('times out a silent query and recovers on the next one', async () => {
    await expect(connection.query(RUIDA_PARAMS.cardId)).rejects.toBeInstanceOf(RuidaTimeoutError);
    link.respondWith(controller({ cardId: 0x79107910 }));
    expect((await connection.query(RUIDA_PARAMS.cardId)).value).toBe(0x79107910);
  });

  it('rejects a reply for the wrong parameter and drops the buffer', async () => {
    link.respondWith(() => wireOf([0xda, 0x01, 0x04, 0x31, 0, 0, 0, 0, 0]));
    await expect(connection.query(RUIDA_PARAMS.positionX)).rejects.toThrow(/expected 04 21/);
    link.respondWith(controller({ positionX: 5 }));
    expect((await connection.query(RUIDA_PARAMS.positionX)).value).toBe(5);
  });

  it('sends stop immediately, ahead of queued queries, scrambled', async () => {
    // Nothing answers, so the first query stays in flight while more wait behind it.
    const first = connection.query(RUIDA_PARAMS.positionX);
    const second = connection.query(RUIDA_PARAMS.positionY);
    await flush();
    expect(link.writes.length).toBe(1);
    await connection.stop();
    expect(link.writes.length).toBe(2);
    expect(plainOf(link.writes[1] ?? new Uint8Array())).toEqual([0xd8, 0x01]);
    await expect(first).rejects.toBeInstanceOf(RuidaTimeoutError);
    await expect(second).rejects.toBeInstanceOf(RuidaTimeoutError);
    // The Y query was only written after X timed out, i.e. after the stop.
    expect(plainOf(link.writes[2] ?? new Uint8Array())).toEqual([0xda, 0x00, 0x04, 0x31]);
  });

  it('reports unsolicited bytes in plain form', () => {
    const seen: number[][] = [];
    connection.onUnsolicited((plain) => seen.push([...plain]));
    link.push(wireOf([0xcc]));
    expect(seen).toEqual([[0xcc]]);
  });

  it('fails the query in flight and reports when the device drops', async () => {
    const reasons: (string | null)[] = [];
    connection.onClose((reason) => reasons.push(reason));
    const pending = connection.query(RUIDA_PARAMS.positionX);
    link.drop('Unplugged');
    await expect(pending).rejects.toBeInstanceOf(RuidaLinkError);
    expect(reasons).toEqual(['Unplugged']);
    expect(connection.isOpen).toBe(false);
    await expect(connection.query(RUIDA_PARAMS.positionX)).rejects.toBeInstanceOf(RuidaLinkError);
  });

  it('closes the link on close()', async () => {
    await connection.close();
    expect(link.isOpen).toBe(false);
    await expect(connection.stop()).rejects.toBeInstanceOf(RuidaLinkError);
  });
});

describe('startStatusPoller', () => {
  it('reads X, Y and status each round and keeps going after an error', async () => {
    vi.useFakeTimers();
    try {
      const link = new FakeSerialLink();
      const connection = new RuidaConnection(link, { replyTimeoutMs: 20 });
      link.respondWith(controller({ positionX: 112632, positionY: 51401, machineStatus: 0x08000000 }));
      const samples: MachineSample[] = [];
      const errors: Error[] = [];
      const stop = startStatusPoller(connection, {
        intervalMs: 100,
        onSample: (s) => samples.push(s),
        onError: (e) => errors.push(e),
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(samples).toHaveLength(1);
      expect(samples[0]).toMatchObject({ xMm: 112.632, yMm: 51.401, statusRaw: 0x08000000 });

      link.respondWith(null); // the controller goes quiet for a round
      await vi.advanceTimersByTimeAsync(150);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(RuidaTimeoutError);

      link.respondWith(controller({ positionX: 206203, positionY: 101314, machineStatus: 0 }));
      await vi.advanceTimersByTimeAsync(200);
      expect(samples.length).toBeGreaterThanOrEqual(2);
      expect(samples[samples.length - 1]).toMatchObject({ xMm: 206.203, yMm: 101.314 });

      stop();
      const count = link.writes.length;
      await vi.advanceTimersByTimeAsync(500);
      expect(link.writes.length).toBe(count);
      await connection.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
