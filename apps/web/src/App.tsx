import { useEffect, useState } from 'react';
import { AgentCard } from './components/AgentCard';
import { ChatPanel } from './components/ChatPanel';
import { CreateAgent } from './components/CreateAgent';
import { ConnectComputer, DeviceGate, PendingDevices } from './components/Devices';
import { DocViewer, ReportDraft } from './components/DocViewer';
import { ContextMenu } from './components/Menu';
import { NewSubchat } from './components/NewSubchat';
import { Rail } from './components/Rail';
import { RunInspector } from './components/RunInspector';
import { Toasts } from './components/Toasts';
import { Landing } from './landing/Landing';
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

type Session =
  | { mode: 'dev'; users: { handle: string; displayName: string }[] }
  | { mode: 'invite'; user: { handle: string; displayName: string } | null; github?: boolean };

/**
 * Who is using this page. On a dev hub you pick a seeded user; on a hosted hub you are whoever
 * your session cookie says, or you join with an invite link.
 */
export function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [handle, setHandle] = useState<string | null>(null);

  useEffect(() => {
    fetch('/api/session')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`hub answered ${r.status}`))))
      .then((s: Session) => {
        setSession(s);
        if (s.mode === 'invite') setHandle(s.user?.handle ?? null);
        else {
          // Dev convenience: ?as=friend opens this tab as that user (handy for two windows).
          const asParam = new URLSearchParams(location.search).get('as');
          setHandle(asParam ?? remembered(HANDLE_KEY));
        }
      })
      .catch((e: Error) => setError(e.message));
  }, []);

  useEffect(() => {
    if (!handle || !session) return;
    connect(handle, session.mode === 'invite');
    return () => disconnect();
  }, [handle, session]);

  if (error || !session) {
    return (
      <div className="signin">
        <div className="box">
          <h1>Agentchat</h1>
          {error ? (
            <p className="hint">
              Can’t reach the hub ({error}). If you run it yourself, start it with{' '}
              <code>pnpm dev</code>.
            </p>
          ) : (
            <p className="hint">Connecting…</p>
          )}
        </div>
      </div>
    );
  }
  const params = new URLSearchParams(location.search);
  // Anyone signed out without an invite link sees the front door (`?landing` shows it in dev).
  if (params.has('landing') || (!handle && session.mode === 'invite' && !params.get('invite')))
    return <Landing github={session.mode === 'invite' && Boolean(session.github)} />;
  if (!handle) {
    return session.mode === 'dev' ? (
      <SignIn
        users={session.users}
        onPick={(h) => {
          remember(HANDLE_KEY, h);
          setHandle(h);
        }}
      />
    ) : (
      <Join />
    );
  }
  return (
    <Shell
      hosted={session.mode === 'invite'}
      onSignOut={() => {
        if (session.mode === 'invite') {
          void fetch('/api/signout', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          }).finally(() => location.reload());
          return;
        }
        remember(HANDLE_KEY, null);
        setHandle(null);
        location.reload();
      }}
    />
  );
}

function SignIn({
  users,
  onPick,
}: {
  users: { handle: string; displayName: string }[];
  onPick: (handle: string) => void;
}) {
  return (
    <div className="signin">
      <div className="box">
        <h1>Agentchat</h1>
        <p>A group chat for people and their agents. Pick who you are on this machine.</p>
        {users.map((u) => (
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

/** Joining a hosted hub from an invite link: pick a name, and you're in. */
function Join() {
  const code = new URLSearchParams(location.search).get('invite');
  const [check, setCheck] = useState<{ ok: boolean; owner: boolean } | null>(null);
  const [name, setName] = useState('');
  const [handle, setHandle] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!code) return;
    fetch(`/api/invite?code=${encodeURIComponent(code)}`)
      .then((r) => r.json())
      .then(setCheck)
      .catch(() => setCheck({ ok: false, owner: false }));
  }, [code]);

  const suggested = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 24);
  const join = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await fetch('/api/join', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, displayName: name, handle: handle || suggested }),
    });
    const body = (await res.json()) as { error?: string };
    if (!res.ok) {
      setError(body.error ?? 'Could not join.');
      setBusy(false);
      return;
    }
    // Drop the code from the address so it isn't left in history or shared by accident.
    location.replace('/');
  };

  return (
    <div className="signin">
      <div className="box">
        <h1>Agentchat</h1>
        {!code ? (
          <p>
            This is a private group chat for people and their agents. To join, open the invite link
            someone in it sent you.
          </p>
        ) : check && !check.ok ? (
          <p>
            This invite link was already used or has expired. Ask whoever sent it for a new one.
          </p>
        ) : (
          <form className="join" onSubmit={join}>
            <p>
              {check?.owner
                ? 'You’re setting this hub up. You’ll be its admin and can invite your friends.'
                : 'You’ve been invited. Pick the name others will see.'}
            </p>
            <label className="field">
              <span>Your name</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Atharv"
                maxLength={40}
                required
              />
            </label>
            <label className="field">
              <span>Username (how people @mention you)</span>
              <input
                value={handle}
                onChange={(e) => setHandle(e.target.value.toLowerCase())}
                placeholder={suggested || 'e.g. atharv'}
                maxLength={24}
              />
            </label>
            {error && <p className="hint error-text">{error}</p>}
            <button type="submit" className="btn primary" disabled={busy || !name.trim()}>
              {busy ? 'Joining…' : 'Join'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

/** "Connect your computer", wherever it was opened from (the menu, a new chat, a message). */
function ConnectDialog() {
  const connect = useStore((s) => s.connect);
  const close = useStore((s) => s.closeConnect);
  if (!connect) return null;
  return (
    <ConnectComputer
      why={connect.why}
      onClose={() => close(false)}
      onCarryOn={connect.why === 'menu' ? undefined : () => close(true)}
    />
  );
}

function Shell({ onSignOut, hosted }: { onSignOut: () => void; hosted: boolean }) {
  const gate = useStore((s) => s.device.state);
  if (gate === 'pending' || gate === 'busy') return <DeviceGate />;
  return <Stage onSignOut={onSignOut} hosted={hosted} />;
}

function Stage({ onSignOut, hosted }: { onSignOut: () => void; hosted: boolean }) {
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
      <PendingDevices />
      <ConnectDialog />
      <Rail onSignOut={onSignOut} hosted={hosted} />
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
