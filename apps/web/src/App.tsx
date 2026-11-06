import { useEffect, useState } from 'react';
import { AgentCard } from './components/AgentCard';
import { ChatPanel } from './components/ChatPanel';
import { CreateAgent } from './components/CreateAgent';
import { DocViewer, ReportDraft } from './components/DocViewer';
import { ContextMenu } from './components/Menu';
import { NewSubchat } from './components/NewSubchat';
import { Rail } from './components/Rail';
import { RunInspector } from './components/RunInspector';
import { Toasts } from './components/Toasts';
import { connect, disconnect } from './socket';
import { personColor, useStore } from './store';
import { World } from './world/World';

const HANDLE_KEY = 'agentchat.devUser';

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
  const me = useStore((s) => s.me);
  const creating = useStore((s) => s.creatingAgent);
  const editing = useStore((s) => (s.editingAgentId ? s.agents[s.editingAgentId] : undefined));
  const inspecting = useStore((s) => s.inspectingRunId);
  const panelWidth = useStore((s) => s.panelWidth);
  const panelHidden = useStore((s) => s.panelHidden);
  useThemeAttribute();

  // The world is the whole background; the rail, the chat and the tools float over it.
  return (
    <div
      className={`stage ${panelHidden ? 'panel-hidden' : ''}`}
      style={
        { '--panel-w': `${Math.min(640, Math.max(340, panelWidth))}px` } as React.CSSProperties
      }
    >
      {me && <World />}
      <Rail onSignOut={onSignOut} />
      <ChatPanel />
      <AgentCard />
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

/** Puts the chosen theme on <html>, where the colours read it. */
function useThemeAttribute() {
  const theme = useStore((s) => s.theme);
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') delete root.dataset.theme;
    else root.dataset.theme = theme;
  }, [theme]);
}
