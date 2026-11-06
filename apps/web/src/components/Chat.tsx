import type { Agent, Message, Thread } from '@agentchat/protocol';
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { send } from '../socket';
import { personColor, type Stream, useStore } from '../store';
import { CardView } from './Cards';

const EMPTY: Message[] = [];
const GROUP_MS = 5 * 60_000;

export function Chat() {
  const room = useStore((s) => s.room)!;
  const threads = useStore((s) => s.threads);
  const activeId = useStore((s) => s.activeThreadId);
  const setActive = useStore((s) => s.setActiveThread);
  const me = useStore((s) => s.me);

  const tabs = useMemo(() => {
    const list = Object.values(threads).filter((t) => t.roomId === room.id);
    const main = list.filter((t) => t.kind === 'main');
    // Consultation threads stay out of the tabs unless one is open.
    const rest = list
      .filter((t) => t.kind !== 'main' && (t.kind !== 'task' || t.id === activeId))
      .sort((a, b) => a.createdAt - b.createdAt);
    return [...main, ...rest];
  }, [threads, room.id, activeId]);

  const active = activeId ? threads[activeId] : tabs[0];

  useEffect(() => {
    if (active) send({ type: 'thread.view', threadId: active.id });
  }, [active?.id]);

  return (
    <>
      <nav className="tabs">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            className={`tab ${t.id === active?.id ? 'active' : ''}`}
            onClick={() => setActive(t.id)}
          >
            <ThreadLabel thread={t} />
          </button>
        ))}
      </nav>
      <Approvals />
      {active && me && <ThreadView key={active.id} thread={active} />}
    </>
  );
}

function ThreadLabel({ thread }: { thread: Thread }) {
  const agents = useStore((s) => s.agents);
  if (thread.kind === 'main') return <># {thread.title}</>;
  if (thread.kind === 'dm') {
    const agent = agents[thread.memberAgentIds[0] ?? ''];
    return <>DM · {agent?.name ?? thread.title}</>;
  }
  if (thread.kind === 'task') return <>⇄ {thread.title}</>;
  return (
    <>
      ⑂ {thread.title}
      {thread.status === 'reported' ? ' ✓' : ''}
    </>
  );
}

function Approvals() {
  const approvals = useStore((s) => s.approvals);
  const agents = useStore((s) => s.agents);
  const list = Object.values(approvals).sort((a, b) => a.createdAt - b.createdAt);
  if (list.length === 0) return null;
  return (
    <div className="approvals">
      {list.map((a) => (
        <div key={a.id} className="approval">
          <div className="what">
            <b>@{agents[a.agentId]?.name ?? 'agent'}</b> wants to use <b>{a.tool}</b>:{' '}
            <code>{a.summary}</code>
          </div>
          <button
            type="button"
            className="btn small primary"
            onClick={() => send({ type: 'approval.decide', approvalId: a.id, allow: true })}
          >
            Allow
          </button>
          <button
            type="button"
            className="btn small"
            onClick={() => send({ type: 'approval.decide', approvalId: a.id, allow: false })}
          >
            Deny
          </button>
        </div>
      ))}
    </div>
  );
}

function ThreadView({ thread }: { thread: Thread }) {
  const messages = useStore((s) => s.messages[thread.id] ?? EMPTY);
  const hasMore = useStore((s) => s.hasMore[thread.id]);
  const streams = useStore((s) => s.streams);
  const presence = useStore((s) => s.agentPresence);
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const firstSeq = useRef<number | null>(null);

  const live = Object.values(streams).filter((s) => s.threadId === thread.id);
  const thinking = Object.values(presence).filter(
    (p) =>
      p.threadId === thread.id &&
      p.runId !== null &&
      (p.state === 'talking' || p.state === 'working' || p.state === 'waiting') &&
      !live.some((s) => s.runId === p.runId),
  );

  const onScroll = () => {
    const el = box.current;
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  // Keep the view pinned to the bottom while new messages arrive, unless the reader scrolled up.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const first = messages[0]?.seq ?? null;
    const prepended = firstSeq.current !== null && first !== null && first < firstSeq.current;
    firstSeq.current = first;
    if (stick.current && !prepended) el.scrollTop = el.scrollHeight;
  });

  const loadEarlier = () => {
    const first = messages[0];
    if (first) send({ type: 'thread.history', threadId: thread.id, beforeSeq: first.seq });
  };

  return (
    <>
      <div className="messages" ref={box} onScroll={onScroll}>
        {hasMore && (
          <button type="button" className="btn small more" onClick={loadEarlier}>
            Load earlier messages
          </button>
        )}
        {messages.length === 0 && live.length === 0 && <EmptyThread thread={thread} />}
        {messages.map((m, i) => (
          <MessageRow key={m.id} message={m} prev={messages[i - 1]} />
        ))}
        {thinking.map((p) => (
          <Thinking key={p.agentId} agentId={p.agentId} activity={p.activity} state={p.state} />
        ))}
        {live.map((s) => (
          <StreamRow key={s.runId} stream={s} activity={presence[s.agentId]?.activity ?? null} />
        ))}
      </div>
      <Composer thread={thread} />
    </>
  );
}

function EmptyThread({ thread }: { thread: Thread }) {
  const agents = useStore((s) => s.agents);
  const setCreating = useStore((s) => s.setCreatingAgent);
  const hasAgents = Object.values(agents).some((a) => a.retiredAt === null);
  if (thread.kind === 'dm') {
    return (
      <div className="empty">
        <h3>Private chat</h3>
        Only you and {agents[thread.memberAgentIds[0] ?? '']?.name ?? 'this agent'} see this. Every
        message here goes to it.
      </div>
    );
  }
  return (
    <div className="empty">
      <h3>Talk, then call an agent</h3>
      Chat with the room, and mention an agent like <span className="mention">@planner</span> when
      you want it to step in.
      {!hasAgents && (
        <p>
          <button type="button" className="btn primary" onClick={() => setCreating(true)}>
            Create your first agent
          </button>
        </p>
      )}
    </div>
  );
}

function useAuthor(m: Message) {
  const users = useStore((s) => s.users);
  const agents = useStore((s) => s.agents);
  const templates = useStore((s) => s.templates);
  if (m.authorKind === 'human') {
    const u = users[m.authorId ?? ''];
    return {
      name: u?.displayName ?? 'Someone',
      color: personColor(u?.handle ?? '?'),
      tag: null as string | null,
      agent: null as Agent | null,
    };
  }
  const a = agents[m.authorId ?? ''];
  const t = templates.find((x) => x.id === a?.template);
  const owner = a ? users[a.ownerId] : undefined;
  return {
    name: a?.name ?? 'agent',
    color: t?.color ?? '#888',
    tag: `${t?.name ?? 'Agent'}${owner ? ` · ${owner.displayName}'s` : ''}`,
    agent: a ?? null,
  };
}

function time(ts: number) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function MessageRow({ message: m, prev }: { message: Message; prev: Message | undefined }) {
  if (m.authorKind === 'system') return <SystemRow message={m} />;
  return <AuthorRow message={m} prev={prev} />;
}

function AuthorRow({ message: m, prev }: { message: Message; prev: Message | undefined }) {
  const author = useAuthor(m);
  const selectAgent = useStore((s) => s.selectAgent);
  const cont =
    prev !== undefined &&
    prev.authorKind === m.authorKind &&
    prev.authorId === m.authorId &&
    m.createdAt - prev.createdAt < GROUP_MS;
  return (
    <div className={`msg ${cont ? 'cont' : ''}`}>
      <span className="avatar" style={{ background: author.color }}>
        {author.name.slice(0, 1).toUpperCase()}
      </span>
      <div className="body">
        {!cont && (
          <div className="head">
            {author.agent ? (
              <button
                type="button"
                className="linkish name"
                onClick={() => selectAgent(author.agent!.id)}
              >
                {author.name}
              </button>
            ) : (
              <span className="name">{author.name}</span>
            )}
            {author.tag && <span className="tag">{author.tag}</span>}
            <span className="time">{time(m.createdAt)}</span>
          </div>
        )}
        <div className="text">
          {m.authorKind === 'agent' ? <Markdown text={m.body} /> : <WithMentions text={m.body} />}
        </div>
      </div>
    </div>
  );
}

function SystemRow({ message: m }: { message: Message }) {
  const me = useStore((s) => s.me);
  const agents = useStore((s) => s.agents);
  const inspect = useStore((s) => s.inspectRun);
  const card = m.card;
  if (card?.kind === 'run_error') {
    const mine = agents[card.agentId]?.ownerId === me?.id;
    return (
      <div className="sys error">
        <details>
          <summary>{m.body}</summary>
          <pre>{card.error}</pre>
        </details>
        {mine && m.runId && (
          <button type="button" className="linkish" onClick={() => inspect(m.runId)}>
            Context
          </button>
        )}
      </div>
    );
  }
  if (card && card.kind !== 'ledger') {
    return (
      <div className="sys withcard">
        <div style={{ whiteSpace: 'pre-wrap' }}>{m.body}</div>
        <CardView card={card} />
      </div>
    );
  }
  return (
    <div className="sys" style={{ whiteSpace: 'pre-wrap' }}>
      {m.body}
    </div>
  );
}

function Markdown({ text }: { text: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        a: ({ href, children }) => (
          <a href={href} target="_blank" rel="noreferrer noopener">
            {children}
          </a>
        ),
      }}
    >
      {text}
    </ReactMarkdown>
  );
}

function WithMentions({ text }: { text: string }) {
  const parts = text.split(/(@[a-z0-9][a-z0-9_-]{0,31})/gi);
  return (
    <p style={{ whiteSpace: 'pre-wrap' }}>
      {parts.map((p, i) =>
        p.startsWith('@') ? (
          <span key={i} className="mention">
            {p}
          </span>
        ) : (
          <Fragment key={i}>{p}</Fragment>
        ),
      )}
    </p>
  );
}

function useAgentLook(agentId: string) {
  const agent = useStore((s) => s.agents[agentId]);
  const templates = useStore((s) => s.templates);
  const t = templates.find((x) => x.id === agent?.template);
  return { name: agent?.name ?? 'agent', color: t?.color ?? '#888' };
}

function StreamRow({ stream, activity }: { stream: Stream; activity: string | null }) {
  const look = useAgentLook(stream.agentId);
  return (
    <div className="msg streaming">
      <span className="avatar" style={{ background: look.color }}>
        {look.name.slice(0, 1).toUpperCase()}
      </span>
      <div className="body">
        <div className="head">
          <span className="name">{look.name}</span>
          {activity && <span className="activity">{activity}</span>}
        </div>
        <div className="text">
          <Markdown text={stream.text} />
        </div>
      </div>
    </div>
  );
}

function Thinking({
  agentId,
  activity,
  state,
}: {
  agentId: string;
  activity: string | null;
  state: string;
}) {
  const look = useAgentLook(agentId);
  return (
    <div className="msg">
      <span className="avatar" style={{ background: look.color }}>
        {look.name.slice(0, 1).toUpperCase()}
      </span>
      <div className="body">
        <div className="head">
          <span className="name">{look.name}</span>
          <span className="activity">
            {state === 'waiting'
              ? 'waiting for its owner to approve a tool'
              : (activity ?? 'thinking…')}
          </span>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------

type Suggestion = { label: string; insert: string; kind: string };

function Composer({ thread }: { thread: Thread }) {
  const room = useStore((s) => s.room)!;
  const agents = useStore((s) => s.agents);
  const users = useStore((s) => s.users);
  const [text, setText] = useState('');
  const [cursor, setCursor] = useState(0);
  const [pick, setPick] = useState(0);
  /** Escape hides the suggestions until the text changes. */
  const [dismissed, setDismissed] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);

  const query = useMemo(() => {
    const before = text.slice(0, cursor);
    const m = /(^|\s)@([a-z0-9_-]*)$/i.exec(before);
    return m ? m[2]!.toLowerCase() : null;
  }, [text, cursor]);

  const suggestions: Suggestion[] = useMemo(() => {
    if (query === null || dismissed || thread.kind === 'dm') return [];
    const roomAgents = room.agentIds
      .map((id) => agents[id])
      .filter((a): a is Agent => Boolean(a) && a!.retiredAt === null)
      .map((a) => ({ label: a.name, insert: a.name, kind: 'agent' }));
    const people = room.memberIds
      .map((id) => users[id])
      .filter(Boolean)
      .map((u) => ({ label: `${u!.displayName}`, insert: u!.handle, kind: 'person' }));
    return [...roomAgents, ...people]
      .filter((s) => s.insert.toLowerCase().startsWith(query))
      .slice(0, 8);
  }, [query, dismissed, room, agents, users, thread.kind]);

  useEffect(() => setPick(0), [query]);

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = '0px';
    el.style.height = `${Math.min(160, el.scrollHeight)}px`;
  }, [text]);

  const choose = (s: Suggestion) => {
    const before = text.slice(0, cursor).replace(/@([a-z0-9_-]*)$/i, `@${s.insert} `);
    const next = before + text.slice(cursor);
    setText(next);
    setCursor(before.length);
    requestAnimationFrame(() => {
      area.current?.focus();
      area.current?.setSelectionRange(before.length, before.length);
    });
  };

  const submit = () => {
    const body = text.trim();
    if (!body) return;
    send({ type: 'message.send', threadId: thread.id, body, clientId: crypto.randomUUID() });
    setText('');
    setCursor(0);
  };

  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (suggestions.length > 0) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        setPick((p) => (p + step + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === 'Tab' || e.key === 'Enter') {
        e.preventDefault();
        choose(suggestions[pick]!);
        return;
      }
      if (e.key === 'Escape') {
        setDismissed(true);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  const dmAgent = thread.kind === 'dm' ? agents[thread.memberAgentIds[0] ?? ''] : undefined;
  const placeholder = dmAgent
    ? `Message ${dmAgent.name} privately`
    : 'Message the room. Mention an agent with @ to call it.';

  return (
    <div className="composer">
      {suggestions.length > 0 && (
        <div className="suggest">
          {suggestions.map((s, i) => (
            <button
              key={`${s.kind}-${s.insert}`}
              type="button"
              className={i === pick ? 'on' : ''}
              onMouseDown={(e) => {
                e.preventDefault();
                choose(s);
              }}
            >
              @{s.insert}
              {s.kind === 'person' && <span className="hint">{s.label}</span>}
              <span className="kind">{s.kind}</span>
            </button>
          ))}
        </div>
      )}
      <textarea
        ref={area}
        rows={1}
        value={text}
        placeholder={placeholder}
        onChange={(e) => {
          setText(e.target.value);
          setDismissed(false);
          setCursor(e.target.selectionStart);
        }}
        onSelect={(e) => setCursor(e.currentTarget.selectionStart)}
        onKeyDown={onKey}
      />
    </div>
  );
}
