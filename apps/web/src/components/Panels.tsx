import type { Doc, LedgerEntry, Thread } from '@agentchat/protocol';
import { useEffect, useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { send } from '../socket';
import { type Panel, useStore } from '../store';
import { DelegationRow, EntryRow } from './Cards';
import { Chat } from './Chat';

/** The left side: the chat, or the plan, ledger and branches that the chat produces. */
export function LeftPane() {
  const panel = useStore((s) => s.panel);
  const setPanel = useStore((s) => s.setPanel);
  const ledger = useStore((s) => s.ledger);
  const delegations = useStore((s) => s.delegations);
  const me = useStore((s) => s.me);
  const agents = useStore((s) => s.agents);
  const proposals = Object.values(ledger).filter((e) => e.status === 'proposed').length;
  const waiting = Object.values(delegations).filter(
    (d) => d.status === 'pending_acceptance' && agents[d.childAgentId]?.ownerId === me?.id,
  ).length;
  const modes: [Panel, string, number][] = [
    ['chat', 'Chat', 0],
    ['plan', 'Plan', 0],
    ['ledger', 'Ledger', proposals],
    ['branches', 'Branches', waiting],
  ];
  return (
    <>
      <nav className="modes">
        {modes.map(([id, label, count]) => (
          <button
            key={id}
            type="button"
            className={panel === id ? 'on' : ''}
            onClick={() => setPanel(id)}
          >
            {label}
            {count > 0 && <span className="count">{count}</span>}
          </button>
        ))}
      </nav>
      {panel === 'chat' && <Chat />}
      {panel === 'plan' && <PlanPanel />}
      {panel === 'ledger' && <LedgerPanel />}
      {panel === 'branches' && <BranchesPanel />}
    </>
  );
}

/** Threads whose plan, ledger or branches the panels show: the main thread and branches. */
function useWorkThreads(): Thread[] {
  const room = useStore((s) => s.room)!;
  const threads = useStore((s) => s.threads);
  return useMemo(
    () =>
      Object.values(threads)
        .filter((t) => t.roomId === room.id && (t.kind === 'main' || t.kind === 'branch'))
        .sort((a, b) =>
          a.kind === 'main' ? -1 : b.kind === 'main' ? 1 : a.createdAt - b.createdAt,
        ),
    [threads, room.id],
  );
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

type DiffLine = { kind: 'same' | 'add' | 'del'; text: string };

/** Line diff by longest common subsequence; plans are short, so this is plenty. */
function diffLines(a: string, b: string): DiffLine[] {
  const x = a.split('\n');
  const y = b.split('\n');
  const n = x.length;
  const m = y.length;
  const lcs = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] =
        x[i] === y[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) {
      out.push({ kind: 'same', text: x[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ kind: 'del', text: x[i++]! });
    else out.push({ kind: 'add', text: y[j++]! });
  }
  while (i < n) out.push({ kind: 'del', text: x[i++]! });
  while (j < m) out.push({ kind: 'add', text: y[j++]! });
  return out;
}

function PlanPanel() {
  const docs = useStore((s) => s.docs);
  const openDocId = useStore((s) => s.openDocId);
  const openDoc = useStore((s) => s.openDoc);
  const threads = useStore((s) => s.threads);
  const work = useWorkThreads();
  const list = Object.values(docs)
    .filter((d) => d.kind === 'plan' || d.kind === 'report' || d.kind === 'brief')
    .sort((a, b) => b.createdAt - a.createdAt);
  const mainPlan = list.find((d) => d.kind === 'plan' && threads[d.threadId]?.kind === 'main');
  const doc = (openDocId ? docs[openDocId] : undefined) ?? mainPlan ?? list[0];

  if (!doc) {
    return (
      <div className="empty">
        <h3>No plan yet</h3>
        Ask a planner in the chat, e.g. <span className="mention">@planner</span> make a plan for
        the landing page. It will appear here, with its versions and comments.
      </div>
    );
  }
  return (
    <div className="panel">
      <div className="row wrap">
        <select className="room-select" value={doc.id} onChange={(e) => openDoc(e.target.value)}>
          {list.map((d) => (
            <option key={d.id} value={d.id}>
              {d.kind === 'plan' ? 'Plan' : d.kind === 'report' ? 'Report' : 'Brief'}: {d.title}
              {work.length > 1 && threads[d.threadId]?.kind === 'branch'
                ? ` (${threads[d.threadId]?.title})`
                : ''}
            </option>
          ))}
        </select>
      </div>
      <DocView key={doc.id} doc={doc} />
    </div>
  );
}

function DocView({ doc }: { doc: Doc }) {
  const versions = useStore((s) => s.docVersions[doc.id]);
  const comments = useStore((s) => s.docComments[doc.id]) ?? [];
  const users = useStore((s) => s.users);
  const [shown, setShown] = useState(doc.currentVersion);
  const [diff, setDiff] = useState(false);
  const [anchor, setAnchor] = useState('');
  const [text, setText] = useState('');

  useEffect(() => {
    send({ type: 'doc.open', docId: doc.id });
  }, [doc.id, doc.currentVersion]);
  useEffect(() => setShown(doc.currentVersion), [doc.currentVersion]);

  const v = versions?.find((x) => x.version === shown);
  const prev = versions?.find((x) => x.version === shown - 1);
  const headings = (v?.body.match(/^##\s+(.+)$/gm) ?? []).map((h) => h.replace(/^##\s+/, ''));
  const open = comments.filter((c) => c.status === 'open');
  const closed = comments.filter((c) => c.status !== 'open');

  return (
    <>
      <div className="row wrap">
        <span className="hint">
          v{shown} of {doc.currentVersion}
          {doc.acceptedVersion ? ` · v${doc.acceptedVersion} accepted` : ''}
        </span>
        <button
          type="button"
          className="btn small"
          disabled={shown <= 1}
          onClick={() => setShown(shown - 1)}
        >
          ← Older
        </button>
        <button
          type="button"
          className="btn small"
          disabled={shown >= doc.currentVersion}
          onClick={() => setShown(shown + 1)}
        >
          Newer →
        </button>
        {prev && (
          <label className="hint" style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
            <input type="checkbox" checked={diff} onChange={(e) => setDiff(e.target.checked)} />
            Changes from v{prev.version}
          </label>
        )}
        <span className="spacer" />
        {doc.kind === 'plan' && doc.acceptedVersion !== shown && (
          <button
            type="button"
            className="btn small primary"
            onClick={() => send({ type: 'plan.accept', docId: doc.id, version: shown })}
          >
            Accept v{shown}
          </button>
        )}
        {doc.kind === 'plan' && doc.acceptedVersion !== null && (
          <button
            type="button"
            className="btn small"
            onClick={() => send({ type: 'branches.start', docId: doc.id })}
          >
            Start branches
          </button>
        )}
      </div>
      {v?.changeSummary && <div className="hint">What changed: {v.changeSummary}</div>}
      <div className="docbody">
        {!v && <div className="hint">Loading…</div>}
        {v && diff && prev ? (
          <pre className="diff">
            {diffLines(prev.body, v.body).map((l, i) => (
              <div key={i} className={l.kind}>
                {l.kind === 'add' ? '+ ' : l.kind === 'del' ? '- ' : '  '}
                {l.text}
              </div>
            ))}
          </pre>
        ) : (
          v && (
            <div className="text">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{v.body}</ReactMarkdown>
            </div>
          )
        )}
      </div>
      {doc.kind === 'plan' && (
        <div className="comments">
          <h4>Comments {open.length > 0 && <span className="hint">({open.length} open)</span>}</h4>
          {open.map((c) => (
            <div key={c.id} className="comment">
              <span className="hint">
                {users[c.authorId ?? '']?.displayName ?? 'someone'} on v{c.version}
                {c.anchor ? ` · ${c.anchor}` : ''}
              </span>
              <div>{c.body}</div>
              <button
                type="button"
                className="linkish"
                onClick={() =>
                  send({ type: 'comment.resolve', commentId: c.id, status: 'dismissed' })
                }
              >
                Dismiss
              </button>
            </div>
          ))}
          {closed.length > 0 && (
            <details>
              <summary className="hint">{closed.length} addressed or dismissed</summary>
              {closed.map((c) => (
                <div key={c.id} className="comment done">
                  <span className="hint">
                    {c.status === 'addressed' ? `addressed in v${c.addressedIn}` : 'dismissed'}
                  </span>
                  <div>{c.body}</div>
                </div>
              ))}
            </details>
          )}
          <form
            className="row wrap"
            onSubmit={(e) => {
              e.preventDefault();
              if (!text.trim()) return;
              send({
                type: 'doc.comment',
                docId: doc.id,
                version: shown,
                anchor,
                body: text.trim(),
              });
              setText('');
            }}
          >
            <select
              className="room-select"
              value={anchor}
              onChange={(e) => setAnchor(e.target.value)}
            >
              <option value="">Whole plan</option>
              {headings.map((h) => (
                <option key={h} value={h}>
                  {h}
                </option>
              ))}
            </select>
            <input
              className="grow"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="What should change?"
            />
            <button type="submit" className="btn small">
              Comment
            </button>
          </form>
          <div className="hint">Then ask the planner to revise: “@planner revise the plan”.</div>
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

const GROUPS: [LedgerEntry['type'], string][] = [
  ['decision', 'Decisions'],
  ['task', 'Tasks'],
  ['question', 'Open questions'],
  ['risk', 'Risks'],
  ['fact', 'Facts'],
  ['revision', 'Plan changes'],
];

function LedgerPanel() {
  const ledger = useStore((s) => s.ledger);
  const summaries = useStore((s) => s.summaries);
  const work = useWorkThreads();
  const [threadId, setThreadId] = useState(work[0]?.id ?? '');
  const [showDone, setShowDone] = useState(false);
  const thread = work.find((t) => t.id === threadId) ?? work[0];
  if (!thread) return null;
  const entries = Object.values(ledger).filter((e) => e.threadId === thread.id);
  const proposed = entries.filter((e) => e.status === 'proposed');
  const summary = summaries[thread.id];
  return (
    <div className="panel">
      <div className="row wrap">
        <select
          className="room-select"
          value={thread.id}
          onChange={(e) => setThreadId(e.target.value)}
        >
          {work.map((t) => (
            <option key={t.id} value={t.id}>
              {t.kind === 'main' ? `# ${t.title}` : `⑂ ${t.title}`}
            </option>
          ))}
        </select>
        <span className="spacer" />
        <button
          type="button"
          className="btn small"
          onClick={() => send({ type: 'scribe.run', threadId: thread.id })}
        >
          Scribe, catch up
        </button>
      </div>
      <section>
        <h4>Summary</h4>
        <p className="hint">
          {summary?.body || 'The scribe writes a summary after a few messages.'}
        </p>
      </section>
      {proposed.length > 0 && (
        <section>
          <h4>Waiting for you ({proposed.length})</h4>
          {proposed.map((e) => (
            <EntryRow key={e.id} entry={e} />
          ))}
        </section>
      )}
      {GROUPS.map(([type, title]) => {
        const items = entries.filter(
          (e) => e.type === type && (e.status === 'accepted' || (showDone && e.status === 'done')),
        );
        if (items.length === 0) return null;
        return (
          <section key={type}>
            <h4>{title}</h4>
            {items.map((e) => (
              <EntryRow key={e.id} entry={e} />
            ))}
          </section>
        );
      })}
      <label className="hint" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
        <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} />
        Show finished entries
      </label>
      <p className="hint">
        Write straight to the ledger from the chat with <code>/decide</code>,{' '}
        <code>/task @who</code>, <code>/fact</code>, <code>/question</code> or <code>/risk</code>.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Branches
// ---------------------------------------------------------------------------

function BranchesPanel() {
  const room = useStore((s) => s.room)!;
  const threads = useStore((s) => s.threads);
  const users = useStore((s) => s.users);
  const agents = useStore((s) => s.agents);
  const delegations = useStore((s) => s.delegations);
  const me = useStore((s) => s.me);
  const setActive = useStore((s) => s.setActiveThread);
  const setPanel = useStore((s) => s.setPanel);
  const [title, setTitle] = useState('');
  const main = Object.values(threads).find((t) => t.roomId === room.id && t.kind === 'main');
  const branches = Object.values(threads)
    .filter((t) => t.roomId === room.id && t.kind === 'branch')
    .sort((a, b) => b.createdAt - a.createdAt);
  const assignments = Object.values(delegations)
    .filter((d) => d.kind === 'assign')
    .sort((a, b) => b.createdAt - a.createdAt);
  const consults = Object.values(delegations)
    .filter((d) => d.kind === 'consult')
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 10);
  const open = (t: Thread) => {
    setPanel('chat');
    setActive(t.id);
  };
  return (
    <div className="panel">
      <form
        className="row wrap"
        onSubmit={(e) => {
          e.preventDefault();
          if (!title.trim() || !main) return;
          send({ type: 'branch.create', parentThreadId: main.id, title: title.trim(), brief: '' });
          setTitle('');
        }}
      >
        <input
          className="grow"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="New branch for your part of the work"
        />
        <button type="submit" className="btn small">
          Start branch
        </button>
      </form>
      {assignments.length > 0 && (
        <section>
          <h4>Assignments</h4>
          {assignments.map((d) => (
            <DelegationRow key={d.id} d={d} />
          ))}
        </section>
      )}
      <section>
        <h4>Branches</h4>
        {branches.length === 0 && (
          <p className="hint">
            None yet. Accept a plan and press Start branches, or start one above.
          </p>
        )}
        {branches.map((t) => {
          const agent = t.memberAgentIds.map((id) => agents[id]?.name).filter(Boolean);
          return (
            <div key={t.id} className="branch">
              <div className="row">
                <b>⑂ {t.title}</b>
                <span className="hint">
                  {users[t.ownerId ?? '']?.displayName}
                  {agent.length ? ` · @${agent.join(', @')}` : ''} · {t.status}
                </span>
              </div>
              <div className="row">
                <button type="button" className="btn small" onClick={() => open(t)}>
                  Open
                </button>
                {t.ownerId === me?.id && (
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => send({ type: 'report.draft', threadId: t.id })}
                  >
                    {t.status === 'reported' ? 'Report again' : 'Report back'}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </section>
      {consults.length > 0 && (
        <section>
          <h4>Recent consultations</h4>
          {consults.map((d) => (
            <DelegationRow key={d.id} d={d} />
          ))}
        </section>
      )}
    </div>
  );
}

/** A report draft for one of my branches: edit it, pick decisions to promote, approve it. */
export function ReportDraft() {
  const drafts = useStore((s) => s.reportDrafts);
  const threads = useStore((s) => s.threads);
  const ledger = useStore((s) => s.ledger);
  const me = useStore((s) => s.me);
  const drop = useStore((s) => s.dropDraft);
  const threadId = Object.keys(drafts).find((id) => threads[id]?.ownerId === me?.id);
  const [body, setBody] = useState('');
  const [promote, setPromote] = useState<string[]>([]);
  useEffect(() => {
    if (threadId) setBody(drafts[threadId] ?? '');
  }, [threadId, drafts]);
  if (!threadId) return null;
  const thread = threads[threadId]!;
  const decisions = Object.values(ledger).filter(
    (e) => e.threadId === threadId && e.status === 'accepted' && e.type === 'decision',
  );
  return (
    <div className="backdrop">
      <form
        className="modal wide"
        onSubmit={(e) => {
          e.preventDefault();
          send({ type: 'report.approve', threadId, body, promoteEntryIds: promote });
          drop(threadId);
        }}
      >
        <h2>Report for “{thread.title}”</h2>
        <p className="hint">
          Check it, change anything, then approve. It goes back to the main room as a card.
        </p>
        <textarea
          className="report-edit"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          rows={18}
        />
        {decisions.length > 0 && (
          <div className="field">
            <span>Decisions to share with the whole room</span>
            {decisions.map((d) => (
              <label key={d.id} className="hint" style={{ display: 'flex', gap: 6 }}>
                <input
                  type="checkbox"
                  checked={promote.includes(d.id)}
                  onChange={(e) =>
                    setPromote((p) =>
                      e.target.checked ? [...p, d.id] : p.filter((x) => x !== d.id),
                    )
                  }
                />
                {d.title}
              </label>
            ))}
          </div>
        )}
        <footer>
          <button type="button" className="btn" onClick={() => drop(threadId)}>
            Not now
          </button>
          <button type="submit" className="btn primary" disabled={!body.trim()}>
            Approve and send
          </button>
        </footer>
      </form>
    </div>
  );
}
