import { LinkEvents, SerialLinkClosedError, type SerialLink } from './serialLink';

/**
 * In-memory serial link for tests and for the UI without a machine. Records
 * every write; replies come from a responder you install, or from `push`.
 * Bytes are whatever the caller writes, so a test sees the scrambled wire form.
 */
export class FakeSerialLink implements SerialLink {
  readonly name: string;
  readonly writes: Uint8Array[] = [];
  private open = true;
  private readonly events = new LinkEvents();
  private responder: ((written: Uint8Array) => Uint8Array | null) | null = null;

  constructor(name = 'Fake serial') {
    this.name = name;
  }

  get isOpen(): boolean {
    return this.open;
  }

  /** Answers each write with `responder(written)`; a null result stays silent. */
  respondWith(responder: ((written: Uint8Array) => Uint8Array | null) | null): void {
    this.responder = responder;
  }

  write(bytes: Uint8Array): Promise<void> {
    if (!this.open) return Promise.reject(new SerialLinkClosedError());
    const copy = new Uint8Array(bytes);
    this.writes.push(copy);
    const reply = this.responder?.(copy) ?? null;
    if (reply) queueMicrotask(() => this.push(reply));
    return Promise.resolve();
  }

  /** Delivers bytes as if the device sent them. */
  push(bytes: Uint8Array): void {
    if (this.open) this.events.emitData(new Uint8Array(bytes));
  }

  onData(listener: (bytes: Uint8Array) => void): () => void {
    return this.events.onData(listener);
  }

  onClose(listener: (reason: string | null) => void): () => void {
    return this.events.onClose(listener);
  }

  /** Simulates the device vanishing. */
  drop(reason = 'Device disconnected'): void {
    if (!this.open) return;
    this.open = false;
    this.events.emitClose(reason);
  }

  close(): Promise<void> {
    if (this.open) {
      this.open = false;
      this.events.emitClose(null);
    }
    return Promise.resolve();
  }
}
