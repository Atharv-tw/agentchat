import { docSlugs } from '@agentchat/core';
import { useEffect, useMemo, useState } from 'react';
import { send } from '../socket';
import { useStore } from '../store';

const MODES = [
  {
    id: 'overview',
    label: 'Rough overview',
    hint: 'The summary so far, decisions and open tasks.',
  },
  {
    id: 'full',
    label: 'Full memory',
    hint: 'Everything: the summary, all it remembers, the last 30 messages and its docs.',
  },
  {
    id: 'specific',
    label: 'Something specific',
    hint: 'The overview, plus only the docs or message you pick.',
  },
] as const;

/** Start a subchat: name it and choose how much of the chat it came from it should remember. */
export function NewSubchat() {
  const draft = useStore((s) => s.subchatDraft);
  const close = useStore((s) => s.draftSubchat);
  const threads = useStore((s) => s.threads);
  const docs = useStore((s) => s.docs);
  const messages = useStore((s) => s.messages);
  const users = useStore((s) => s.users);
  const agents = useStore((s) => s.agents);
  const [title, setTitle] = useState('');
  const [focus, setFocus] = useState('');
  const [mode, setMode] = useState<'overview' | 'full' | 'specific'>('overview');
  const [picked, setPicked] = useState<string[]>([]);

  useEffect(() => {
    if (!draft) return;
    setTitle(draft.title ?? '');
    setFocus(draft.focus ?? '');
    setMode(draft.mode ?? (draft.fromMessageId ? 'specific' : 'overview'));
    setPicked([]);
  }, [draft]);

  const slugs = useMemo(() => docSlugs(Object.values(docs)), [docs]);
  if (!draft) return null;
  const parent = threads[draft.parentId];
  if (!parent) return null;
  const from = draft.fromMessageId
    ? (messages[parent.id] ?? []).find((m) => m.id === draft.fromMessageId)
    : undefined;
  const fromWho = from
    ? from.authorKind === 'human'
      ? users[from.authorId ?? '']?.displayName
      : `@${agents[from.authorId ?? '']?.name ?? 'agent'}`
    : null;
  const choices = Object.values(docs)
    .filter((d) => d.kind !== 'brief')
    .sort(
      (a, b) =>
        (a.threadId === parent.id ? -1 : 0) - (b.threadId === parent.id ? -1 : 0) ||
        b.createdAt - a.createdAt,
    );
  const name = title.trim() || focus.trim().split(/\s+/).slice(0, 5).join(' ');

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name) return;
    send({
      type: 'branch.create',
      parentThreadId: parent.id,
      title: name.slice(0, 120),
      memory: {
        mode,
        focus: focus.trim(),
        docIds: mode === 'specific' ? picked : [],
        fromMessageId: draft.fromMessageId ?? null,
      },
    });
    close(null);
  };

  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && close(null)}>
      <form className="modal" onSubmit={submit}>
        <h2>Start a subchat</h2>
        <p className="hint" style={{ margin: 0 }}>
          A side chat from “{parent.title}”. It shows up under it on the left, and can send a
          summary back when it’s done.
        </p>
        <label className="field">
          <span>Name</span>
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="e.g. Hero section"
            autoFocus
          />
        </label>
        <label className="field">
          <span>What is it for? (optional)</span>
          <textarea
            rows={2}
            value={focus}
            onChange={(e) => setFocus(e.target.value)}
            placeholder="Agents in the subchat read this first."
          />
        </label>
        <div className="field">
          <span>What should it remember from “{parent.title}”?</span>
          <div className="memory-modes">
            {MODES.map((m) => (
              <label key={m.id} className={`mode ${mode === m.id ? 'on' : ''}`}>
                <input
                  type="radio"
                  name="memory"
                  checked={mode === m.id}
                  onChange={() => setMode(m.id)}
                />
                <b>{m.label}</b>
                <small>{m.hint}</small>
              </label>
            ))}
          </div>
        </div>
        {from && (
          <div className="quote">
            <span className="hint">Starting from {fromWho}’s message:</span>
            <div>{from.body.length > 300 ? `${from.body.slice(0, 300)}…` : from.body}</div>
          </div>
        )}
        {mode === 'specific' && (
          <div className="field">
            <span>Docs to bring along</span>
            {choices.length === 0 && <span className="hint">No docs yet.</span>}
            <div className="doc-picks">
              {choices.map((d) => (
                <label key={d.id} className={picked.includes(d.id) ? 'on' : ''}>
                  <input
                    type="checkbox"
                    checked={picked.includes(d.id)}
                    onChange={(e) =>
                      setPicked((p) =>
                        e.target.checked ? [...p, d.id] : p.filter((x) => x !== d.id),
                      )
                    }
                  />
                  #{slugs.get(d.id)}
                  <span className="hint">{d.title}</span>
                </label>
              ))}
            </div>
          </div>
        )}
        <footer>
          <button type="button" className="btn" onClick={() => close(null)}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={!name}>
            Start subchat
          </button>
        </footer>
      </form>
    </div>
  );
}
