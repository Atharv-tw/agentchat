import type { Agent, Room, Thread } from '@agentchat/protocol';
import { useEffect, useMemo, useRef, useState } from 'react';
import { joinRoom, openThread, send } from '../socket';
import { type MenuItem, personColor, type Theme, useStore } from '../store';
import { Icon, type IconName } from './icons';
import { useContextMenu } from './Menu';

const OPEN_DELAY = 120;
const CLOSE_DELAY = 300;
const NEXT_THEME: Record<Theme, Theme> = { system: 'light', light: 'dark', dark: 'system' };
const THEME_ICON: Record<Theme, IconName> = { system: 'auto', light: 'sun', dark: 'moon' };
const THEME_TEXT: Record<Theme, string> = {
  system: 'Theme: same as system',
  light: 'Theme: light',
  dark: 'Theme: dark',
};

/**
 * The thin bar on the left. Hovering it opens the full list: every chat, the subchats nested
 * under it, your private chats with agents, and your agents. It closes when the pointer leaves.
 */
export function Rail({ onSignOut, hosted }: { onSignOut: () => void; hosted: boolean }) {
  const [open, setOpen] = useState(false);
  const [naming, setNaming] = useState(false);
  const [query, setQuery] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const navRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const rooms = useStore((s) => s.rooms);
  const myAgents = useStore((s) => s.myAgents);
  const theme = useStore((s) => s.theme);
  const setTheme = useStore((s) => s.setTheme);

  const later = (fn: () => void, ms: number) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(fn, ms);
  };
  const close = () => {
    setOpen(false);
    setQuery('');
  };

  // A tap outside closes it on touch screens, where there is no "pointer left".
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse' && !navRef.current?.contains(e.target as Node)) close();
    };
    window.addEventListener('pointerdown', outside);
    return () => window.removeEventListener('pointerdown', outside);
  }, [open]);

  const shown = rooms.filter((r) => r.name.toLowerCase().includes(query.trim().toLowerCase()));
  const agents = Object.values(myAgents).filter((a) => a.retiredAt === null);

  return (
    <nav
      ref={navRef}
      className={`rail ${open ? 'open' : ''}`}
      aria-label="Chats"
      onPointerEnter={(e) => e.pointerType === 'mouse' && later(() => setOpen(true), OPEN_DELAY)}
      onPointerLeave={(e) => e.pointerType === 'mouse' && !naming && later(close, CLOSE_DELAY)}
      onFocus={() => setOpen(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null) && !naming) later(close, 0);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          close();
          (document.activeElement as HTMLElement | null)?.blur();
        }
      }}
    >
      <button
        type="button"
        className="rail-row brand"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        title="Agentchat"
      >
        <img src="/favicon.svg" alt="" />
        <span className="label">Agentchat</span>
      </button>

      {naming ? (
        <NewChat
          onDone={() => {
            setNaming(false);
            close();
          }}
        />
      ) : (
        <RailButton
          icon="plus"
          label="New chat"
          onClick={() => {
            setOpen(true);
            setNaming(true);
          }}
        />
      )}
      <div className="rail-row search">
        <button
          type="button"
          className="rail-icon"
          aria-label="Search chats"
          onClick={() => {
            setOpen(true);
            requestAnimationFrame(() => searchRef.current?.focus());
          }}
        >
          <Icon name="search" />
        </button>
        <input
          ref={searchRef}
          className="label"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search chats"
          tabIndex={open ? 0 : -1}
        />
      </div>

      <div className="rail-scroll">
        <button
          type="button"
          className="rail-row heading on"
          title="Chats"
          onClick={() => setOpen(true)}
        >
          <span className="rail-icon">
            <Icon name="chat" />
          </span>
          <span className="label">Chats</span>
        </button>
        <div className="rail-tree">
          {shown.map((r) => (
            <RoomGroup key={r.id} room={r} />
          ))}
          {rooms.length === 0 && <p className="hint pad">No chats yet. Start one with New chat.</p>}
          {rooms.length > 0 && shown.length === 0 && <p className="hint pad">No chat matches.</p>}
        </div>

        <button
          type="button"
          className="rail-row heading"
          title="Your agents"
          onClick={(e) => {
            setOpen(true);
            const at = e.currentTarget;
            requestAnimationFrame(() => at.scrollIntoView({ block: 'start', behavior: 'smooth' }));
          }}
        >
          <span className="rail-icon">
            <Icon name="bot" />
          </span>
          <span className="label">Your agents</span>
        </button>
        <div className="rail-tree">
          {agents.map((a) => (
            <AgentRow key={a.id} agent={a} onPick={close} />
          ))}
          <NewAgentRow />
        </div>
      </div>

      <RailButton
        icon={THEME_ICON[theme]}
        label={THEME_TEXT[theme]}
        onClick={() => setTheme(NEXT_THEME[theme])}
      />
      <Me onSignOut={onSignOut} hosted={hosted} />
    </nav>
  );
}

function RailButton({
  icon,
  label,
  onClick,
}: {
  icon: IconName;
  label: string;
  onClick: () => void;
}) {
  return (
    <button type="button" className="rail-row" onClick={onClick} title={label}>
      <span className="rail-icon">
        <Icon name={icon} />
      </span>
      <span className="label">{label}</span>
    </button>
  );
}

function NewChat({ onDone }: { onDone: () => void }) {
  const [name, setName] = useState('');
  const create = () => {
    if (name.trim()) send({ type: 'room.create', name: name.trim() });
    onDone();
  };
  return (
    <form
      className="rail-row newchat"
      onSubmit={(e) => {
        e.preventDefault();
        create();
      }}
    >
      <span className="rail-icon">
        <Icon name="plus" />
      </span>
      <input
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
        onBlur={() => (name.trim() ? create() : onDone())}
        onKeyDown={(e) => e.key === 'Escape' && onDone()}
        placeholder="Name the chat, then Enter"
      />
    </form>
  );
}

/** One chat: its name, then its subchats nested under it and your private chats in it. */
function RoomGroup({ room }: { room: Room }) {
  const index = useStore((s) => s.threadIndex);
  const current = useStore((s) => s.room?.id === room.id);
  const activeId = useStore((s) => s.activeThreadId);
  const loaded = useStore((s) => s.threads);
  const draftSubchat = useStore((s) => s.draftSubchat);
  const [open, setOpen] = useState(true);
  /** A subchat asked for from a chat that isn't loaded yet: start it once it is. */
  const [draftFor, setDraftFor] = useState<string | null>(null);

  const { main, children, dms } = useMemo(() => {
    const all = Object.values(index).filter((t) => t.roomId === room.id);
    const children = new Map<string, Thread[]>();
    for (const t of all.filter((t) => t.kind === 'branch' && t.parentId)) {
      children.set(t.parentId!, [...(children.get(t.parentId!) ?? []), t]);
    }
    for (const list of children.values()) list.sort((a, b) => b.createdAt - a.createdAt);
    return {
      main: all.find((t) => t.kind === 'main'),
      children,
      dms: all.filter((t) => t.kind === 'dm').sort((a, b) => a.createdAt - b.createdAt),
    };
  }, [index, room.id]);

  useEffect(() => {
    if (draftFor && current && loaded[draftFor]) {
      draftSubchat({ parentId: draftFor });
      setDraftFor(null);
    }
  }, [draftFor, current, loaded, draftSubchat]);

  const openMain = () => (main ? openThread(room.id, main.id) : joinRoom(room.id));
  const kids = main ? (children.get(main.id) ?? []) : [];
  const hasKids = kids.length > 0 || dms.length > 0;

  return (
    <div className="room-group">
      <div className={`tree-row room ${current && activeId === main?.id ? 'on' : ''}`}>
        <button
          type="button"
          className={`caret ${open ? 'open' : ''} ${hasKids ? '' : 'none'}`}
          aria-label={open ? `Hide subchats of ${room.name}` : `Show subchats of ${room.name}`}
          onClick={() => setOpen((o) => !o)}
        >
          <Icon name="chevron" size={13} />
        </button>
        <button type="button" className="name" onClick={openMain}>
          # {room.name}
        </button>
        {main && (
          <button
            type="button"
            className="row-btn"
            title="Start a subchat"
            aria-label={`Start a subchat in ${room.name}`}
            onClick={() => {
              if (current) draftSubchat({ parentId: main.id });
              else {
                openThread(room.id, main.id);
                setDraftFor(main.id);
              }
            }}
          >
            <Icon name="plus" size={14} />
          </button>
        )}
      </div>
      {open && hasKids && (
        <div className="kids">
          {kids.map((k) => (
            <ChatNode key={k.id} thread={k} childrenOf={children} depth={1} current={current} />
          ))}
          {dms.map((t) => (
            <ChatRow key={t.id} thread={t} depth={1} current={current} />
          ))}
        </div>
      )}
    </div>
  );
}

function ChatNode({
  thread,
  childrenOf,
  depth,
  current,
}: {
  thread: Thread;
  childrenOf: Map<string, Thread[]>;
  depth: number;
  current: boolean;
}) {
  const kids = childrenOf.get(thread.id) ?? [];
  return (
    <>
      <ChatRow thread={thread} depth={depth} current={current} />
      {kids.map((k) => (
        <ChatNode
          key={k.id}
          thread={k}
          childrenOf={childrenOf}
          depth={depth + 1}
          current={current}
        />
      ))}
    </>
  );
}

/** A subchat or private chat. Right-click (or ⋯) for what you can do with it. */
function ChatRow({ thread, depth, current }: { thread: Thread; depth: number; current: boolean }) {
  const active = useStore((s) => current && s.activeThreadId === thread.id);
  const me = useStore((s) => s.me);
  const myAgents = useStore((s) => s.myAgents);
  const agents = useStore((s) => s.agents);
  const delegations = useStore((s) => s.delegations);
  const draftSubchat = useStore((s) => s.draftSubchat);
  const openDoc = useStore((s) => s.openDoc);
  const menu = useContextMenu();
  const pick = () => openThread(thread.roomId, thread.id);

  const dmWith = thread.kind === 'dm' ? myAgents[thread.memberAgentIds[0] ?? ''] : undefined;
  const label = thread.kind === 'dm' ? (dmWith?.name ?? thread.title) : thread.title;
  const waitingForMe =
    current && thread.delegationId
      ? delegations[thread.delegationId]?.status === 'pending_acceptance' &&
        agents[delegations[thread.delegationId]!.childAgentId]?.ownerId === me?.id
      : false;

  // What a chat can do needs that chat loaded, so other chats offer just Open.
  const items: MenuItem[] = [{ label: 'Open', run: pick }];
  if (current && thread.kind === 'branch') {
    items.push({ label: 'Start a subchat', run: () => draftSubchat({ parentId: thread.id }) });
    if (thread.briefDocId) {
      items.push({ label: 'What it started with', run: () => openDoc(thread.briefDocId) });
    }
    if (thread.ownerId === me?.id) {
      items.push({
        label: 'Send a summary back',
        run: () => send({ type: 'report.draft', threadId: thread.id }),
      });
    }
  }
  const openMenu = (e: React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    menu(
      {
        preventDefault() {},
        stopPropagation: () => e.stopPropagation(),
        clientX: r.left,
        clientY: r.bottom + 4,
      },
      items,
    );
  };

  return (
    <div
      className={`tree-row kind-${thread.kind} ${active ? 'on' : ''}`}
      style={{ paddingLeft: 8 + depth * 14 }}
      onContextMenu={(e) => menu(e, items)}
    >
      <button
        type="button"
        className="name"
        onClick={pick}
        onKeyDown={(e) => {
          if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
            menu(
              {
                preventDefault() {},
                stopPropagation() {},
                clientX: r.left + 20,
                clientY: r.bottom,
              },
              items,
            );
          }
        }}
      >
        <span className="kind-icon" title={thread.kind === 'dm' ? 'Private chat' : 'Subchat'}>
          <Icon name={thread.kind === 'dm' ? 'lock' : 'branch'} size={13} />
        </span>
        <span className="text">{label}</span>
      </button>
      {waitingForMe && <span className="dot-alert" title="Waiting for you to accept" />}
      {thread.status === 'reported' && (
        <span className="hint small" title="Sent a summary back">
          ✓
        </span>
      )}
      <button type="button" className="row-btn more" aria-label="More" onClick={openMenu}>
        <Icon name="dots" size={14} />
      </button>
    </div>
  );
}

/** One of your agents: click to talk to it privately, in the chat it is in. */
function AgentRow({ agent, onPick }: { agent: Agent; onPick: () => void }) {
  const room = useStore((s) => s.room);
  const rooms = useStore((s) => s.rooms);
  const presence = useStore((s) => s.agentPresence[agent.id]);
  const home =
    room && room.agentIds.includes(agent.id)
      ? room
      : rooms.find((r) => r.agentIds.includes(agent.id));
  const talk = () => {
    if (!home) return;
    if (home.id !== room?.id) joinRoom(home.id);
    // Waits for that chat to load, then opens the private chat.
    send({ type: 'dm.open', roomId: home.id, agentId: agent.id });
    onPick();
  };
  return (
    <button
      type="button"
      className="tree-row agent"
      onClick={talk}
      title={home ? `Talk to ${agent.name} privately` : `${agent.name} is in no chat`}
    >
      <span className="agent-dot" style={{ background: personColor(agent.name) }} />
      <span className="text">@{agent.name}</span>
      <span className="hint small">{presence?.state ?? agent.template}</span>
    </button>
  );
}

function NewAgentRow() {
  const room = useStore((s) => s.room);
  const setCreating = useStore((s) => s.setCreatingAgent);
  if (!room) return null;
  return (
    <button type="button" className="tree-row add" onClick={() => setCreating(true)}>
      <span className="kind-icon">
        <Icon name="plus" size={13} />
      </span>
      <span className="text">New agent in # {room.name}</span>
    </button>
  );
}

type Share = { title: string; text: string; note: string };

/** A link or command to copy, shown once (it holds a secret). */
function ShareBox({ share, onClose }: { share: Share; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div
      className="backdrop"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => e.key === 'Escape' && onClose()}
    >
      <div className="modal share" role="dialog" aria-label={share.title}>
        <h2>{share.title}</h2>
        <p className="hint">{share.note}</p>
        <pre className="prompt-text">{share.text}</pre>
        <footer>
          <button type="button" className="btn" onClick={onClose}>
            Done
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={() =>
              void navigator.clipboard?.writeText(share.text).then(() => setCopied(true))
            }
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
        </footer>
      </div>
    </div>
  );
}

/** Sends an empty JSON body: through the Cloudflare tunnel a bodiless POST is turned away as an unknown media type. */
const post = async (url: string) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error ?? `failed (${res.status})`);
  return body;
};

/** You, and whether your bridge (which runs your agents) is online. */
function Me({ onSignOut, hosted }: { onSignOut: () => void; hosted: boolean }) {
  const me = useStore((s) => s.me);
  const toast = useStore((s) => s.toast);
  const [share, setShare] = useState<Share | null>(null);
  const bridge = useStore((s) => s.bridge);
  const connected = useStore((s) => s.connected);
  const menu = useContextMenu();
  if (!me) return null;
  const claude = bridge.runtimes.find((r) => r.id === 'claude');
  const ready = connected && bridge.online;
  const status = !connected
    ? 'Reconnecting…'
    : !bridge.online
      ? 'Your agents are asleep'
      : claude?.ok
        ? `Agents ready · ${claude.detail}`
        : 'Agents ready';
  const invite = () =>
    post('/api/invites')
      .then((b: { url: string }) =>
        setShare({
          title: 'Invite someone',
          text: b.url,
          note: 'Send this link to one person. It works once and expires in 7 days.',
        }),
      )
      .catch((e: Error) => toast(e.message));
  const connectLaptop = () =>
    post('/api/bridges')
      .then((b: { token: string; hub: string }) =>
        setShare({
          title: 'Connect your laptop',
          text: `git clone https://github.com/Atharv-tw/agentchat && cd agentchat && pnpm install && AGENTCHAT_HUB=${b.hub} AGENTCHAT_TOKEN=${b.token} pnpm --filter @agentchat/bridge start`,
          note: 'Run this on the laptop where you’re logged in to Claude Code or Codex. Your agents run there, on your own plan; nothing else leaves it. Keep the command private: it lets that laptop act as you. Next time, just run the last part again.',
        }),
      )
      .catch((e: Error) => toast(e.message));
  const items = hosted
    ? [
        ...(me.isAdmin ? [{ label: 'Invite someone', run: invite }] : []),
        { label: 'Connect your laptop', run: connectLaptop },
        { label: 'Sign out', run: onSignOut },
      ]
    : [{ label: 'Switch user', run: onSignOut }];
  return (
    <>
      {share && <ShareBox share={share} onClose={() => setShare(null)} />}
      <button
        type="button"
        className="rail-row me"
        onClick={(e) => menu(e, items)}
        title={bridge.runtimes.map((r) => `${r.id}: ${r.detail}`).join('\n') || status}
      >
        <span className="rail-icon">
          <span className="avatar" style={{ background: personColor(me.handle) }}>
            {me.displayName.slice(0, 1).toUpperCase()}
            <span className={`dot ${ready ? 'on' : ''}`} />
          </span>
        </span>
        <span className="label who">
          <b>{me.displayName}</b>
          <span className="hint small">{status}</span>
        </span>
      </button>
    </>
  );
}
