import type { RuidaOrigin } from '../drivers/ruida/job';
import { useJobStore } from './jobStore';
import { useMachineStore } from './machineStore';

const ORIGIN_LABELS: Record<RuidaOrigin, string> = {
  'top-left': 'rear left',
  'top-right': 'rear right',
  'bottom-left': 'front left',
  'bottom-right': 'front right',
};

const STATUS_LABELS = {
  disconnected: 'not connected',
  connecting: 'connecting…',
  connected: 'connected',
} as const;

function hex32(value: number): string {
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
}

function StopButton({ compact = false }: { compact?: boolean }) {
  const status = useMachineStore((state) => state.status);
  const { stop } = useMachineStore.getState();
  return (
    <button
      type="button"
      className="danger"
      disabled={status !== 'connected'}
      data-testid={compact ? 'machine-stop-header' : 'machine-stop'}
      title="Sends the Ruida stop command (D8 01) ahead of anything queued. Not yet verified on the machine; keep a hand on the panel's Stop too."
      onClick={() => void stop()}
    >
      Stop
    </button>
  );
}

/** Header strip: connection dot, live position and the stop button. */
export function MachineChip() {
  const status = useMachineStore((state) => state.status);
  const sample = useMachineStore((state) => state.sample);
  const connected = status === 'connected';
  return (
    <span className="machine-chip" data-testid="machine-chip">
      <span className={`machine-dot ${connected ? 'machine-dot-on' : ''}`} aria-hidden="true" />
      <span className="machine-pos">
        {connected
          ? sample
            ? `Laser X ${sample.xMm.toFixed(2)}  Y ${sample.yMm.toFixed(2)} mm`
            : 'Laser connected'
          : status === 'connecting'
            ? 'Laser connecting…'
            : 'Laser not connected'}
      </span>
      {connected && <StopButton compact />}
    </span>
  );
}

export function MachinePanel() {
  const unavailableReason = useMachineStore((state) => state.unavailableReason);
  const status = useMachineStore((state) => state.status);
  const linkName = useMachineStore((state) => state.linkName);
  const info = useMachineStore((state) => state.info);
  const sample = useMachineStore((state) => state.sample);
  const error = useMachineStore((state) => state.error);
  const stopSentAt = useMachineStore((state) => state.stopSentAt);
  const origin = useJobStore((state) => state.origin);
  const { connect, disconnect } = useMachineStore.getState();

  return (
    <section className="panel" aria-label="Machine" data-testid="machine-panel">
      <h2 className="panel-title">
        Machine <span className="panel-count">{STATUS_LABELS[status]}</span>
      </h2>
      {unavailableReason && <p className="panel-warning">{unavailableReason}</p>}
      <div className="row">
        {status === 'connected' ? (
          <button type="button" data-testid="machine-disconnect" onClick={() => void disconnect()}>
            Disconnect
          </button>
        ) : (
          <button
            type="button"
            className="primary"
            disabled={unavailableReason !== null || status === 'connecting'}
            data-testid="machine-connect"
            title="Pick the laser's USB serial port"
            onClick={() => void connect()}
          >
            {status === 'connecting' ? 'Connecting…' : 'Connect…'}
          </button>
        )}
        <StopButton />
      </div>
      {status === 'disconnected' && !unavailableReason && (
        <p className="panel-empty">Plug the laser's USB cable into this computer, close LightBurn, then connect.</p>
      )}
      {info && (
        <dl className="stats stats-pairs" data-testid="machine-info">
          <dt>Port</dt>
          <dd>{linkName}</dd>
          <dt>Firmware</dt>
          <dd>{info.firmware || '?'}</dd>
          <dt>Card ID</dt>
          <dd>{hex32(info.cardId)}</dd>
        </dl>
      )}
      {status === 'connected' && (
        <dl className="stats stats-pairs machine-pos" data-testid="machine-position">
          <dt>X</dt>
          <dd>{sample ? `${sample.xMm.toFixed(3)} mm` : '…'}</dd>
          <dt>Y</dt>
          <dd>{sample ? `${sample.yMm.toFixed(3)} mm` : '…'}</dd>
          <dt>Status</dt>
          <dd title="Raw status word; its bits are not decoded yet">{sample ? hex32(sample.statusRaw) : '…'}</dd>
        </dl>
      )}
      {status === 'connected' && (
        <p className="panel-warning">
          X and Y are machine coordinates. The marker on the bed assumes machine zero is at the {ORIGIN_LABELS[origin]}{' '}
          corner (set in the Job panel). If the marker is mirrored, change that setting.
        </p>
      )}
      {stopSentAt !== null && (
        <p className="panel-warning" data-testid="machine-stop-sent">
          Stop sent at {new Date(stopSentAt).toLocaleTimeString()}.
        </p>
      )}
      {error && (
        <p className="panel-error" data-testid="machine-error">
          {error}
        </p>
      )}
    </section>
  );
}
