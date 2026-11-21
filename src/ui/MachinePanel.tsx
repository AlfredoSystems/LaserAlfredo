import type { RuidaOrigin } from '../drivers/ruida/job';
import { useJobStore } from './jobStore';
import { JOG_SPEEDS_MM_S, JOG_STEPS_MM, useMachineStore } from './machineStore';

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
      title="Stops the head within about a second and cancels a jog or frame in progress (Ruida D8 01, verified on the machine)."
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
  const motion = useMachineStore((state) => state.motion);
  const job = useMachineStore((state) => state.job);
  const connected = status === 'connected';
  const activity = job !== 'idle' ? `job ${job}` : motion !== 'idle' ? motion : '';
  const text = connected
    ? sample
      ? `Laser X ${sample.xMm.toFixed(2)}  Y ${sample.yMm.toFixed(2)} mm${activity ? ` · ${activity}` : ''}`
      : 'Laser connected'
    : status === 'connecting'
      ? 'Laser connecting…'
      : 'Laser not connected';
  return (
    <span className="machine-chip" data-testid="machine-chip">
      <span className={`machine-dot ${connected ? 'machine-dot-on' : ''}`} aria-hidden="true" />
      <span className="machine-pos">{text}</span>
      {connected && <JobButtons compact />}
      {connected && <StopButton compact />}
    </span>
  );
}

/** Pause and resume for a running job; hidden when no job is running. */
function JobButtons({ compact = false }: { compact?: boolean }) {
  const job = useMachineStore((state) => state.job);
  const { pauseJob, resumeJob } = useMachineStore.getState();
  if (job !== 'running' && job !== 'paused') return null;
  const suffix = compact ? '-header' : '';
  return job === 'running' ? (
    <button type="button" data-testid={`job-pause${suffix}`} title="Pause the job (D8 02, verified)" onClick={() => void pauseJob()}>
      Pause
    </button>
  ) : (
    <button
      type="button"
      className="primary"
      data-testid={`job-resume${suffix}`}
      title="Resume the paused job (D8 03, verified)"
      onClick={() => void resumeJob()}
    >
      Resume
    </button>
  );
}

function JogPad() {
  const status = useMachineStore((state) => state.status);
  const motion = useMachineStore((state) => state.motion);
  const sample = useMachineStore((state) => state.sample);
  const step = useMachineStore((state) => state.jogStepMm);
  const speed = useMachineStore((state) => state.jogSpeedMmS);
  const { jog, setJogStep, setJogSpeed } = useMachineStore.getState();
  const disabled = status !== 'connected' || motion !== 'idle' || sample === null;
  const button = (label: string, dx: number, dy: number, testId: string, title: string) => (
    <button
      type="button"
      className="jog-button"
      disabled={disabled}
      data-testid={testId}
      title={`${title} by ${step} mm (laser off)`}
      onClick={() => void jog(dx, dy)}
    >
      {label}
    </button>
  );
  return (
    <>
      <div className="jog-pad" role="group" aria-label="Jog">
        <span />
        {button('▲', 0, -step, 'jog-up', 'Move the head towards the rear')}
        <span />
        {button('◀', -step, 0, 'jog-left', 'Move the head left')}
        <span className="jog-step" data-testid="jog-step-label">
          {step} mm
        </span>
        {button('▶', step, 0, 'jog-right', 'Move the head right')}
        <span />
        {button('▼', 0, step, 'jog-down', 'Move the head towards the front')}
        <span />
      </div>
      <div className="field-grid">
        <label className="field" title="Distance of one jog">
          <span className="field-label">Step</span>
          <select
            className="field-select"
            value={step}
            data-testid="jog-step"
            onChange={(event) => setJogStep(Number(event.target.value))}
          >
            {JOG_STEPS_MM.map((mm) => (
              <option key={mm} value={mm}>
                {mm} mm
              </option>
            ))}
          </select>
        </label>
        <label className="field" title="Speed of jogs. Framing always runs at 100 mm/s.">
          <span className="field-label">Speed</span>
          <select
            className="field-select"
            value={speed}
            data-testid="jog-speed"
            onChange={(event) => setJogSpeed(Number(event.target.value))}
          >
            {JOG_SPEEDS_MM_S.map((mmS) => (
              <option key={mmS} value={mmS}>
                {mmS} mm/s
              </option>
            ))}
          </select>
        </label>
      </div>
    </>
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
  const motion = useMachineStore((state) => state.motion);
  const job = useMachineStore((state) => state.job);
  const lastJobName = useMachineStore((state) => state.lastJobName);
  const origin = useJobStore((state) => state.origin);
  const built = useJobStore((state) => state.built);
  const { connect, disconnect, frame } = useMachineStore.getState();
  const connected = status === 'connected';
  const idle = motion === 'idle' && job === 'idle';
  const canFrame = connected && idle && sample !== null && built?.job.bounds != null && built.problem === null;

  return (
    <section className="panel" aria-label="Machine" data-testid="machine-panel">
      <h2 className="panel-title">
        Machine <span className="panel-count">{STATUS_LABELS[status]}</span>
      </h2>
      {unavailableReason && <p className="panel-warning">{unavailableReason}</p>}
      <div className="row">
        {connected ? (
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
        <JobButtons />
        <StopButton />
      </div>
      {connected && job !== 'idle' && (
        <p className="panel-warning" data-testid="machine-job-state">
          Job {job}
          {lastJobName ? ` (${lastJobName})` : ''}. Stop aborts it and returns the head.
        </p>
      )}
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
      {connected && (
        <dl className="stats stats-pairs machine-pos" data-testid="machine-position">
          <dt>X</dt>
          <dd>{sample ? `${sample.xMm.toFixed(3)} mm` : '…'}</dd>
          <dt>Y</dt>
          <dd>{sample ? `${sample.yMm.toFixed(3)} mm` : '…'}</dd>
          <dt>Status</dt>
          <dd title="Raw status word: 0x08000000 idle, 0x0D028000 moving, 0x08100000 stopped by command">
            {sample ? hex32(sample.statusRaw) : '…'}
          </dd>
        </dl>
      )}
      <JogPad />
      <button
        type="button"
        disabled={!canFrame}
        data-testid="machine-frame"
        title="Traces the job's bounding box at 100 mm/s with the laser off, then returns the head. Refused if the box leaves the bed."
        onClick={() => void frame()}
      >
        {motion === 'framing' ? 'Framing… (Stop to abort)' : 'Frame job'}
      </button>
      {connected && (
        <p className="panel-warning">
          X and Y are machine coordinates. Jog directions and the bed marker assume machine zero is at the{' '}
          {ORIGIN_LABELS[origin]} corner (set in the Job panel). If the marker or a jog is mirrored, change that setting.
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
