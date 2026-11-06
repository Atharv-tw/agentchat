import type { LedgerEntry, Thread } from '@agentchat/protocol';
import { useState } from 'react';
import { send } from '../socket';
import { type Drawer, personColor, useStore } from '../store';
import { useDocSlugs } from './DocViewer';
import { useContextMenu } from './Menu';

/** The bar over a chat: its name and where it came from, and its Tasks, Docs and Memory. */
export function ChatHeader({ thread, onMenu }: { thread: Thread; onMenu?: () => void }) {
  const threads = useStore((s) => s.threads);
  const ledger = useStore((s) => s.ledger);
  const docs = useStore((s) => s.docs);
  const agents = useStore((s) => s.agents);
  const drawer = useStore((s) => s.drawer);
  const setDrawer = useStore((s) => s.setDrawer);
  const setActive = useStore((s) => s.setActiveThread);
  const parent = thread.parentId ? threads[thread.parentId] : undefined;
  const entries = Object.values(ledger).filter((e) => e.threadId === thread.id);
  const ongoing = entries.filter((e) => e.type === 'task' && e.status === 'accepted').length;
  const suggestions = entries.filter((e) => e.status === 'proposed').length;
  const docCount = Object.values(docs).filter(
    (d) => d.threadId === thread.id && d.kind !== 'brief',
  ).length;
  const hasMemory = thread.kind === 'main' || thread.kind === 'branch';
  const toggle = (d: Drawer) => setDrawer(drawer === d ? null : d);
  const title =
    thread.kind === 'main'
      ? `# ${thread.title}`
      : thread.kind === 'dm'
        ? (agents[thread.memberAgentIds[0] ?? '']?.name ?? thread.title)
        : thread.title;

  return (
    <>
      <header className="chathead">
        {onMenu && (
          <button type="button" className="icon-btn menu-btn" aria-label="Chats" onClick={onMenu}>
            ☰
          </button>
        )}
        <div className="chattitle">
          <b>{title}</b>
          {parent && (
            <button type="button" className="linkish crumb" onClick={() => setActive(parent.id)}>
              from {parent.kind === 'main' ? `# ${parent.title}` : parent.title}
            </button>
          )}
          {thread.kind === 'dm' && <span className="hint">private</span>}
          {thread.kind === 'task' && <span className="hint">an agent consulting another</span>}
        </div>
        <Members thread={thread} />
        <div className="chattools">
          {hasMemory && (
            <button
              type="button"
              className={`pill ${drawer === 'tasks' ? 'on' : ''}`}
              onClick={() => toggle('tasks')}
            >
              Tasks{ongoing ? ` · ${ongoing}` : ''}
            </button>
          )}
          <button
            type="button"
            className={`pill ${drawer === 'docs' ? 'on' : ''}`}
            onClick={() => toggle('docs')}
          >
            Docs{docCount ? ` · ${docCount}` : ''}
          </button>
          {hasMemory && (
            <button
              type="button"
              className={`pill ${drawer === 'memory' ? 'on' : ''}`}
              onClick={() => toggle('memory')}
            >
              Memory{suggestions ? <span className="count">{suggestions}</span> : null}
            </button>
          )}
        </div>
      </header>
      {drawer === 'tasks' && hasMemory && <TasksDrawer thread={thread} />}
      {drawer === 'docs' && <DocsDrawer thread={thread} />}
      {drawer === 'memory' && hasMemory && <MemoryDrawer thread={thread} />}
    </>
  );
}

function TaskRow({ entry }: { entry: LedgerEntry }) {
  const users = useStore((s) => s.users);
  const who = entry.assigneeId ? users[entry.assigneeId] : undefined;
  const done = entry.status === 'done';
  return (
    <div className={`task ${done ? 'done' : ''}`}>
      <input
        type="checkbox"
        checked={done}
        aria-label={done ? 'Mark as not done' : 'Mark as done'}
        onChange={() =>
          send({ type: 'ledger.decide', entryId: entry.id, action: done ? 'reopen' : 'done' })
        }
      />
      <span className="ttitle">{entry.title}</span>
      {who && <span className="chip">@{who.handle}</span>}
    </div>
  );
}

function TasksDrawer({ thread }: { thread: Thread }) {
  const ledger = useStore((s) => s.ledger);
  const [title, setTitle] = useState('');
  const [showDone, setShowDone] = useState(false);
  const tasks = Object.values(ledger).filter((e) => e.threadId === thread.id && e.type === 'task');
  const ongoing = tasks.filter((t) => t.status === 'accepted');
  const suggested = tasks.filter((t) => t.status === 'proposed');
  const done = tasks.filter((t) => t.status === 'done');
  return (
    <div className="drawer">
      <section>
        <h4>Ongoing</h4>
        {ongoing.length === 0 && <p className="hint">Nothing yet.</p>}
        {ongoing.map((t) => (
          <TaskRow key={t.id} entry={t} />
        ))}
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            if (!title.trim()) return;
            send({
              type: 'ledger.add',
              threadId: thread.id,
              type_: 'task',
              title: title.trim(),
              assigneeId: null,
            });
            setTitle('');
          }}
        >
          <input
            className="grow"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Add a task"
          />
        </form>
      </section>
      {suggested.length > 0 && (
        <section>
          <h4>Suggested from the chat</h4>
          {suggested.map((t) => (
            <Suggestion key={t.id} entry={t} />
          ))}
        </section>
      )}
      {done.length > 0 && (
        <section>
          <button type="button" className="linkish" onClick={() => setShowDone((s) => !s)}>
            {showDone ? '▾' : '▸'} Done · {done.length}
          </button>
          {showDone && done.map((t) => <TaskRow key={t.id} entry={t} />)}
        </section>
      )}
    </div>
  );
}

/** Something the scribe picked up from the chat, waiting for a yes or no. */
export function Suggestion({ entry }: { entry: LedgerEntry }) {
  const LABEL: Record<LedgerEntry['type'], string> = {
    decision: 'Decision',
    task: 'Task',
    fact: 'Fact',
    question: 'Question',
    risk: 'Risk',
    revision: 'Change to the plan',
  };
  return (
    <div className="suggestion">
      <span className="chip">{LABEL[entry.type]}</span>
      <span className="ttitle">{entry.title}</span>
      <button
        type="button"
        className="icon-btn ok"
        title="Keep it"
        onClick={() => send({ type: 'ledger.decide', entryId: entry.id, action: 'accept' })}
      >
        ✓
      </button>
      <button
        type="button"
        className="icon-btn"
        title="Not right"
        onClick={() => send({ type: 'ledger.decide', entryId: entry.id, action: 'reject' })}
      >
        ✕
      </button>
    </div>
  );
}

function DocsDrawer({ thread }: { thread: Thread }) {
  const docs = useStore((s) => s.docs);
  const threads = useStore((s) => s.threads);
  const openDoc = useStore((s) => s.openDoc);
  const slugs = useDocSlugs();
  const all = Object.values(docs).sort((a, b) => b.createdAt - a.createdAt);
  const here = all.filter((d) => d.threadId === thread.id || d.id === thread.briefDocId);
  const elsewhere = all.filter((d) => !here.includes(d) && d.kind !== 'brief');
  const row = (d: (typeof all)[number]) => (
    <button key={d.id} type="button" className="docrow" onClick={() => openDoc(d.id)}>
      <span className="docname">#{slugs.get(d.id)}</span>
      <span className="hint">
        {d.id === thread.briefDocId ? 'what this subchat started with' : d.title}
        {d.kind === 'plan' && d.acceptedVersion ? ' · accepted' : ''}
        {threads[d.threadId] && d.threadId !== thread.id
          ? ` · in ${threads[d.threadId]!.title}`
          : ''}
      </span>
    </button>
  );
  return (
    <div className="drawer">
      <section>
        <h4>In this chat</h4>
        {here.length === 0 && (
          <p className="hint">
            No docs yet. Agents write them as they work, e.g. “@planner write a plan”.
          </p>
        )}
        {here.map(row)}
      </section>
      {elsewhere.length > 0 && (
        <section>
          <h4>Elsewhere in the room</h4>
          {elsewhere.map(row)}
        </section>
      )}
      <p className="hint">
        Mention a doc in a message with its name, like #{slugs.values().next().value ?? 'its-name'};
        agents you call then read it.
      </p>
    </div>
  );
}

function MemoryDrawer({ thread }: { thread: Thread }) {
  const ledger = useStore((s) => s.ledger);
  const summary = useStore((s) => s.summaries[thread.id]);
  const entries = Object.values(ledger).filter((e) => e.threadId === thread.id);
  const kept = entries.filter((e) => e.status === 'accepted' && e.type !== 'task');
  const suggested = entries.filter((e) => e.status === 'proposed' && e.type !== 'task');
  return (
    <div className="drawer">
      <p className="hint" style={{ marginTop: 0 }}>
        What agents remember from this chat. They read this, not the whole conversation.
      </p>
      <section>
        <h4>So far</h4>
        <p className="summary">{summary?.body || 'A summary appears after a few messages.'}</p>
      </section>
      {suggested.length > 0 && (
        <section>
          <h4>Picked up from the chat: keep these?</h4>
          {suggested.map((e) => (
            <Suggestion key={e.id} entry={e} />
          ))}
        </section>
      )}
      {kept.length > 0 && (
        <section>
          <h4>Remembered</h4>
          {kept.map((e) => (
            <div key={e.id} className="kept">
              <span className="chip">{e.type}</span>
              {e.title}
              <button
                type="button"
                className="icon-btn"
                title="Forget this"
                onClick={() => send({ type: 'ledger.decide', entryId: e.id, action: 'done' })}
              >
                ✕
              </button>
            </div>
          ))}
        </section>
      )}
      <div className="row">
        <button
          type="button"
          className="btn small"
          onClick={() => send({ type: 'scribe.run', threadId: thread.id })}
        >
          Catch up now
        </button>
        <span className="hint">
          Or tell it directly: <code>/decide</code>, <code>/fact</code>, <code>/question</code>,{' '}
          <code>/risk</code>
        </span>
      </div>
    </div>
  );
}

/**
 * Who is in this chat, as a row of faces: people (with an online dot) and agents (with where
 * they are). Click an agent for its card; the room owner can add people.
 */
function Members({ thread }: { thread: Thread }) {
  const room = useStore((s) => s.room)!;
  const users = useStore((s) => s.users);
  const agents = useStore((s) => s.agents);
  const templates = useStore((s) => s.templates);
  const humans = useStore((s) => s.humanPresence);
  const presence = useStore((s) => s.agentPresence);
  const me = useStore((s) => s.me);
  const select = useStore((s) => s.selectAgent);
  const menu = useContextMenu();

  // The main chat is everyone in the room; a subchat, DM or consultation is its own members.
  const people = thread.kind === 'main' ? room.memberIds : thread.memberUserIds;
  const bots = (thread.kind === 'main' ? room.agentIds : thread.memberAgentIds).filter(
    (id) => agents[id] && agents[id]!.retiredAt === null,
  );
  const outside = Object.values(users).filter((u) => !room.memberIds.includes(u.id));
  const canInvite = thread.kind === 'main' && room.ownerId === me?.id && outside.length > 0;

  return (
    <div className="members-row" aria-label="Who is in this chat">
      {people.map((id) => {
        const u = users[id];
        if (!u) return null;
        const online = humans[id]?.online;
        return (
          <span
            key={id}
            className="avatar sm"
            style={{ background: personColor(u.handle) }}
            title={`${u.displayName}${online ? ', here now' : ', away'}`}
          >
            {u.displayName.slice(0, 1).toUpperCase()}
            <span className={`dot ${online ? 'on' : ''}`} />
          </span>
        );
      })}
      {bots.map((id) => {
        const a = agents[id]!;
        const t = templates.find((x) => x.id === a.template);
        const state = presence[id]?.state ?? 'asleep';
        return (
          <button
            key={id}
            type="button"
            className="avatar sm bot"
            style={{ background: t?.color ?? '#888' }}
            title={`@${a.name} (${t?.name ?? a.template}): ${state}`}
            onClick={() => select(id)}
          >
            {a.name.slice(0, 1).toUpperCase()}
            <span className={`dot ${state === 'asleep' ? '' : state === 'idle' ? 'on' : 'busy'}`} />
          </button>
        );
      })}
      {canInvite && (
        <button
          type="button"
          className="avatar sm add"
          title="Add someone to this chat"
          onClick={(e) =>
            menu(
              e,
              outside.map((u) => ({
                label: `Add ${u.displayName}`,
                run: () => send({ type: 'room.addMember', roomId: room.id, userId: u.id }),
              })),
            )
          }
        >
          +
        </button>
      )}
    </div>
  );
}
