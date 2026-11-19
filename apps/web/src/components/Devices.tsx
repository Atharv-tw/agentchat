import type { DeviceInfo } from '@agentchat/protocol';
import { useEffect, useState } from 'react';
import { send } from '../socket';
import { useStore } from '../store';

const RUNTIME_NAME: Record<string, string> = { claude: 'Claude', codex: 'Codex' };

function Runtimes({ device }: { device: DeviceInfo }) {
  const shown = device.runtimes.filter((r) => r.id !== 'fake');
  if (!shown.length) return null;
  return (
    <span className="runtimes">
      {shown.map((r) => (
        <span key={r.id} className={r.ok ? 'ok' : 'off'} title={r.detail}>
          {RUNTIME_NAME[r.id] ?? r.id} {r.ok ? '✓' : '✗'}
        </span>
      ))}
    </span>
  );
}

/**
 * "Connect your computer": one command to paste in a terminal on the computer where Claude Code or
 * Codex is logged in. It installs the runner, links it with a short code, and starts it at login.
 * This browser approves it on its own (it made the code) and hands it the keys to your chats.
 */
export function ConnectComputer({
  onClose,
  why = 'menu',
  onCarryOn,
}: {
  onClose: () => void;
  why?: 'menu' | 'chat' | 'message';
  /** Go ahead with what you were doing without a computer (shown when the dialog was a check). */
  onCarryOn?: () => void;
}) {
  const pairCode = useStore((s) => s.pairCode);
  const devices = useStore((s) => s.devices);
  const [copied, setCopied] = useState(false);
  const [startedAt] = useState(Date.now());
  useEffect(() => {
    send({ type: 'pair.create' });
  }, []);
  const command = pairCode
    ? `curl -fsSL ${location.origin}/install.sh | sh -s -- ${pairCode.code}`
    : null;
  const computers = devices.filter((d) => d.kind === 'runner' && !d.revokedAt);
  const fresh = computers.find((d) => d.createdAt >= startedAt - 5_000 && d.sig);
  const asleep = computers.length > 0 && !computers.some((d) => d.online && d.sig);
  const lead =
    why === 'menu'
      ? null
      : asleep
        ? 'Your computer is off or offline, so your agents can’t answer. Turn it on, or connect another one.'
        : why === 'chat'
          ? 'Before your first chat: connect the computer that will run your agents. They use your own Claude or Codex plan.'
          : 'No computer of yours is connected, so your agents can’t answer yet. Connect one to run them.';
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: clicking outside closes, like the other dialogs
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal share" role="dialog" aria-label="Connect your computer">
        <h2>{fresh ? 'Connected' : 'Connect your computer'}</h2>
        {fresh ? (
          <p className="hint">
            <b>{fresh.name}</b> is linked. Your agents run there now, on your own plan.{' '}
            <Runtimes device={fresh} />
          </p>
        ) : (
          <>
            {lead && <p className="connect-lead">{lead}</p>}
            <p className="hint">
              Paste this in a terminal on the computer where you use Claude Code or Codex. It
              installs a small program that runs your agents there and starts it when you log in.
              Nothing else leaves that computer. The code works once, for 15 minutes.
            </p>
            <pre className="prompt-text">{command ?? 'Making a code…'}</pre>
            {command && (
              <p className="hint small">Waiting for it to connect… keep this tab open.</p>
            )}
          </>
        )}
        {computers.length > 0 && (
          <div className="computers">
            <h3>Your computers</h3>
            {computers.map((d) => (
              <div key={d.deviceId} className="computer-row">
                <span className={`dot ${d.online && d.sig ? 'on' : ''}`} />
                <span className="name">{d.name}</span>
                {d.sig ? (
                  <Runtimes device={d} />
                ) : (
                  <>
                    <span className="hint small">waiting for your OK</span>
                    <button
                      type="button"
                      className="btn primary small"
                      onClick={() => send({ type: 'device.approve', deviceId: d.deviceId })}
                    >
                      Approve
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="link"
                  onClick={() => {
                    if (confirm(`Disconnect ${d.name}? Your agents stop running there.`))
                      send({ type: 'device.revoke', deviceId: d.deviceId });
                  }}
                >
                  Disconnect
                </button>
              </div>
            ))}
          </div>
        )}
        <footer>
          {onCarryOn && !fresh ? (
            <button type="button" className="btn" onClick={onCarryOn}>
              {why === 'chat' ? 'Not now, make the chat' : 'Not now, send it'}
            </button>
          ) : (
            <button type="button" className="btn" onClick={onCarryOn ?? onClose}>
              {fresh && onCarryOn ? (why === 'chat' ? 'Make the chat' : 'Send it') : 'Done'}
            </button>
          )}
          {command && !fresh && (
            <button
              type="button"
              className="btn primary"
              onClick={() =>
                void navigator.clipboard?.writeText(command).then(() => setCopied(true))
              }
            >
              {copied ? 'Copied' : 'Copy'}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}

/** A new browser of yours asked to join: approve it here (it gets your keys) or say it isn't you. */
export function PendingDevices() {
  const pending = useStore((s) => s.pendingDevices).filter((d) => d.kind === 'browser');
  const [dismissed, setDismissed] = useState<string[]>([]);
  const next = pending.find((d) => !dismissed.includes(d.deviceId));
  if (!next) return null;
  return (
    <div className="backdrop">
      <div className="modal share" role="dialog" aria-label="A new browser">
        <h2>Is this you?</h2>
        <p className="hint">
          <b>{next.name}</b> wants to open your chats. Approve it only if you just signed in there.
          It gets the keys to your chats.
        </p>
        <footer>
          <button
            type="button"
            className="btn"
            onClick={() => {
              setDismissed((d) => [...d, next.deviceId]);
              send({ type: 'device.revoke', deviceId: next.deviceId });
            }}
          >
            Not me
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={() => {
              setDismissed((d) => [...d, next.deviceId]);
              send({ type: 'device.approve', deviceId: next.deviceId });
            }}
          >
            Approve
          </button>
        </footer>
      </div>
    </div>
  );
}

/** Shown on a browser that isn't approved yet, or when Agentchat is open in another tab. */
export function DeviceGate() {
  const device = useStore((s) => s.device);
  if (device.state === 'busy')
    return (
      <div className="signin">
        <div className="box">
          <h1>Agentchat is open in another tab</h1>
          <p className="hint">
            Your chats live in this browser, so one tab at a time. Close the other tab and reload
            this one.
          </p>
        </div>
      </div>
    );
  if (device.state === 'pending')
    return (
      <div className="signin">
        <div className="box">
          <h1>Approve this browser</h1>
          <p className="hint">
            Your chats are encrypted and only your devices can read them. Open Agentchat on a device
            you already use (or a computer you connected) and approve this browser there. This page
            carries on by itself once you do.
          </p>
        </div>
      </div>
    );
  return null;
}
