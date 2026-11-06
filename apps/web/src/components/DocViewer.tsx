import { docSlugs } from '@agentchat/core';
import type { Doc } from '@agentchat/protocol';
import { useEffect, useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { send } from '../socket';
import { useStore } from '../store';

type DiffLine = { kind: 'same' | 'add' | 'del'; text: string };

/** Line diff by longest common subsequence; docs here are short, so this is plenty. */
function diffLines(a: string, b: string): DiffLine[] {
  const x = a.split('\n');
  const y = b.split('\n');
  const lcs = Array.from({ length: x.length + 1 }, () => new Array<number>(y.length + 1).fill(0));
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) {
      lcs[i]![j] =
        x[i] === y[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) {
      out.push({ kind: 'same', text: x[i++]! });
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ kind: 'del', text: x[i++]! });
    else out.push({ kind: 'add', text: y[j++]! });
  }
  while (i < x.length) out.push({ kind: 'del', text: x[i++]! });
  while (j < y.length) out.push({ kind: 'add', text: y[j++]! });
  return out;
}

export function useDocSlugs() {
  const docs = useStore((s) => s.docs);
  return useMemo(() => docSlugs(Object.values(docs)), [docs]);
}

const KIND_LABEL: Record<Doc['kind'], string> = {
  plan: 'Plan',
  doc: 'Doc',
  brief: 'What this subchat started with',
  report: 'Summary sent back',
};

/** Any doc from any chat, opened over the app. */
export function DocViewer() {
  const docId = useStore((s) => s.openDocId);
  const doc = useStore((s) => (s.openDocId ? s.docs[s.openDocId] : undefined));
  const close = useStore((s) => s.openDoc);
  const slugs = useDocSlugs();
  if (!docId) return null;
  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && close(null)}>
      <div className="modal wide">
        <div className="row">
          <h2>{doc ? `#${slugs.get(doc.id)}` : 'Doc'}</h2>
          {doc && <span className="hint">{KIND_LABEL[doc.kind]}</span>}
          <button type="button" className="close" onClick={() => close(null)} aria-label="Close">
            ×
          </button>
        </div>
        {doc ? (
          <DocView key={doc.id} doc={doc} />
        ) : (
          <p className="hint">That doc isn’t in this room.</p>
        )}
      </div>
    </div>
  );
}

function DocView({ doc }: { doc: Doc }) {
  const versions = useStore((s) => s.docVersions[doc.id]);
  const comments = useStore((s) => s.docComments[doc.id]) ?? [];
  const users = useStore((s) => s.users);
  const [shown, setShown] = useState(doc.currentVersion);
  const [diff, setDiff] = useState(false);
  const [text, setText] = useState('');

  useEffect(() => {
    send({ type: 'doc.open', docId: doc.id });
  }, [doc.id, doc.currentVersion]);
  useEffect(() => setShown(doc.currentVersion), [doc.currentVersion]);

  const v = versions?.find((x) => x.version === shown);
  const prev = versions?.find((x) => x.version === shown - 1);
  const open = comments.filter((c) => c.status === 'open');

  return (
    <>
      <div className="row wrap">
        {doc.currentVersion > 1 && (
          <>
            <span className="hint">
              Version {shown} of {doc.currentVersion}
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
          </>
        )}
        {prev && (
          <label className="hint" style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
            <input type="checkbox" checked={diff} onChange={(e) => setDiff(e.target.checked)} />
            Show what changed
          </label>
        )}
        <span className="spacer" />
        {doc.kind === 'plan' && doc.acceptedVersion !== shown && (
          <button
            type="button"
            className="btn small primary"
            onClick={() => send({ type: 'plan.accept', docId: doc.id, version: shown })}
          >
            Accept this version
          </button>
        )}
        {doc.kind === 'plan' && doc.acceptedVersion !== null && (
          <button
            type="button"
            className="btn small"
            title="A subchat for each person's tasks, and the agents' tasks offered to their owners"
            onClick={() => send({ type: 'branches.start', docId: doc.id })}
          >
            Start subchats for the tasks
          </button>
        )}
        {doc.kind === 'plan' && doc.acceptedVersion !== null && (
          <span className="hint">v{doc.acceptedVersion} accepted</span>
        )}
      </div>
      {v?.changeSummary && shown > 1 && <div className="hint">What changed: {v.changeSummary}</div>}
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
      {doc.kind !== 'brief' && (
        <div className="comments">
          {open.map((c) => (
            <div key={c.id} className="comment">
              <span className="hint">
                {users[c.authorId ?? '']?.displayName ?? 'someone'}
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
          <form
            className="row wrap"
            onSubmit={(e) => {
              e.preventDefault();
              if (!text.trim()) return;
              send({
                type: 'doc.comment',
                docId: doc.id,
                version: shown,
                anchor: '',
                body: text.trim(),
              });
              setText('');
            }}
          >
            <input
              className="grow"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Suggest a change to this doc"
            />
            <button type="submit" className="btn small">
              Comment
            </button>
          </form>
        </div>
      )}
    </>
  );
}

/** A summary for one of my subchats, before it goes back: edit it, then send it. */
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
  const parent = thread.parentId ? threads[thread.parentId] : undefined;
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
        <h2>Send a summary back to “{parent?.title ?? 'the main chat'}”</h2>
        <p className="hint">
          Check it and change anything. It appears there as a card everyone can open.
        </p>
        <textarea
          className="report-edit"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          rows={18}
        />
        {decisions.length > 0 && (
          <div className="field">
            <span>Decisions the whole chat should remember</span>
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
            Send back
          </button>
        </footer>
      </form>
    </div>
  );
}
