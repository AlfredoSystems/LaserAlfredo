import { LinkEvents, SerialLinkClosedError, type SerialLink } from './serialLink';

/** FTDI FT245R, the USB chip in the RDC6445S (docs/ruida-protocol.md 9.1). */
export const RUIDA_USB_FILTER: SerialPortFilter = { usbVendorId: 0x0403, usbProductId: 0x6001 };

/**
 * The FT245R is a FIFO, so these settings never reach the controller; they
 * are what RDWorks sets. Hardware flow control is real and must stay on.
 */
const PORT_OPTIONS: SerialOptions = {
  baudRate: 19200,
  dataBits: 8,
  stopBits: 1,
  parity: 'none',
  flowControl: 'hardware',
};

/** Why Web Serial cannot be used here, or null when it can. */
export function webSerialUnavailableReason(): string | null {
  if (typeof navigator === 'undefined') return 'Not running in a browser.';
  if (navigator.serial) return null;
  if (typeof window !== 'undefined' && !window.isSecureContext) {
    return 'Web Serial needs a secure page: open the app at http://localhost or over https, not a LAN address.';
  }
  return 'This browser has no Web Serial API. Use Chrome or Edge.';
}

/**
 * Asks the user for a port (must run from a click) and opens it. The chooser
 * is filtered to the controller's FTDI chip so only the laser shows up.
 */
export async function requestWebSerialLink(): Promise<SerialLink> {
  const serial = navigator.serial;
  if (!serial) throw new Error(webSerialUnavailableReason() ?? 'Web Serial is unavailable.');
  const port = await serial.requestPort({ filters: [RUIDA_USB_FILTER] });
  await port.open(PORT_OPTIONS);
  return new WebSerialLink(port);
}

class WebSerialLink implements SerialLink {
  readonly name: string;
  private open = true;
  private readonly events = new LinkEvents();
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private closing: Promise<void> | null = null;

  constructor(private readonly port: SerialPort) {
    const info = port.getInfo();
    const id = [info.usbVendorId, info.usbProductId]
      .map((n) => (n === undefined ? '????' : n.toString(16).padStart(4, '0')))
      .join(':');
    this.name = `USB serial ${id}`;
    if (!port.writable || !port.readable) throw new Error('The serial port has no data streams.');
    this.writer = port.writable.getWriter();
    void this.readLoop(port.readable);
  }

  get isOpen(): boolean {
    return this.open;
  }

  private async readLoop(readable: ReadableStream<Uint8Array>): Promise<void> {
    let reason: string | null = null;
    try {
      // One reader for the life of the link; a new one is needed after a fatal error, which we treat as a drop.
      this.reader = readable.getReader();
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        if (value && value.length > 0) this.events.emitData(value);
      }
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    } finally {
      this.reader?.releaseLock();
      this.reader = null;
    }
    if (this.open) {
      // The device went away (or the stream errored) while we thought we were open.
      this.open = false;
      await this.release();
      this.events.emitClose(reason ?? 'Device disconnected');
    }
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (!this.open) throw new SerialLinkClosedError();
    // The stream writer queues concurrent writes in call order, so a stop
    // issued while a query is being written goes out right behind it.
    await this.writer.write(new Uint8Array(bytes));
  }

  onData(listener: (bytes: Uint8Array) => void): () => void {
    return this.events.onData(listener);
  }

  onClose(listener: (reason: string | null) => void): () => void {
    return this.events.onClose(listener);
  }

  private async release(): Promise<void> {
    try {
      await this.writer.close();
    } catch {
      // The port may already be gone.
    }
    try {
      await this.port.close();
    } catch {
      // Same.
    }
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.closing = (async () => {
        if (!this.open) return;
        this.open = false;
        try {
          await this.reader?.cancel();
        } catch {
          // Cancelling an idle reader is enough to end the read loop.
        }
        await this.release();
        this.events.emitClose(null);
      })();
    }
    return this.closing;
  }
}
