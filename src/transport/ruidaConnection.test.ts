import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeMoveAbsolute, encodeMoveRelative, encodePause, encodeResume, encodeSpeed, encodeStop } from '../drivers/ruida/control';
import { buildRuidaCommands, encodeRuidaJob } from '../drivers/ruida/job';
import { JobStreamRefused } from '../drivers/ruida/jobStream';
import { RECTANGLE_JOB, TEST_OPTIONS } from '../drivers/ruida/testJobs';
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
  it('admits get-queries, laser-off moves, speed and stop only', () => {
    expect(isAllowedLiveCommand(encodeQuery(RUIDA_PARAMS.positionX))).toBe(true);
    expect(isAllowedLiveCommand(encodeStop())).toBe(true);
    expect(isAllowedLiveCommand(encodeMoveRelative('x', -20))).toBe(true);
    expect(isAllowedLiveCommand(encodeMoveAbsolute('y', 51.401))).toBe(true);
    expect(isAllowedLiveCommand(encodeSpeed(100))).toBe(true);
    expect(isAllowedLiveCommand(encodePause())).toBe(true);
    expect(isAllowedLiveCommand(encodeResume())).toBe(true);
    for (const forbidden of [
      [0xd8, 0x00], // start (a job starts through sendJob's own gate, never as a bare command)
      [0xd9, 0x00, 0x03, 0, 0, 0, 0, 0], // move with red pointer
      [0xd9, 0x02, 0x02, 0, 0, 0, 0, 0], // Z axis
      [0xd9, 0x10, 0x00], // home
      [0x88, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // file-style move abs
      [0x89, 0, 0, 0, 0], // file-style move rel
      [0xa8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // cut
      [0xda, 0x01, 0x04, 0x21, 0, 0, 0, 0, 0], // set param
      [0xe8, 0x02], // file transfer
      [0xc6, 0x02, 0x3f, 0x7f], // power
      [0xc9, 0x04, 0, 0, 0, 0, 0, 0], // layer speed
      [0xca, 0x01, 0x13], // air assist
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

  it('writes speed and moves immediately, scrambled, in order', async () => {
    await connection.setSpeed(100);
    await connection.moveRelative('x', 20);
    await connection.moveAbsolute('y', 51.401);
    expect(link.writes.map((w) => plainOf(w))).toEqual([
      [0xc9, 0x02, 0x00, 0x00, 0x06, 0x0d, 0x20],
      [0xd9, 0x00, 0x02, 0x00, 0x00, 0x01, 0x1c, 0x20],
      [0xd9, 0x01, 0x00, 0x00, 0x00, 0x03, 0x11, 0x49],
    ]);
  });

  it('waitUntilIdle returns once motion has been seen and ended', async () => {
    const states = [0x08000000, 0x0d028000, 0x0d028000, 0x08000000, 0x08000000];
    let i = 0;
    link.respondWith((written) => {
      const status = states[Math.min(i++, states.length - 1)] ?? 0;
      return controller({ machineStatus: status })(written);
    });
    const status = await connection.waitUntilIdle(5000, 1);
    expect(status).toBe(0x08000000);
    expect(i).toBe(4);
  });

  it('waitUntilIdle gives up after the grace period when nothing ever moves', async () => {
    link.respondWith(controller({ machineStatus: 0x08000000 }));
    const t0 = Date.now();
    await connection.waitUntilIdle(5000, 20);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(350);
  });

  it('waitUntilIdle times out while the head keeps moving', async () => {
    link.respondWith(controller({ machineStatus: 0x0d028000 }));
    await expect(connection.waitUntilIdle(80, 10)).rejects.toBeInstanceOf(RuidaLinkError);
  });

  it('streams a valid job in chunks, scrambled, after checking it against the cap', async () => {
    const file = encodeRuidaJob(RECTANGLE_JOB, TEST_OPTIONS);
    expect(await connection.sendJob(file, { maxPowerCapPct: 100 })).toBe(true);
    const sent = link.writes.flatMap((w) => [...w]);
    expect(sent).toEqual([...file]);
    expect(link.writes.length).toBe(Math.ceil(file.length / 512));
    expect(plainOf(link.writes[0] ?? new Uint8Array()).slice(0, 10)).toEqual([0xd8, 0x10, 0xf0, 0xe6, 0x01, 0xf1, 0x02, 0x00, 0xd8, 0x00]);
  });

  it('refuses a job above the cap without writing anything', async () => {
    const file = encodeRuidaJob(RECTANGLE_JOB, TEST_OPTIONS); // 30 % max power
    await expect(connection.sendJob(file, { maxPowerCapPct: 20 })).rejects.toBeInstanceOf(JobStreamRefused);
    expect(link.writes).toHaveLength(0);
  });

  it('refuses plain bytes handed over unscrambled', async () => {
    const plain = buildRuidaCommands(RECTANGLE_JOB, TEST_OPTIONS);
    await expect(connection.sendJob(plain, { maxPowerCapPct: 100 })).rejects.toBeInstanceOf(JobStreamRefused);
    expect(link.writes).toHaveLength(0);
  });

  it('a stop during streaming cuts the transfer short', async () => {
    const big = encodeRuidaJob(
      { ...RECTANGLE_JOB, layers: RECTANGLE_JOB.layers.map((l) => ({ ...l, passes: 60 })) },
      TEST_OPTIONS,
    );
    expect(big.length).toBeGreaterThan(512 * 4);
    let chunks = 0;
    link.respondWith(() => {
      chunks += 1;
      if (chunks === 2) void connection.stop();
      return null;
    });
    expect(await connection.sendJob(big, { maxPowerCapPct: 100 })).toBe(false);
    // Two job chunks, then the stop, then nothing more.
    expect(link.writes.length).toBe(3);
    expect(plainOf(link.writes[2] ?? new Uint8Array())).toEqual([0xd8, 0x01]);
  });

  it('writes pause and resume scrambled', async () => {
    await connection.pause();
    await connection.resume();
    expect(link.writes.map((w) => plainOf(w))).toEqual([[0xd8, 0x02], [0xd8, 0x03]]);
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
