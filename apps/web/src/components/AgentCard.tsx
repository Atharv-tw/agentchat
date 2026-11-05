import { useState } from 'react';
import { send } from '../socket';
import { useStore } from '../store';

const STATE_TEXT = {
  asleep: 'Asleep: its owner’s bridge is offline',
  idle: 'Idle at the table',
  talking: 'Talking in the room',
  working: 'Working at its desk',
  waiting: 'Waiting for its owner to approve a tool',
} as const;

const CALL_TEXT = { owner: 'Only its owner', room: 'Anyone in the room', list: 'Chosen people' };
const POLICY_TEXT = {
  chat: 'Talk only',
  read: 'Read files and the web',
  write: 'Read and change files (asks first)',
};

export function AgentCard() {
  const id = useStore((s) => s.selectedAgentId);
  const agent = useStore((s) => (id ? s.agents[id] : undefined));
  const presence = useStore((s) => (id ? s.agentPresence[id] : undefined));
  const me = useStore((s) => s.me);
  const users = useStore((s) => s.users);
  const room = useStore((s) => s.room);
  const templates = useStore((s) => s.templates);
  const runs = useStore((s) => s.runs);
  const select = useStore((s) => s.selectAgent);
  const edit = useStore((s) => s.setEditingAgent);
  const inspect = useStore((s) => s.inspectRun);
  const [retiring, setRetiring] = useState(false);
  const [deleteMemory, setDeleteMemory] = useState(false);

  if (!agent || agent.retiredAt !== null || !room) return null;
  const template = templates.find((t) => t.id === agent.template);
  const owner = users[agent.ownerId];
  const mine = agent.ownerId === me?.id;
  const state = presence?.state ?? 'asleep';
  const fill = presence?.contextFill ?? null;
  const lastRun = Object.values(runs)
    .filter((r) => r.agentId === agent.id)
    .sort((a, b) => b.createdAt - a.createdAt)[0];
  const canCall =
    mine ||
    agent.callRule === 'room' ||
    (agent.callRule === 'list' && me !== null && agent.allowedCallers.includes(me.id));

  return (
    <aside className="card">
      <div className="row">
        <span
          className="avatar"
          style={{ background: template?.color ?? '#888', width: 34, height: 34 }}
        >
          {agent.name.slice(0, 1).toUpperCase()}
        </span>
        <div>
          <h3>@{agent.name}</h3>
          <div className="hint">
            {template?.name ?? agent.template} · {owner?.displayName ?? 'someone'}’s agent
          </div>
        </div>
        <button type="button" className="close" onClick={() => select(null)} aria-label="Close">
          ×
        </button>
      </div>
      <div className="row">
        <span className={`state ${state}`}>{STATE_TEXT[state]}</span>
        {presence && presence.queued > 0 && <span className="hint">{presence.queued} waiting</span>}
      </div>
      {presence?.activity && <div className="activity">{presence.activity}</div>}
      {fill !== null && (
        <div title="How full its context was on its last turn">
          <div className="hint">Context {Math.round(fill * 100)}% full</div>
          <div className="meter">
            <div
              style={{
                width: `${Math.max(2, fill * 100)}%`,
                background:
                  fill > 0.7 ? 'var(--danger)' : fill > 0.45 ? 'var(--warn)' : 'var(--ok)',
              }}
            />
          </div>
        </div>
      )}
      <dl className="meta">
        <dt>Engine</dt>
        <dd>
          {agent.runtime === 'fake' ? 'Fake (testing)' : agent.runtime} · {agent.model}
        </dd>
        <dt>Who can call</dt>
        <dd>
          {CALL_TEXT[agent.callRule]}
          {agent.acceptsAgentCalls ? ', and other agents' : ''}
        </dd>
        <dt>Tools</dt>
        <dd>{POLICY_TEXT[agent.toolPolicy]}</dd>
        {agent.toolPolicy !== 'chat' && (
          <>
            <dt>Works in</dt>
            <dd>{agent.workspaceLabel ?? 'its own folder'}</dd>
          </>
        )}
      </dl>
      {mine ? (
        <div className="actions">
          <button
            type="button"
            className="btn small primary"
            onClick={() => send({ type: 'dm.open', roomId: room.id, agentId: agent.id })}
          >
            Talk privately
          </button>
          {(state === 'talking' ||
            state === 'working' ||
            state === 'waiting' ||
            (presence?.queued ?? 0) > 0) && (
            <button
              type="button"
              className="btn small"
              onClick={() => send({ type: 'agent.stop', agentId: agent.id })}
            >
              Stop
            </button>
          )}
          <button type="button" className="btn small" onClick={() => edit(agent.id)}>
            Settings
          </button>
          {lastRun && (
            <button type="button" className="btn small" onClick={() => inspect(lastRun.id)}>
              Last context
            </button>
          )}
          <button type="button" className="btn small danger" onClick={() => setRetiring(true)}>
            Retire
          </button>
        </div>
      ) : (
        <div className="hint">
          {canCall
            ? `Mention @${agent.name} in the room to call it. It runs on ${owner?.displayName ?? 'its owner'}’s plan.`
            : `Only ${CALL_TEXT[agent.callRule].toLowerCase()} can call it.`}
        </div>
      )}
      {retiring && (
        <div className="field">
          <span>Retire @{agent.name}? It leaves every room and stops working.</span>
          <label className="hint" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={deleteMemory}
              onChange={(e) => setDeleteMemory(e.target.checked)}
            />
            Also delete its private memory for good
          </label>
          <div className="actions">
            <button
              type="button"
              className="btn small danger"
              onClick={() => {
                send({ type: 'agent.retire', agentId: agent.id, deleteMemory });
                setRetiring(false);
                select(null);
              }}
            >
              Retire it
            </button>
            <button type="button" className="btn small" onClick={() => setRetiring(false)}>
              Keep it
            </button>
          </div>
        </div>
      )}
    </aside>
  );
}
