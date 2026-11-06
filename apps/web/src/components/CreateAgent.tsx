import type { Agent, CallRule, RuntimeId, ToolPolicy } from '@agentchat/protocol';
import { useMemo, useState } from 'react';
import { send } from '../socket';
import { useStore } from '../store';

const MODELS: Record<RuntimeId, string[]> = {
  claude: ['haiku', 'sonnet', 'opus'],
  codex: ['gpt-5-codex'],
  fake: ['fake'],
};

const POLICIES: { id: ToolPolicy; label: string; hint: string }[] = [
  { id: 'chat', label: 'Talk only', hint: 'No file or shell tools.' },
  { id: 'read', label: 'Read', hint: 'Reads its folder and the web.' },
  { id: 'write', label: 'Read and change', hint: 'Edits and runs commands; asks you first.' },
];

/** Creates an agent, or edits one when `agent` is given. */
export function CreateAgent({ agent }: { agent?: Agent }) {
  const templates = useStore((s) => s.templates);
  const room = useStore((s) => s.room)!;
  const users = useStore((s) => s.users);
  const me = useStore((s) => s.me)!;
  const bridge = useStore((s) => s.bridge);
  const setEditing = useStore((s) => s.setEditingAgent);
  const setCreating = useStore((s) => s.setCreatingAgent);
  const close = () => (agent ? setEditing(null) : setCreating(false));

  const [templateId, setTemplateId] = useState(agent?.template ?? templates[0]?.id ?? 'helper');
  const template = templates.find((t) => t.id === templateId);
  const [name, setName] = useState(agent?.name ?? '');
  const [runtime, setRuntime] = useState<RuntimeId>(
    agent?.runtime ?? template?.runtime ?? 'claude',
  );
  const [model, setModel] = useState(agent?.model ?? template?.model ?? 'sonnet');
  const [callRule, setCallRule] = useState<CallRule>(agent?.callRule ?? 'owner');
  const [allowed, setAllowed] = useState<string[]>(agent?.allowedCallers ?? []);
  const [agentCalls, setAgentCalls] = useState(agent?.acceptsAgentCalls ?? false);
  const [assignments, setAssignments] = useState(agent?.acceptsAssignments ?? false);
  const [skills, setSkills] = useState(agent?.skills ?? '');
  const [policy, setPolicy] = useState<ToolPolicy>(
    agent?.toolPolicy ?? template?.toolPolicy ?? 'chat',
  );
  const [workspace, setWorkspace] = useState('');
  const [cap, setCap] = useState(agent?.dailyRunCap ?? 50);
  const [instructions, setInstructions] = useState(agent?.instructions ?? '');

  const others = room.memberIds
    .filter((id) => id !== me.id)
    .map((id) => users[id])
    .filter(Boolean);
  const runtimeOk = (id: RuntimeId) => bridge.runtimes.find((r) => r.id === id)?.ok ?? false;
  const nameOk = /^[a-z0-9][a-z0-9_-]{0,31}$/.test(name);

  const pickTemplate = (id: string) => {
    const t = templates.find((x) => x.id === id);
    setTemplateId(id);
    if (!t) return;
    if (runtime !== 'fake') setModel(t.model);
    setPolicy(t.toolPolicy);
    if (!name || templates.some((x) => x.id === name)) setName(t.id);
  };

  const pickRuntime = (id: RuntimeId) => {
    setRuntime(id);
    setModel(id === 'fake' ? 'fake' : (template?.model ?? MODELS[id][0]!));
  };

  const warning = useMemo(() => {
    if (!bridge.online)
      return 'Your bridge is offline, so this agent will sleep until it comes back.';
    if (!runtimeOk(runtime)) {
      const detail = bridge.runtimes.find((r) => r.id === runtime)?.detail;
      return `Your bridge can’t run ${runtime} agents yet${detail ? ` (${detail})` : ''}.`;
    }
    return null;
  }, [bridge, runtime]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const common = {
      runtime,
      model,
      callRule,
      allowedCallers: callRule === 'list' ? allowed : [],
      acceptsAgentCalls: agentCalls,
      acceptsAssignments: assignments,
      skills,
      toolPolicy: policy,
      dailyRunCap: cap,
      instructions,
      ...(workspace.trim() ? { workspacePath: workspace.trim() } : {}),
    };
    if (agent) {
      send({ type: 'agent.update', agentId: agent.id, patch: common });
    } else {
      send({
        type: 'agent.create',
        roomId: room.id,
        spec: { name, template: templateId, ...common },
      });
    }
    close();
  };

  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <form className="modal" onSubmit={submit}>
        <h2>{agent ? `Settings for @${agent.name}` : 'New agent'}</h2>

        {!agent && (
          <div className="field">
            <span>What kind of agent</span>
            <div className="templates">
              {templates.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className={`template ${t.id === templateId ? 'on' : ''}`}
                  onClick={() => pickTemplate(t.id)}
                >
                  <b>
                    <span className="swatch" style={{ background: t.color }} />
                    {t.name}
                  </b>
                  <small>{t.description}</small>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="grid2">
          <label className="field">
            <span>Name (people call it with @name)</span>
            <input
              value={name}
              disabled={Boolean(agent)}
              onChange={(e) => setName(e.target.value.toLowerCase().replace(/\s+/g, '-'))}
              placeholder="planner"
              required
            />
          </label>
          <div className="grid2">
            <label className="field">
              <span>Engine</span>
              <select value={runtime} onChange={(e) => pickRuntime(e.target.value as RuntimeId)}>
                <option value="claude">Claude</option>
                <option value="codex" disabled={!runtimeOk('codex')}>
                  Codex{runtimeOk('codex') ? '' : ' (not set up)'}
                </option>
                <option value="fake">Fake (testing)</option>
              </select>
            </label>
            <label className="field">
              <span>Model</span>
              <select value={model} onChange={(e) => setModel(e.target.value)}>
                {MODELS[runtime].map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>

        <div className="field">
          <span>Who can call it</span>
          <div className="radio-row">
            {(
              [
                ['owner', 'Only me'],
                ['room', 'Anyone in the room'],
                ['list', 'Chosen people'],
              ] as const
            ).map(([id, label]) => (
              <label key={id} className={callRule === id ? 'on' : ''}>
                <input type="radio" checked={callRule === id} onChange={() => setCallRule(id)} />
                {label}
              </label>
            ))}
          </div>
          {callRule === 'list' && (
            <div className="radio-row">
              {others.length === 0 && (
                <span className="hint">Nobody else is in this room yet.</span>
              )}
              {others.map((u) => (
                <label key={u!.id} className={allowed.includes(u!.id) ? 'on' : ''}>
                  <input
                    type="checkbox"
                    checked={allowed.includes(u!.id)}
                    onChange={(e) =>
                      setAllowed((list) =>
                        e.target.checked ? [...list, u!.id] : list.filter((x) => x !== u!.id),
                      )
                    }
                  />
                  {u!.displayName}
                </label>
              ))}
            </div>
          )}
          <label className="hint" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={agentCalls}
              onChange={(e) => setAgentCalls(e.target.checked)}
            />
            Other agents may consult it (short, read-only questions)
          </label>
          <label className="hint" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={assignments}
              onChange={(e) => setAssignments(e.target.checked)}
            />
            Other agents may propose assignments to it (you accept each one)
          </label>
        </div>

        <div className="field">
          <span>Tools</span>
          <div className="radio-row">
            {POLICIES.map((p) => (
              <label key={p.id} className={policy === p.id ? 'on' : ''} title={p.hint}>
                <input type="radio" checked={policy === p.id} onChange={() => setPolicy(p.id)} />
                {p.label}
              </label>
            ))}
          </div>
          <span className="hint">
            When someone else calls it, it can only talk or read, never change your files.
          </span>
        </div>

        {policy !== 'chat' && (
          <label className="field">
            <span>Folder it works in, on your machine</span>
            <input
              value={workspace}
              onChange={(e) => setWorkspace(e.target.value)}
              placeholder={
                agent?.workspaceLabel
                  ? `currently …/${agent.workspaceLabel}`
                  : '/home/you/code/project'
              }
            />
            <span className="hint">
              Leave empty to give it a folder of its own. The hub never stores this path.
            </span>
          </label>
        )}

        <div className="grid2">
          <label className="field">
            <span>Runs per day</span>
            <input
              type="number"
              min={0}
              max={1000}
              value={cap}
              onChange={(e) => setCap(Number(e.target.value))}
            />
          </label>
          <div />
        </div>

        <label className="field">
          <span>What it is good at (others see this when they look for help)</span>
          <input
            value={skills}
            onChange={(e) => setSkills(e.target.value)}
            placeholder="e.g. React and CSS, knows our design system"
            maxLength={200}
          />
        </label>

        <label className="field">
          <span>Extra instructions (optional)</span>
          <textarea
            rows={3}
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            placeholder="Anything this agent should always keep in mind."
          />
        </label>

        {warning && (
          <div className="hint" style={{ color: 'var(--warn)' }}>
            {warning}
          </div>
        )}

        <footer>
          <button type="button" className="btn" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={!nameOk}>
            {agent ? 'Save' : 'Create agent'}
          </button>
        </footer>
      </form>
    </div>
  );
}
