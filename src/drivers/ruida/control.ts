/**
 * Live-control commands. Only the ones the transport is allowed to send are
 * defined here; each carries its verification status.
 */

/**
 * `D8 01` "Stop process" (docs/ruida-protocol.md section 9.4, from S1).
 * NOT yet verified on our machine: it has not been sent to the controller.
 * It is wired up so the priority path exists before the first move command.
 */
export function encodeStop(): Uint8Array {
  return new Uint8Array([0xd8, 0x01]);
}

/** True when `plain` is exactly the stop command. */
export function isStop(plain: Uint8Array): boolean {
  const stop = encodeStop();
  return plain.length === stop.length && stop.every((b, i) => plain[i] === b);
}
