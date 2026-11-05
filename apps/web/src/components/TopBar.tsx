import { joinRoom, send } from '../socket';
import { personColor, useStore } from '../store';

export function TopBar({ onSignOut }: { onSignOut: () => void }) {
  const me = useStore((s) => s.me);
  const rooms = useStore((s) => s.rooms);
  const room = useStore((s) => s.room);
  const users = useStore((s) => s.users);
  const humans = useStore((s) => s.humanPresence);
  const bridge = useStore((s) => s.bridge);
  const connected = useStore((s) => s.connected);
  const setCreating = useStore((s) => s.setCreatingAgent);

  const claude = bridge.runtimes.find((r) => r.id === 'claude');
  const bridgeText = !bridge.online
    ? 'Your bridge is offline'
    : claude?.ok
      ? `Bridge online · ${claude.detail}`
      : 'Bridge online';

  const onRoom = (value: string) => {
    if (value === '__new') {
      const name = window.prompt('Name the new room');
      if (name?.trim()) send({ type: 'room.create', name: name.trim() });
      return;
    }
    joinRoom(value);
  };

  return (
    <header className="topbar">
      <div className="brand">
        <img src="/favicon.svg" alt="" />
        <span>Agentchat</span>
      </div>
      {room && (
        <select className="room-select" value={room.id} onChange={(e) => onRoom(e.target.value)}>
          {rooms.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
          <option value="__new">+ New room…</option>
        </select>
      )}
      <div className="members" title="People in this room">
        {room?.memberIds.map((id) => {
          const u = users[id];
          if (!u) return null;
          return (
            <span
              key={id}
              className="avatar"
              style={{ background: personColor(u.handle) }}
              title={`${u.displayName} (@${u.handle})${humans[id]?.online ? ', online' : ''}`}
            >
              {u.displayName.slice(0, 1).toUpperCase()}
              <span className={`dot ${humans[id]?.online ? 'on' : ''}`} />
            </span>
          );
        })}
      </div>
      <div className="spacer" />
      {!connected && <span className="badge">Reconnecting…</span>}
      <span
        className="badge"
        title={
          bridge.online
            ? bridge.runtimes.map((r) => `${r.id}: ${r.detail}`).join('\n')
            : 'Start your bridge (pnpm dev starts one) so your agents can work.'
        }
      >
        <span className={`led ${bridge.online ? 'on' : ''}`} />
        {bridgeText}
      </span>
      {room && (
        <button type="button" className="btn primary" onClick={() => setCreating(true)}>
          + New agent
        </button>
      )}
      {me && (
        <button type="button" className="btn small" onClick={onSignOut} title="Switch user">
          {me.displayName}
        </button>
      )}
    </header>
  );
}
