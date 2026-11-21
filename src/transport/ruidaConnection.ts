import {
  encodeMoveAbsolute,
  encodeMoveRelative,
  encodePause,
  encodeResume,
  encodeSpeed,
  encodeStop,
  isMove,
  isMovingStatus,
  isPause,
  isResume,
  isSpeed,
  isStop,
  type Axis,
} from '../drivers/ruida/control';
import { validateJobStream, type JobStreamLimits } from '../drivers/ruida/jobStream';
import {
  encodeQuery,
  hex,
  isQuery,
  parseReply,
  RUIDA_PARAMS,
  RuidaReplyError,
  type RuidaParam,
  type RuidaReply,
} from '../drivers/ruida/query';
import { RUIDA_MAGIC_644X, swizzle, unswizzle, unswizzleByte } from '../drivers/ruida/swizzle';
import type { SerialLink } from './serialLink';

/**
 * Request/response layer over a serial link to a Ruida controller: scrambles
 * outgoing commands, unscrambles replies, runs one query at a time and
 * matches each reply to its query. Verified behaviour only (docs 9.1):
 * queries get a direct reply with no checksum or ACK framing.
 *
 * Safety: two gates, and nothing else writes to the link.
 * `isAllowedLiveCommand` admits single commands: get-queries, laser-off
 * single-axis moves, speed, stop, pause and resume (all verified on the
 * machine, docs 9.4a to 9.4c and 9.7). `validateJobStream` admits a whole
 * job: exactly what our encoder writes, with every power under the cap the
 * user chose. A job is the only way the tube can be asked to fire.
 */

export const DEFAULT_REPLY_TIMEOUT_MS = 300;
/** Stray bytes kept for inspection when nothing is waiting for them. */
const UNSOLICITED_KEEP = 256;

export class RuidaLinkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuidaLinkError';
  }
}

export class RuidaTimeoutError extends RuidaLinkError {
  constructor(param: RuidaParam, timeoutMs: number) {
    super(`No reply to "${param.name}" within ${timeoutMs} ms.`);
    this.name = 'RuidaTimeoutError';
  }
}

export class RuidaCommandRefused extends Error {
  constructor(plain: Uint8Array) {
    super(`Refusing to send ${hex(plain)}: not an allowed live command.`);
    this.name = 'RuidaCommandRefused';
  }
}

/** The allowlist of plain single commands this connection may send. */
export function isAllowedLiveCommand(plain: Uint8Array): boolean {
  return isQuery(plain) || isStop(plain) || isPause(plain) || isResume(plain) || isMove(plain) || isSpeed(plain);
}

/** Job bytes go out in pieces this size so a stop can slip in between them. */
export const JOB_CHUNK_BYTES = 512;

/** How long the controller may take to start moving after a move command (measured about 60 ms). */
const MOTION_START_GRACE_MS = 400;

export interface RuidaConnectionOptions {
  readonly magic?: number;
  readonly replyTimeoutMs?: number;
}

interface InFlight {
  readonly param: RuidaParam;
  readonly resolve: (reply: RuidaReply) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class RuidaConnection {
  private readonly magic: number;
  private readonly replyTimeoutMs: number;
  /** Unscrambled bytes not yet consumed. */
  private rx: number[] = [];
  private inFlight: InFlight | null = null;
  /** Serialises queries: each waits for the previous one to settle. */
  private tail: Promise<unknown> = Promise.resolve();
  private readonly unsolicitedListeners = new Set<(plain: Uint8Array) => void>();
  private readonly closeListeners = new Set<(reason: string | null) => void>();
  private readonly unsubscribe: (() => void)[] = [];
  private closed = false;
  /** Bumped by stop(); a job being streamed stops sending when it changes. */
  private jobToken = 0;

  constructor(
    private readonly link: SerialLink,
    options: RuidaConnectionOptions = {},
  ) {
    this.magic = options.magic ?? RUIDA_MAGIC_644X;
    this.replyTimeoutMs = options.replyTimeoutMs ?? DEFAULT_REPLY_TIMEOUT_MS;
    this.unsubscribe.push(
      link.onData((bytes) => this.receive(bytes)),
      link.onClose((reason) => this.handleClose(reason)),
    );
  }

  get isOpen(): boolean {
    return !this.closed && this.link.isOpen;
  }

  get name(): string {
    return this.link.name;
  }

  /** Bytes that arrived while no query was waiting (plain form). */
  onUnsolicited(listener: (plain: Uint8Array) => void): () => void {
    this.unsolicitedListeners.add(listener);
    return () => this.unsolicitedListeners.delete(listener);
  }

  onClose(listener: (reason: string | null) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  /** Reads one parameter. Queries run one after another, in call order. */
  query(param: RuidaParam): Promise<RuidaReply> {
    const run = this.tail.then(() => this.exchange(param));
    this.tail = run.catch(() => undefined);
    return run;
  }

  /**
   * Sends the stop command at once, ahead of any queued query. It does not
   * wait for the query in progress and never queues behind other writes
   * from this connection. Stops manual moves within about a second.
   */
  async stop(): Promise<void> {
    this.jobToken += 1;
    await this.send(encodeStop());
  }

  /** Pauses a running job. Verified: the head freezes within about 200 ms. */
  async pause(): Promise<void> {
    await this.send(encodePause());
  }

  /** Resumes a paused job. */
  async resume(): Promise<void> {
    await this.send(encodeResume());
  }

  /**
   * Streams a job. `scrambled` is the `.rd` file as the encoder wrote it; it
   * is unscrambled and checked by `validateJobStream` before a byte goes
   * out. The controller starts cutting as soon as the preamble arrives.
   * Returns false when a stop interrupted the transfer.
   */
  async sendJob(scrambled: Uint8Array, limits: JobStreamLimits): Promise<boolean> {
    validateJobStream(unswizzle(scrambled, this.magic), limits);
    if (!this.isOpen) throw new RuidaLinkError('Connection closed.');
    const token = this.jobToken;
    for (let offset = 0; offset < scrambled.length; offset += JOB_CHUNK_BYTES) {
      if (token !== this.jobToken) return false;
      await this.link.write(scrambled.subarray(offset, Math.min(offset + JOB_CHUNK_BYTES, scrambled.length)));
    }
    return token === this.jobToken;
  }

  /** Speed for the moves that follow. Written immediately, in order with other commands. */
  async setSpeed(mmPerSecond: number): Promise<void> {
    await this.send(encodeSpeed(mmPerSecond));
  }

  /** Laser-off move of one axis to an absolute machine coordinate in mm. The caller checks the bed. */
  async moveAbsolute(axis: Axis, mm: number): Promise<void> {
    await this.send(encodeMoveAbsolute(axis, mm));
  }

  /** Laser-off move of one axis by a signed offset in mm. The caller checks the bed. */
  async moveRelative(axis: Axis, mm: number): Promise<void> {
    await this.send(encodeMoveRelative(axis, mm));
  }

  /**
   * Resolves when the status word stops reporting motion: after a move has
   * been seen to start, or after the start grace period if it never does
   * (a zero-length move). Rejects on timeout or when the link closes.
   */
  async waitUntilIdle(timeoutMs = 60_000, pollMs = 50): Promise<number> {
    const started = Date.now();
    let seenMoving = false;
    for (;;) {
      const status = (await this.query(RUIDA_PARAMS.machineStatus)).value ?? 0;
      const moving = isMovingStatus(status);
      if (moving) seenMoving = true;
      else if (seenMoving || Date.now() - started > MOTION_START_GRACE_MS) return status;
      if (Date.now() - started > timeoutMs) throw new RuidaLinkError(`Still moving after ${timeoutMs} ms.`);
      await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const off of this.unsubscribe) off();
    this.failInFlight(new RuidaLinkError('Connection closed.'));
    await this.link.close();
    this.emitClose(null);
  }

  private async send(plain: Uint8Array): Promise<void> {
    if (!isAllowedLiveCommand(plain)) throw new RuidaCommandRefused(plain);
    if (!this.isOpen) throw new RuidaLinkError('Connection closed.');
    await this.link.write(swizzle(plain, this.magic));
  }

  private exchange(param: RuidaParam): Promise<RuidaReply> {
    return new Promise<RuidaReply>((resolve, reject) => {
      if (!this.isOpen) {
        reject(new RuidaLinkError('Connection closed.'));
        return;
      }
      // Anything still buffered belongs to an earlier, abandoned exchange.
      this.rx = [];
      const timer = setTimeout(() => {
        if (this.inFlight?.timer === timer) {
          this.inFlight = null;
          this.rx = [];
          reject(new RuidaTimeoutError(param, this.replyTimeoutMs));
        }
      }, this.replyTimeoutMs);
      this.inFlight = { param, resolve, reject, timer };
      this.send(encodeQuery(param)).catch((error: unknown) => {
        clearTimeout(timer);
        if (this.inFlight?.timer === timer) this.inFlight = null;
        reject(error instanceof Error ? error : new RuidaLinkError(String(error)));
      });
    });
  }

  private receive(bytes: Uint8Array): void {
    for (const b of bytes) this.rx.push(unswizzleByte(b, this.magic));
    const current = this.inFlight;
    if (!current) {
      if (this.rx.length > UNSOLICITED_KEEP) this.rx.splice(0, this.rx.length - UNSOLICITED_KEEP);
      const plain = new Uint8Array(this.rx);
      for (const listener of this.unsolicitedListeners) listener(plain);
      return;
    }
    let parsed: ReturnType<typeof parseReply>;
    try {
      parsed = parseReply(new Uint8Array(this.rx), current.param);
    } catch (error) {
      this.rx = [];
      this.settle(current, null, error instanceof RuidaReplyError ? error : new RuidaLinkError(String(error)));
      return;
    }
    if (!parsed) return;
    this.rx = this.rx.slice(parsed.consumed);
    this.settle(current, parsed.reply, null);
  }

  private settle(current: InFlight, reply: RuidaReply | null, error: Error | null): void {
    clearTimeout(current.timer);
    if (this.inFlight === current) this.inFlight = null;
    if (reply) current.resolve(reply);
    else current.reject(error ?? new RuidaLinkError('Reply failed.'));
  }

  private failInFlight(error: Error): void {
    const current = this.inFlight;
    if (current) this.settle(current, null, error);
    this.rx = [];
  }

  private handleClose(reason: string | null): void {
    if (this.closed) return;
    this.closed = true;
    for (const off of this.unsubscribe) off();
    this.failInFlight(new RuidaLinkError(reason ?? 'Connection closed.'));
    this.emitClose(reason);
  }

  private emitClose(reason: string | null): void {
    const listeners = [...this.closeListeners];
    this.closeListeners.clear();
    for (const listener of listeners) listener(reason);
  }
}
