import { useEffect, useState } from 'react';
import { send } from '../socket';
import { useStore } from '../store';
import { Chat } from './Chat';

const MIN = 340;
const MAX = 640;
/** The world keeps at least this much width beside the panel. */
const WORLD_MIN = 160;

const clampWidth = (w: number) =>
  Math.round(Math.min(MAX, Math.max(MIN, Math.min(w, window.innerWidth - WORLD_MIN))));

/** Below this width the panel covers the world instead of sitting beside it. */
export const NARROW = 860;
/** The rail's collapsed width plus its margins: what it covers on the left. */
export const RAIL_SPACE = 68;

/** How much of the window's right side the panel covers, so the world can centre beside it. */
export function panelSpace(width: number, hidden: boolean): number {
  if (hidden || window.innerWidth < NARROW) return 0;
  return clampWidth(width) + 24;
}

/**
 * The chat, floating on the right over the world. It always shows a chat: the one open last
 * time, or a first-run welcome when there are none yet. Drag its left edge to resize it.
 */
export function ChatPanel() {
  const width = useStore((s) => s.panelWidth);
  const setWidth = useStore((s) => s.setPanelWidth);
  const hidden = useStore((s) => s.panelHidden);

  const startDrag = (e: React.PointerEvent) => {
    e.preventDefault();
    const at = (ev: PointerEvent) => clampWidth(window.innerWidth - ev.clientX - 12);
    const move = (ev: PointerEvent) => setWidth(at(ev));
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setWidth(at(ev), true);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  return (
    <aside
      className={`chatpanel glass ${hidden ? 'hidden' : ''}`}
      style={{ width: clampWidth(width) }}
      aria-label="Chat"
    >
      <div
        className="panel-resize"
        onPointerDown={startDrag}
        onDoubleClick={() => setWidth(440, true)}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize the chat"
      />
      <PanelBody />
    </aside>
  );
}

function PanelBody() {
  const connected = useStore((s) => s.connected);
  const me = useStore((s) => s.me);
  const rooms = useStore((s) => s.rooms);
  const room = useStore((s) => s.room);
  const bridge = useStore((s) => s.bridge);
  const hasAgents = useStore((s) => Object.values(s.myAgents).some((a) => a.retiredAt === null));

  if (!me) return <Connecting connected={connected} />;
  if (rooms.length === 0) return <Welcome />;
  if (!room) return <div className="panel-note">Opening your chat…</div>;
  return (
    <>
      {connected && !bridge.online && hasAgents && (
        <div className="asleep">
          <b>Your agents are asleep:</b> no computer of yours is connected to run them. Click your
          name, then “Connect your computer”.
        </div>
      )}
      <Chat />
    </>
  );
}

/** Before the hub has said hello. After a few seconds, say how to start it. */
function Connecting({ connected }: { connected: boolean }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), 4000);
    return () => clearTimeout(t);
  }, []);
  return (
    <div className="panel-note">
      <div className="spinner" aria-hidden="true" />
      <b>{connected ? 'Loading your chats…' : 'Connecting to the hub…'}</b>
      {slow && !connected && (
        <p className="hint">
          Still trying. If nothing is running, start everything with <code>pnpm dev</code>.
        </p>
      )}
    </div>
  );
}

const IDEAS = ['Side project', 'Study group', 'Launch plan', 'Bug bash'];

/** First run: no chats yet. Name one, and it opens with agents to add. */
function Welcome() {
  const me = useStore((s) => s.me)!;
  const [name, setName] = useState('');
  const [sent, setSent] = useState(false);
  const withComputer = useStore((s) => s.withComputer);
  const create = (value: string) => {
    if (!value.trim() || sent) return;
    withComputer('chat', () => {
      setSent(true);
      send({ type: 'room.create', name: value.trim() });
    });
  };
  return (
    <div className="welcome">
      <h2>Welcome, {me.displayName}</h2>
      <p>
        A chat is where you and your friends talk, and call in agents when you want help. The office
        behind this panel shows everyone: agents at the table when free, at their desks when
        working, asleep when their owner is offline.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          create(name);
        }}
      >
        <label className="field">
          <span>Name your first chat</span>
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="What are you working on?"
            maxLength={80}
          />
        </label>
        <div className="starters">
          {IDEAS.map((idea) => (
            <button key={idea} type="button" className="pill" onClick={() => setName(idea)}>
              {idea}
            </button>
          ))}
        </div>
        <button type="submit" className="btn primary" disabled={!name.trim() || sent}>
          {sent ? 'Creating…' : 'Create chat'}
        </button>
      </form>
      <p className="hint">Next, you pick a few agents to sit in it.</p>
    </div>
  );
}
