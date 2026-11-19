import type { Agent, Message, Thread } from '@agentchat/protocol';
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { send } from '../socket';
import { personColor, type Stream, useStore } from '../store';
import { CardView } from './Cards';
import { ChatHeader } from './ChatHeader';
import { useDocSlugs } from './DocViewer';
import { useContextMenu } from './Menu';

const EMPTY: Message[] = [];
const GROUP_MS = 5 * 60_000;

export function Chat() {
  const room = useStore((s) => s.room)!;
  const threads = useStore((s) => s.threads);
  const activeId = useStore((s) => s.activeThreadId);
  const me = useStore((s) => s.me);
  const main = useMemo(
    () => Object.values(threads).find((t) => t.roomId === room.id && t.kind === 'main'),
    [threads, room.id],
  );
  const active = (activeId ? threads[activeId] : undefined) ?? main;

  useEffect(() => {
    if (active) send({ type: 'thread.view', threadId: active.id });
  }, [active?.id]);

  if (!active || !me) return null;
  return (
    <>
      <ChatHeader thread={active} />
      <Approvals />
      <ThreadView key={active.id} thread={active} />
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

  const quiet = !hasMore && messages.every((m) => m.authorKind === 'system');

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
        {messages.map((m, i) => (
          <MessageRow key={m.id} message={m} prev={messages[i - 1]} />
        ))}
        {/* Until someone says something, keep offering a way to start (system lines don't count). */}
        {quiet && live.length === 0 && thinking.length === 0 && <EmptyThread thread={thread} />}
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
  if (thread.kind === 'branch') {
    return (
      <div className="empty">
        <h3>{thread.title}</h3>A subchat. What it remembers from where it started is in its first
        doc. Mention an agent to bring it in, and use “Send a summary back” from its ⋯ menu when
        you’re done.
      </div>
    );
  }
  if (thread.kind === 'dm') {
    return (
      <div className="empty">
        <h3>Private chat</h3>
        Only you and {agents[thread.memberAgentIds[0] ?? '']?.name ?? 'this agent'} see this. Every
        message here goes to it.
      </div>
    );
  }
  return <EmptyChat />;
}

const STARTERS = [
  { template: 'planner', text: '@planner make a plan for ' },
  { template: 'helper', text: '@helper what do you think about ' },
  { template: 'researcher', text: '@researcher find out ' },
  { template: 'coder', text: '@coder ' },
];

/**
 * A chat with nothing in it yet. With no agents, it offers a few to add in one click; with
 * agents, it offers ways to start talking to them.
 */
function EmptyChat() {
  const room = useStore((s) => s.room)!;
  const agents = useStore((s) => s.agents);
  const templates = useStore((s) => s.templates);
  const bridge = useStore((s) => s.bridge);
  const seedComposer = useStore((s) => s.seedComposer);
  const setCreating = useStore((s) => s.setCreatingAgent);
  const here = room.agentIds.map((id) => agents[id]).filter((a) => a && a.retiredAt === null);
  const offered = templates.filter((t) => STARTERS.some((s) => s.template === t.id));
  const [picked, setPicked] = useState<string[]>(['planner', 'helper']);

  if (here.length === 0) {
    const ok = (id: string) => bridge.runtimes.find((r) => r.id === id)?.ok ?? false;
    const add = () => {
      for (const id of picked) {
        const t = templates.find((x) => x.id === id);
        if (!t) continue;
        // Without the template's engine on this machine, it starts on the practice engine.
        const runtime = ok(t.runtime) ? t.runtime : 'fake';
        send({
          type: 'agent.create',
          roomId: room.id,
          spec: {
            name: t.id,
            template: t.id,
            runtime,
            model: runtime === 'fake' ? 'fake' : t.model,
            callRule: 'room',
            allowedCallers: [],
            acceptsAgentCalls: false,
            acceptsAssignments: false,
            skills: '',
            dailyRunCap: 50,
            instructions: '',
          },
        });
      }
    };
    return (
      <div className="empty start">
        <h3>Add a few agents to # {room.name}</h3>
        <p>
          Agents sit at the table in the middle until someone calls them with @name. You can add
          more, or change these, any time from the + in the typing bar.
        </p>
        <div className="starter-picks">
          {offered.map((t) => {
            const on = picked.includes(t.id);
            return (
              <label key={t.id} className={`starter ${on ? 'on' : ''}`}>
                <input
                  type="checkbox"
                  checked={on}
                  onChange={() =>
                    setPicked((p) => (on ? p.filter((x) => x !== t.id) : [...p, t.id]))
                  }
                />
                <span className="swatch" style={{ background: t.color }} />
                <span>
                  <b>@{t.id}</b>
                  <small>{t.description}</small>
                </span>
              </label>
            );
          })}
        </div>
        <div className="row">
          <button
            type="button"
            className="btn primary"
            disabled={picked.length === 0}
            onClick={add}
          >
            Add {picked.length === 1 ? 'this agent' : `these ${picked.length || ''} agents`}
          </button>
          <button type="button" className="btn" onClick={() => setCreating(true)}>
            Make my own
          </button>
        </div>
      </div>
    );
  }

  const starters = STARTERS.filter((s) => here.some((a) => a!.name === s.template));
  return (
    <div className="empty start">
      <h3>Talk, then call an agent</h3>
      <p>
        Chat here, and mention an agent like <span className="mention">@{here[0]!.name}</span> when
        you want it to step in. Right-click a message to start a subchat from it.
      </p>
      {starters.length > 0 && (
        <div className="starters">
          {starters.map((s) => (
            <button
              key={s.template}
              type="button"
              className="pill"
              onClick={() => seedComposer(s.text)}
            >
              {s.text.trim()}…
            </button>
          ))}
        </div>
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
  const thread = useStore((s) => s.threads[m.threadId]);
  const draftSubchat = useStore((s) => s.draftSubchat);
  const menu = useContextMenu();
  const items = [
    ...(thread && (thread.kind === 'main' || thread.kind === 'branch')
      ? [
          {
            label: 'Start a subchat from here',
            run: () => draftSubchat({ parentId: m.threadId, fromMessageId: m.id }),
          },
        ]
      : []),
    { label: 'Copy text', run: () => void navigator.clipboard?.writeText(m.body) },
  ];
  const cont =
    prev !== undefined &&
    prev.authorKind === m.authorKind &&
    prev.authorId === m.authorId &&
    m.createdAt - prev.createdAt < GROUP_MS;
  return (
    <div
      className={`msg from-${m.authorKind} ${cont ? 'cont' : ''}`}
      style={{ '--who': author.color } as React.CSSProperties}
      onContextMenu={(e) => menu(e, items)}
    >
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
  if (card?.kind === 'proposals')
    return <ScribeLine entryIds={card.entryIds} threadId={m.threadId} />;
  if (card && card.kind !== 'ledger') {
    return (
      <div className="sys withcard">
        <div style={{ whiteSpace: 'pre-wrap' }}>{m.body}</div>
        <CardView card={card} threadId={m.threadId} />
      </div>
    );
  }
  return (
    <div className="sys" style={{ whiteSpace: 'pre-wrap' }}>
      {m.body}
    </div>
  );
}

const KIND_WORDS: Record<string, [string, string]> = {
  decision: ['decision', 'decisions'],
  fact: ['fact', 'facts'],
  task: ['task', 'tasks'],
  question: ['open question', 'open questions'],
  risk: ['risk', 'risks'],
  promise: ['promise', 'promises'],
  conflict: ['conflict', 'conflicts'],
};

/**
 * What the scribe wrote down, as one quiet line ("Noted 2 decisions, 4 tasks…"). Nothing needs
 * checking: the notes are already in memory. Open it to see them or take one back.
 */
function ScribeLine({ entryIds, threadId }: { entryIds: string[]; threadId: string }) {
  const ledger = useStore((s) => s.ledger);
  const setDrawer = useStore((s) => s.setDrawer);
  const [open, setOpen] = useState(false);
  const kept = entryIds.map((id) => ledger[id]).filter((e) => e && e.status !== 'rejected');
  if (kept.length === 0) return null;
  const counts = new Map<string, number>();
  for (const e of kept) counts.set(e!.type, (counts.get(e!.type) ?? 0) + 1);
  const parts = [...counts].map(([type, n]) => {
    const [one, many] = KIND_WORDS[type] ?? [type, `${type}s`];
    return `${n} ${n === 1 ? one : many}`;
  });
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
  return (
    <div className="sys scribe-line">
      <span>Scribe noted {list}.</span>{' '}
      <button type="button" className="linkish" onClick={() => setOpen(!open)}>
        {open ? 'Hide' : 'Show'}
      </button>
      <button type="button" className="linkish" onClick={() => setDrawer('memory')}>
        Memory
      </button>
      {open && <CardView card={{ kind: 'proposals', entryIds }} threadId={threadId} />}
    </div>
  );
}

const DOC_NAME = /(^|[\s(])#([a-z0-9][a-z0-9-]{0,40})\b/g;

/** Doc names people can mention, mapped back to their doc. */
function useDocIdsBySlug(): Map<string, string> {
  const slugs = useDocSlugs();
  return useMemo(() => new Map([...slugs].map(([id, slug]) => [slug, id])), [slugs]);
}

function Markdown({ text }: { text: string }) {
  const bySlug = useDocIdsBySlug();
  const openDoc = useStore((s) => s.openDoc);
  // Known #doc-names become links that open the doc.
  const linked = text.replace(DOC_NAME, (whole, pre: string, slug: string) =>
    bySlug.has(slug) ? `${pre}[#${slug}](agentchat-doc:${bySlug.get(slug)})` : whole,
  );
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      urlTransform={(url) => url}
      components={{
        a: ({ href, children }) =>
          href?.startsWith('agentchat-doc:') ? (
            <button
              type="button"
              className="docmention"
              onClick={() => openDoc(href.slice('agentchat-doc:'.length))}
            >
              {children}
            </button>
          ) : (
            <a href={href} target="_blank" rel="noreferrer noopener">
              {children}
            </a>
          ),
      }}
    >
      {linked}
    </ReactMarkdown>
  );
}

function WithMentions({ text }: { text: string }) {
  const bySlug = useDocIdsBySlug();
  const openDoc = useStore((s) => s.openDoc);
  const parts = text.split(/(@[a-z0-9][a-z0-9_-]{0,31}|#[a-z0-9][a-z0-9-]{0,40})/gi);
  return (
    <p style={{ whiteSpace: 'pre-wrap' }}>
      {parts.map((p, i) => {
        if (p.startsWith('@')) {
          return (
            <span key={i} className="mention">
              {p}
            </span>
          );
        }
        const doc = p.startsWith('#') ? bySlug.get(p.slice(1).toLowerCase()) : undefined;
        if (doc) {
          return (
            <button key={i} type="button" className="docmention" onClick={() => openDoc(doc)}>
              {p}
            </button>
          );
        }
        return <Fragment key={i}>{p}</Fragment>;
      })}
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
    <div
      className="msg from-agent streaming"
      style={{ '--who': look.color } as React.CSSProperties}
    >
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
    <div className="msg from-agent" style={{ '--who': look.color } as React.CSSProperties}>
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

type Suggestion = { label: string; insert: string; kind: string; sigil: '@' | '#' };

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
  const me = useStore((s) => s.me);
  const setCreating = useStore((s) => s.setCreatingAgent);
  const draftSubchat = useStore((s) => s.draftSubchat);
  const setDrawer = useStore((s) => s.setDrawer);
  const seed = useStore((s) => s.composerSeed);
  const seedComposer = useStore((s) => s.seedComposer);
  const menu = useContextMenu();

  // A suggestion from the empty chat lands here, ready to edit and send.
  useEffect(() => {
    if (seed === null) return;
    setText(seed);
    setCursor(seed.length);
    seedComposer(null);
    requestAnimationFrame(() => {
      area.current?.focus();
      area.current?.setSelectionRange(seed.length, seed.length);
    });
  }, [seed, seedComposer]);

  /** Puts @ or # at the cursor so the suggestions open. */
  const insert = (sigil: '@' | '#') => {
    const at = area.current?.selectionStart ?? text.length;
    const pad = at > 0 && !/\s/.test(text[at - 1] ?? '') ? ' ' : '';
    const next = `${text.slice(0, at)}${pad}${sigil}${text.slice(at)}`;
    const pos = at + pad.length + 1;
    setText(next);
    setCursor(pos);
    setDismissed(false);
    requestAnimationFrame(() => {
      area.current?.focus();
      area.current?.setSelectionRange(pos, pos);
    });
  };

  /** The + in the typing bar: everything you can do in this chat besides typing. */
  const plusItems = () => {
    const room = useStore.getState().room;
    const mine = (room?.agentIds ?? [])
      .map((id) => agents[id])
      .filter((a): a is Agent => Boolean(a) && a!.ownerId === me?.id && a!.retiredAt === null);
    const items = [
      { label: 'Add an agent to this chat', run: () => setCreating(true) },
      ...(thread.kind !== 'dm' ? [{ label: 'Call an agent  @', run: () => insert('@') }] : []),
      { label: 'Mention a doc  #', run: () => insert('#') },
    ];
    if (thread.kind === 'main' || thread.kind === 'branch') {
      items.push({ label: 'Start a subchat', run: () => draftSubchat({ parentId: thread.id }) });
      items.push({ label: 'Add a task', run: () => setDrawer('tasks') });
    }
    if (thread.kind === 'branch' && thread.ownerId === me?.id) {
      items.push({
        label: 'Send a summary back',
        run: () => send({ type: 'report.draft', threadId: thread.id }),
      });
    }
    if (room && thread.kind === 'main') {
      const elsewhere = Object.values(useStore.getState().myAgents).filter(
        (a) => a.retiredAt === null && !room.agentIds.includes(a.id),
      );
      for (const a of elsewhere.slice(0, 5)) {
        items.push({
          label: `Bring @${a.name} into this chat`,
          run: () => send({ type: 'room.addAgent', roomId: room.id, agentId: a.id }),
        });
      }
    }
    for (const a of mine.slice(0, 5)) {
      if (thread.kind === 'dm' && thread.memberAgentIds.includes(a.id)) continue;
      items.push({
        label: `Talk privately with @${a.name}`,
        run: () => room && send({ type: 'dm.open', roomId: room.id, agentId: a.id }),
      });
    }
    return items;
  };

  const slugs = useDocSlugs();
  const docs = useStore((s) => s.docs);
  /** What is being typed after an @ (people and agents) or a # (docs), if anything. */
  const query = useMemo(() => {
    const before = text.slice(0, cursor);
    const m = /(^|\s)([@#])([a-z0-9_-]*)$/i.exec(before);
    return m ? { sigil: m[2] as '@' | '#', q: m[3]!.toLowerCase() } : null;
  }, [text, cursor]);

  const suggestions: Suggestion[] = useMemo(() => {
    if (query === null || dismissed) return [];
    if (query.sigil === '#') {
      return Object.values(docs)
        .filter((d) => d.kind !== 'brief')
        .map((d) => ({
          label: d.title,
          insert: slugs.get(d.id) ?? '',
          kind: 'doc',
          sigil: '#' as const,
        }))
        .filter((d) => d.insert.startsWith(query.q) || d.label.toLowerCase().includes(query.q))
        .slice(0, 8);
    }
    if (thread.kind === 'dm') return [];
    const roomAgents = room.agentIds
      .map((id) => agents[id])
      .filter((a): a is Agent => Boolean(a) && a!.retiredAt === null)
      .map((a) => ({ label: a.name, insert: a.name, kind: 'agent', sigil: '@' as const }));
    const people = room.memberIds
      .map((id) => users[id])
      .filter(Boolean)
      .map((u) => ({
        label: `${u!.displayName}`,
        insert: u!.handle,
        kind: 'person',
        sigil: '@' as const,
      }));
    return [...roomAgents, ...people]
      .filter((s) => s.insert.toLowerCase().startsWith(query.q))
      .slice(0, 8);
  }, [query, dismissed, room, agents, users, thread.kind, docs, slugs]);

  useEffect(() => setPick(0), [query]);

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = '0px';
    el.style.height = `${Math.min(160, el.scrollHeight)}px`;
  }, [text]);

  const choose = (s: Suggestion) => {
    const before = text.slice(0, cursor).replace(/[@#]([a-z0-9_-]*)$/i, `${s.sigil}${s.insert} `);
    const next = before + text.slice(cursor);
    setText(next);
    setCursor(before.length);
    requestAnimationFrame(() => {
      area.current?.focus();
      area.current?.setSelectionRange(before.length, before.length);
    });
  };

  const withComputer = useStore((s) => s.withComputer);
  const submit = () => {
    const body = text.trim();
    if (!body) return;
    // The draft stays in the box while the connect dialog is up; it clears once it's sent.
    withComputer('message', () => {
      send({ type: 'message.send', threadId: thread.id, body, clientId: crypto.randomUUID() });
      setText('');
      setCursor(0);
    });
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
    : thread.kind === 'branch'
      ? 'Message this subchat. @ calls an agent, # mentions a doc.'
      : 'Message the room. @ calls an agent, # mentions a doc.';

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
              {s.sigil}
              {s.insert}
              {s.kind !== 'agent' && <span className="hint">{s.label}</span>}
              <span className="kind">{s.kind}</span>
            </button>
          ))}
        </div>
      )}
      <div className="typebar">
        <button
          type="button"
          className="plus"
          aria-label="More: add an agent, start a subchat, mention a doc"
          title="Add an agent, start a subchat, mention a doc…"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            const items = plusItems();
            menu(
              {
                preventDefault() {},
                stopPropagation: () => e.stopPropagation(),
                clientX: r.left,
                clientY: r.top - 40 * items.length - 12,
              },
              items,
            );
          }}
        >
          +
        </button>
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
        <button
          type="button"
          className="sendbtn"
          aria-label="Send"
          disabled={!text.trim()}
          onClick={submit}
        >
          ↵
        </button>
      </div>
    </div>
  );
}
