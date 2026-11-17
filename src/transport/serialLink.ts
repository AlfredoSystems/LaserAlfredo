/**
 * A raw byte pipe to the controller. Implemented by the Web Serial port and
 * by `FakeSerialLink` for tests. Nothing above this layer touches hardware.
 */
export interface SerialLink {
  readonly name: string;
  /** True until `close()` or the device disappears. */
  readonly isOpen: boolean;
  write(bytes: Uint8Array): Promise<void>;
  /** Registers a listener for incoming bytes; returns the unsubscribe function. */
  onData(listener: (bytes: Uint8Array) => void): () => void;
  /** Fires once when the link closes; `reason` is null for a deliberate close. */
  onClose(listener: (reason: string | null) => void): () => void;
  close(): Promise<void>;
}

export class SerialLinkClosedError extends Error {
  constructor(message = 'The serial link is closed.') {
    super(message);
    this.name = 'SerialLinkClosedError';
  }
}

/** Shared listener bookkeeping for link implementations. */
export class LinkEvents {
  private readonly dataListeners = new Set<(bytes: Uint8Array) => void>();
  private readonly closeListeners = new Set<(reason: string | null) => void>();

  onData(listener: (bytes: Uint8Array) => void): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  onClose(listener: (reason: string | null) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  emitData(bytes: Uint8Array): void {
    for (const listener of this.dataListeners) listener(bytes);
  }

  emitClose(reason: string | null): void {
    const listeners = [...this.closeListeners];
    this.closeListeners.clear();
    for (const listener of listeners) listener(reason);
  }
}
