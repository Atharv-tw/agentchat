import type { Card, Delegation, LedgerEntry } from '@agentchat/protocol';
import { useState } from 'react';
import { send } from '../socket';
import { useStore } from '../store';
import { Suggestion } from './ChatHeader';
import { useDocSlugs } from './DocViewer';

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
              setActive(d.threadId);
            }}
          >
            {d.kind === 'consult' ? 'Open the conversation' : 'Open the subchat'}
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
export function CardView({ card, threadId }: { card: Card; threadId: string }) {
  const ledger = useStore((s) => s.ledger);
  const docs = useStore((s) => s.docs);
  const threads = useStore((s) => s.threads);
  const delegations = useStore((s) => s.delegations);
  const me = useStore((s) => s.me);
  const openDoc = useStore((s) => s.openDoc);
  const setActive = useStore((s) => s.setActiveThread);
  const draftSubchat = useStore((s) => s.draftSubchat);
  const slugs = useDocSlugs();
  switch (card.kind) {
    case 'proposals': {
      const open = card.entryIds
        .map((id) => ledger[id])
        .filter((e): e is LedgerEntry => Boolean(e));
      const waiting = open.filter((e) => e.status === 'proposed');
      if (waiting.length === 0) return <div className="hint">All handled.</div>;
      return (
        <div className="cardbox">
          {waiting.map((e) => (
            <Suggestion key={e.id} entry={e} />
          ))}
        </div>
      );
    }
    case 'ledger':
      return null;
    case 'plan': {
      const doc = docs[card.docId];
      return (
        <div className="cardbox row">
          <button type="button" className="btn small" onClick={() => openDoc(card.docId)}>
            Open #{slugs.get(card.docId) ?? 'doc'}
          </button>
          {doc?.kind === 'plan' && doc.acceptedVersion === card.version && (
            <span className="hint">accepted</span>
          )}
          {doc?.kind === 'plan' &&
            doc.acceptedVersion !== card.version &&
            card.version === doc.currentVersion && (
              <button
                type="button"
                className="btn small primary"
                onClick={() => send({ type: 'plan.accept', docId: doc.id, version: card.version })}
              >
                Accept
              </button>
            )}
          {doc?.kind === 'plan' && doc.acceptedVersion === card.version && (
            <button
              type="button"
              className="btn small"
              onClick={() => send({ type: 'branches.start', docId: doc.id })}
            >
              Start subchats for the tasks
            </button>
          )}
        </div>
      );
    }
    case 'report':
      return (
        <div className="cardbox row">
          <button type="button" className="btn small" onClick={() => openDoc(card.docId)}>
            Read the summary
          </button>
          <button type="button" className="linkish" onClick={() => setActive(card.branchId)}>
            Open the subchat
          </button>
        </div>
      );
    case 'branches':
      return (
        <div className="cardbox row">
          {card.branchIds.map((id) => (
            <button key={id} type="button" className="btn small" onClick={() => setActive(id)}>
              Open “{threads[id]?.title ?? 'subchat'}”
            </button>
          ))}
        </div>
      );
    case 'subchat_options':
      return (
        <div className="cardbox">
          {card.options.map((o) => (
            <div key={o.title} className="option">
              <div>
                <b>{o.title}</b>
                <div className="hint">
                  {o.focus}
                  {' · '}
                  {o.mode === 'full'
                    ? 'full memory'
                    : o.mode === 'overview'
                      ? 'rough overview'
                      : 'specific'}
                </div>
              </div>
              <button
                type="button"
                className="btn small primary"
                onClick={() =>
                  draftSubchat({ parentId: threadId, title: o.title, focus: o.focus, mode: o.mode })
                }
              >
                Start
              </button>
            </div>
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
