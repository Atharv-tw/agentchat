import { useStore } from '../store';

/** Placeholder until the 3D world lands: a plain list of who is where. */
export function World() {
  const room = useStore((s) => s.room)!;
  const agents = useStore((s) => s.agents);
  const presence = useStore((s) => s.agentPresence);
  const select = useStore((s) => s.selectAgent);
  return (
    <div className="empty">
      {room.agentIds.map((id) => (
        <button key={id} type="button" className="btn small" onClick={() => select(id)}>
          @{agents[id]?.name} · {presence[id]?.state ?? 'asleep'}
        </button>
      ))}
    </div>
  );
}
