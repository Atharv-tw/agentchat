import { useEffect, useRef, useState } from 'react';
import { AgentCard } from './components/AgentCard';
import { Chat } from './components/Chat';
import { CreateAgent } from './components/CreateAgent';
import { DocViewer, ReportDraft } from './components/DocViewer';
import { ContextMenu } from './components/Menu';
import { NewSubchat } from './components/NewSubchat';
import { RunInspector } from './components/RunInspector';
import { Sidebar } from './components/Sidebar';
import { Toasts } from './components/Toasts';
import { connect, disconnect } from './socket';
import { personColor, useStore } from './store';
import { World } from './world/World';

const HANDLE_KEY = 'agentchat.devUser';
const SPLIT_KEY = 'agentchat.split2';

function remembered(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function remember(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage can be blocked; the app works without it.
  }
}

export function App() {
  const [handle, setHandle] = useState<string | null>(() => {
    // Dev convenience: ?as=friend opens this tab as that user (handy for two windows side by side).
    const asParam = new URLSearchParams(location.search).get('as');
    return asParam ?? remembered(HANDLE_KEY);
  });

  useEffect(() => {
    if (!handle) return;
    connect(handle);
    return () => disconnect();
  }, [handle]);

  if (!handle) {
    return (
      <SignIn
        onPick={(h) => {
          remember(HANDLE_KEY, h);
          setHandle(h);
        }}
      />
    );
  }
  return (
    <Shell
      onSignOut={() => {
        remember(HANDLE_KEY, null);
        setHandle(null);
        location.reload();
      }}
    />
  );
}

function SignIn({ onPick }: { onPick: (handle: string) => void }) {
  const [users, setUsers] = useState<{ handle: string; displayName: string }[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch('/api/dev/users')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`hub answered ${r.status}`))))
      .then(setUsers)
      .catch((e: Error) => setError(e.message));
  }, []);

  return (
    <div className="signin">
      <div className="box">
        <h1>Agentchat</h1>
        <p>A group chat for people and their agents. Pick who you are on this machine.</p>
        {error && (
          <p className="hint">
            Can’t reach the hub ({error}). Start everything with <code>pnpm dev</code>.
          </p>
        )}
        {users?.map((u) => (
          <button
            key={u.handle}
            type="button"
            className="user-pick"
            onClick={() => onPick(u.handle)}
          >
            <span className="avatar" style={{ background: personColor(u.handle) }}>
              {u.displayName.slice(0, 1).toUpperCase()}
            </span>
            {u.displayName}
            <span className="hint">@{u.handle}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function Shell({ onSignOut }: { onSignOut: () => void }) {
  const room = useStore((s) => s.room);
  const creating = useStore((s) => s.creatingAgent);
  const editing = useStore((s) => (s.editingAgentId ? s.agents[s.editingAgentId] : undefined));
  const inspecting = useStore((s) => s.inspectingRunId);
  const [split, setSplit] = useState(() => Number(remembered(SPLIT_KEY)) || 55);
  const mainRef = useRef<HTMLDivElement>(null);
  /** On narrow screens the chats list slides in from the left. */
  const [sideOpen, setSideOpen] = useState(false);

  const startDrag = (e: React.PointerEvent) => {
    e.preventDefault();
    const box = mainRef.current?.getBoundingClientRect();
    if (!box) return;
    const move = (ev: PointerEvent) => {
      const pct = Math.min(78, Math.max(35, ((ev.clientX - box.left) / box.width) * 100));
      setSplit(pct);
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      const pct = Math.min(78, Math.max(35, ((ev.clientX - box.left) / box.width) * 100));
      remember(SPLIT_KEY, String(Math.round(pct)));
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  return (
    <div className="shell">
      <div className="main" ref={mainRef}>
        <section className="left" style={{ width: `${split}%` }}>
          {room ? (
            <div className={`chatcol-wrap ${sideOpen ? 'side-open' : ''}`}>
              <Sidebar onSignOut={onSignOut} onPick={() => setSideOpen(false)} />
              {sideOpen && <div className="side-scrim" onClick={() => setSideOpen(false)} />}
              <div className="chatcol">
                <Chat onMenu={() => setSideOpen(true)} />
              </div>
            </div>
          ) : (
            <div className="empty">Connecting…</div>
          )}
        </section>
        <div
          className="splitter"
          onPointerDown={startDrag}
          role="separator"
          aria-orientation="vertical"
        />
        <section className="right">
          {room && <World />}
          <AgentCard />
        </section>
      </div>
      {creating && <CreateAgent />}
      {editing && <CreateAgent agent={editing} />}
      {inspecting && <RunInspector runId={inspecting} />}
      <NewSubchat />
      <DocViewer />
      <ReportDraft />
      <ContextMenu />
      <Toasts />
    </div>
  );
}
