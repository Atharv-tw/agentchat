import type { Card, Delegation, LedgerEntry } from '@agentchat/protocol';
import { useState } from 'react';
import { send } from '../socket';
import { useStore } from '../store';

const TYPE_LABEL: Record<LedgerEntry['type'], string> = {
  decision: 'Decision',
  task: 'Task',
  fact: 'Fact',
  question: 'Question',
  risk: 'Risk',
  revision: 'Plan change',
};

/** One ledger entry with its controls: accept/edit/reject while proposed, done/reopen after. */
export function EntryRow({ entry, compact = false }: { entry: LedgerEntry; compact?: boolean }) {
  const users = useStore((s) => s.users);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(entry.title);
  const who = entry.assigneeId ? users[entry.assigneeId] : undefined;
  return (
    <div className={`entry ${entry.status}`}>
      <span className={`etype ${entry.type}`}>{TYPE_LABEL[entry.type]}</span>
      <div className="etext">
        {editing ? (
          <input value={title} onChange={(e) => setTitle(e.target.value)} autoFocus />
        ) : (
          <b>{entry.title}</b>
        )}
        {who && <span className="hint"> · @{who.handle}</span>}
        {!compact && entry.body && <div className="hint">{entry.body}</div>}
      </div>
      <div className="eactions">
        {entry.status === 'proposed' && (
          <>
            <button
              type="button"
              className="btn small primary"
              onClick={() => {
                send({
                  type: 'ledger.decide',
                  entryId: entry.id,
                  action: 'accept',
                  ...(editing ? { title } : {}),
                });
                setEditing(false);
              }}
            >
              {editing ? 'Save' : 'Accept'}
            </button>
            {!editing && (
              <button type="button" className="btn small" onClick={() => setEditing(true)}>
                Edit
              </button>
            )}
            <button
              type="button"
              className="btn small"
              onClick={() => send({ type: 'ledger.decide', entryId: entry.id, action: 'reject' })}
            >
              Reject
            </button>
          </>
        )}
        {entry.status === 'accepted' && (entry.type === 'task' || entry.type === 'question') && (
          <button
            type="button"
            className="btn small"
            onClick={() => send({ type: 'ledger.decide', entryId: entry.id, action: 'done' })}
          >
            {entry.type === 'task' ? 'Done' : 'Answered'}
          </button>
        )}
        {(entry.status === 'done' || entry.status === 'rejected') && (
          <button
            type="button"
            className="btn small"
            onClick={() => send({ type: 'ledger.decide', entryId: entry.id, action: 'reopen' })}
          >
            Reopen
          </button>
        )}
        {entry.status !== 'proposed' && entry.status !== 'accepted' && (
          <span className="hint">{entry.status}</span>
        )}
      </div>
    </div>
  );
}

const STATUS_TEXT: Record<Delegation['status'], string> = {
  pending_acceptance: 'waiting for its owner',
  queued: 'waiting to start',
  running: 'working',
  done: 'done',
  failed: 'failed',
  expired: 'ran out of time',
  cancelled: 'cancelled',
  declined: 'declined',
};

export function DelegationRow({ d }: { d: Delegation }) {
  const agents = useStore((s) => s.agents);
  const users = useStore((s) => s.users);
  const me = useStore((s) => s.me);
  const setActive = useStore((s) => s.setActiveThread);
  const setPanel = useStore((s) => s.setPanel);
  const child = agents[d.childAgentId];
  const parent = d.parentAgentId ? agents[d.parentAgentId] : undefined;
  const mineToDecide = child?.ownerId === me?.id && d.status === 'pending_acceptance';
  const canCancel =
    (me?.id === d.originUserId || child?.ownerId === me?.id || parent?.ownerId === me?.id) &&
    ['pending_acceptance', 'queued', 'running'].includes(d.status);
  const [open, setOpen] = useState(false);
  return (
    <div className={`deleg ${d.status}`}>
      <div className="row">
        <span className="dkind">{d.kind === 'consult' ? 'Consult' : 'Assignment'}</span>
        <b>@{child?.name ?? '?'}</b>
        <span className="hint">
          {users[child?.ownerId ?? '']?.displayName ?? ''}’s · {STATUS_TEXT[d.status]}
          {d.tokens ? ` · ${d.tokens.toLocaleString()} tokens` : ''}
        </span>
      </div>
      <div className="dtitle">{d.title}</div>
      {d.findings && <div className="dfind">{d.findings.summary}</div>}
      {d.error && (
        <div className="hint" style={{ color: 'var(--danger)' }}>
          {d.error}
        </div>
      )}
      <div className="row">
        <button type="button" className="linkish" onClick={() => setOpen((o) => !o)}>
          {open ? 'Hide brief' : 'Brief'}
        </button>
        {d.findings && d.findings.findings.length > 0 && (
          <span className="hint">{d.findings.findings.length} findings</span>
        )}
        {d.threadId && (
          <button
            type="button"
            className="linkish"
            onClick={() => {
              setPanel('chat');
              setActive(d.threadId);
            }}
          >
            {d.kind === 'consult' ? 'Open consultation' : 'Open branch'}
          </button>
        )}
        <span className="spacer" />
        {mineToDecide && (
          <>
            <button
              type="button"
              className="btn small primary"
              onClick={() => send({ type: 'delegation.decide', delegationId: d.id, accept: true })}
            >
              Accept
            </button>
            <button
              type="button"
              className="btn small"
              onClick={() => send({ type: 'delegation.decide', delegationId: d.id, accept: false })}
            >
              Decline
            </button>
          </>
        )}
        {canCancel && !mineToDecide && (
          <button
            type="button"
            className="btn small"
            onClick={() => send({ type: 'delegation.cancel', delegationId: d.id })}
          >
            Cancel
          </button>
        )}
      </div>
      {open && <pre className="brief">{d.brief}</pre>}
      {open && d.findings && (
        <ul className="hint">
          {d.findings.findings.map((f) => (
            <li key={f}>{f}</li>
          ))}
          {d.findings.sources.map((s) => (
            <li key={s}>
              <a href={s} target="_blank" rel="noreferrer noopener">
                {s}
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The interactive part of a system message's card. */
export function CardView({ card }: { card: Card }) {
  const ledger = useStore((s) => s.ledger);
  const docs = useStore((s) => s.docs);
  const threads = useStore((s) => s.threads);
  const delegations = useStore((s) => s.delegations);
  const me = useStore((s) => s.me);
  const openDoc = useStore((s) => s.openDoc);
  const setActive = useStore((s) => s.setActiveThread);
  switch (card.kind) {
    case 'proposals':
      return (
        <div className="cardbox">
          {card.entryIds.map((id) =>
            ledger[id] ? <EntryRow key={id} entry={ledger[id]!} compact /> : null,
          )}
        </div>
      );
    case 'ledger':
      return null;
    case 'plan': {
      const doc = docs[card.docId];
      return (
        <div className="cardbox row">
          <span className="hint">
            Plan v{card.version}
            {doc?.acceptedVersion === card.version ? ' · accepted' : ''}
          </span>
          <button type="button" className="btn small" onClick={() => openDoc(card.docId)}>
            Open plan
          </button>
          {doc && doc.acceptedVersion !== card.version && card.version === doc.currentVersion && (
            <button
              type="button"
              className="btn small primary"
              onClick={() => send({ type: 'plan.accept', docId: doc.id, version: card.version })}
            >
              Accept v{card.version}
            </button>
          )}
        </div>
      );
    }
    case 'report':
      return (
        <div className="cardbox row">
          <button type="button" className="btn small" onClick={() => openDoc(card.docId)}>
            Read the report
          </button>
          <button type="button" className="linkish" onClick={() => setActive(card.branchId)}>
            Open branch
          </button>
        </div>
      );
    case 'branches':
      return (
        <div className="cardbox row">
          {card.branchIds.map((id) => (
            <button key={id} type="button" className="btn small" onClick={() => setActive(id)}>
              ⑂ {threads[id]?.title ?? 'branch'}
            </button>
          ))}
        </div>
      );
    case 'delegation': {
      const list = card.delegationIds
        .map((id) => delegations[id])
        .filter((d): d is Delegation => Boolean(d));
      const live = list.some((d) => ['queued', 'running'].includes(d.status));
      const root = list[0]?.parentRunId;
      return (
        <div className="cardbox">
          {list.map((d) => (
            <DelegationRow key={d.id} d={d} />
          ))}
          {live && root && list[0]?.originUserId === me?.id && (
            <button
              type="button"
              className="btn small danger"
              onClick={() => send({ type: 'run.stopTree', runId: root })}
            >
              Stop all
            </button>
          )}
        </div>
      );
    }
    default:
      return null;
  }
}
