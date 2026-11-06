import type { Room, Thread } from '@agentchat/protocol';
import { useMemo, useState } from 'react';
import { joinRoom, send } from '../socket';
import { type MenuItem, personColor, useStore } from '../store';
import { useContextMenu } from './Menu';

/**
 * Every chat you are in. The open one shows its subchats nested under it and its private chats
 * with agents; the + starts a new chat. Your name and your bridge sit at the bottom.
 */
export function Sidebar({ onSignOut, onPick }: { onSignOut: () => void; onPick?: () => void }) {
  const rooms = useStore((s) => s.rooms);
  const room = useStore((s) => s.room);
  const threads = useStore((s) => s.threads);
  const agents = useStore((s) => s.agents);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');

  const { children, dms, main } = useMemo(() => {
    const all = Object.values(threads).filter((t) => t.roomId === room?.id);
    const children = new Map<string, Thread[]>();
    for (const t of all.filter((t) => t.kind === 'branch' && t.parentId)) {
      children.set(t.parentId!, [...(children.get(t.parentId!) ?? []), t]);
    }
    for (const list of children.values()) list.sort((a, b) => b.createdAt - a.createdAt);
    return {
      children,
      main: all.find((t) => t.kind === 'main'),
      dms: all.filter((t) => t.kind === 'dm').sort((a, b) => a.createdAt - b.createdAt),
    };
  }, [threads, room?.id]);

  const create = () => {
    if (name.trim()) send({ type: 'room.create', name: name.trim() });
    setName('');
    setNaming(false);
    onPick?.();
  };

  return (
    <nav className="sidebar" aria-label="Chats">
      <div className="brand">
        <img src="/favicon.svg" alt="" />
        <span>Agentchat</span>
      </div>
      <div className="side-head">
        <span>Chats</span>
        <button type="button" className="icon-btn" title="New chat" onClick={() => setNaming(true)}>
          +
        </button>
      </div>
      {naming && (
        <form
          className="newchat"
          onSubmit={(e) => {
            e.preventDefault();
            create();
          }}
        >
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => (name.trim() ? create() : setNaming(false))}
            onKeyDown={(e) => e.key === 'Escape' && setNaming(false)}
            placeholder="Name the chat"
          />
        </form>
      )}
      <div className="side-list">
        {rooms.map((r) =>
          r.id === room?.id && main ? (
            <ChatNode
              key={r.id}
              thread={main}
              label={r.name}
              childrenOf={children}
              depth={0}
              onPick={onPick}
            />
          ) : (
            <OtherChat key={r.id} room={r} onPick={onPick} />
          ),
        )}
        {dms.length > 0 && (
          <>
            <div className="side-head">
              <span>Private, in {room?.name}</span>
            </div>
            {dms.map((t) => (
              <ChatRow
                key={t.id}
                thread={t}
                label={agents[t.memberAgentIds[0] ?? '']?.name ?? t.title}
                depth={0}
                onPick={onPick}
              />
            ))}
          </>
        )}
      </div>
      <SideFooter onSignOut={onSignOut} />
    </nav>
  );
}

/** A chat you are in but not looking at: one click opens it. */
function OtherChat({ room, onPick }: { room: Room; onPick?: () => void }) {
  const open = () => {
    joinRoom(room.id);
    onPick?.();
  };
  return (
    <div
      className="chatrow kind-main"
      role="button"
      tabIndex={0}
      onClick={open}
      onKeyDown={(e) => e.key === 'Enter' && open()}
    >
      <span className="chatname"># {room.name}</span>
    </div>
  );
}

function ChatNode({
  thread,
  label,
  childrenOf,
  depth,
  onPick,
}: {
  thread: Thread;
  label: string;
  childrenOf: Map<string, Thread[]>;
  depth: number;
  onPick?: () => void;
}) {
  const kids = childrenOf.get(thread.id) ?? [];
  const [open, setOpen] = useState(true);
  return (
    <div className="node">
      <ChatRow
        thread={thread}
        label={label}
        depth={depth}
        count={kids.length}
        open={open}
        onToggle={kids.length ? () => setOpen((o) => !o) : undefined}
        onPick={onPick}
      />
      {open && kids.length > 0 && (
        <div className="kids">
          {kids.map((k) => (
            <ChatNode
              key={k.id}
              thread={k}
              label={k.title}
              childrenOf={childrenOf}
              depth={depth + 1}
              onPick={onPick}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function ChatRow({
  thread,
  label,
  depth,
  count = 0,
  open,
  onToggle,
  onPick,
}: {
  thread: Thread;
  label: string;
  depth: number;
  count?: number;
  open?: boolean;
  onToggle?: () => void;
  onPick?: () => void;
}) {
  const active = useStore((s) => s.activeThreadId === thread.id);
  const me = useStore((s) => s.me);
  const agents = useStore((s) => s.agents);
  const delegations = useStore((s) => s.delegations);
  const setActive = useStore((s) => s.setActiveThread);
  const draftSubchat = useStore((s) => s.draftSubchat);
  const openDoc = useStore((s) => s.openDoc);
  const menu = useContextMenu();
  const pick = () => {
    setActive(thread.id);
    onPick?.();
  };

  const agentHere =
    thread.kind === 'branch'
      ? thread.memberAgentIds.map((id) => agents[id]?.name).filter(Boolean)
      : [];
  const waitingForMe = thread.delegationId
    ? delegations[thread.delegationId]?.status === 'pending_acceptance' &&
      agents[delegations[thread.delegationId]!.childAgentId]?.ownerId === me?.id
    : false;

  const items: MenuItem[] = [{ label: 'Open', run: pick }];
  if (thread.kind === 'main' || thread.kind === 'branch') {
    items.push({ label: 'Start a subchat', run: () => draftSubchat({ parentId: thread.id }) });
  }
  if (thread.kind === 'branch' && thread.briefDocId) {
    items.push({ label: 'What it started with', run: () => openDoc(thread.briefDocId) });
  }
  if (thread.kind === 'branch' && thread.ownerId === me?.id) {
    items.push({
      label: 'Send a summary back',
      run: () => send({ type: 'report.draft', threadId: thread.id }),
    });
  }

  return (
    <div
      className={`chatrow ${active ? 'on' : ''} kind-${thread.kind}`}
      style={{ paddingLeft: 10 + depth * 4 }}
      onClick={pick}
      onContextMenu={(e) => menu(e, items)}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter') pick();
        if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          menu(
            { preventDefault() {}, stopPropagation() {}, clientX: r.left + 20, clientY: r.bottom },
            items,
          );
        }
      }}
    >
      <span className="chatname">
        {thread.kind === 'main' ? '# ' : ''}
        {label}
      </span>
      {onToggle && (
        <button
          type="button"
          className="caret"
          aria-label={open ? 'Hide subchats' : 'Show subchats'}
          onClick={(e) => {
            e.stopPropagation();
            onToggle();
          }}
        >
          {open ? '▾' : '▸'}
        </button>
      )}
      {count > 0 && (
        <span className="subcount" title={`${count} subchat${count === 1 ? '' : 's'}`}>
          ⑂ {count}
        </span>
      )}
      {agentHere.length > 0 && <span className="hint small">@{agentHere[0]}</span>}
      {waitingForMe && <span className="dot-alert" title="Waiting for you to accept" />}
      {thread.status === 'reported' && (
        <span className="hint small" title="Sent a summary back">
          ✓
        </span>
      )}
      <button
        type="button"
        className="more"
        aria-label="More"
        onClick={(e) => {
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
        }}
      >
        ⋯
      </button>
    </div>
  );
}

/** You, and whether your bridge (which runs your agents) is online. */
function SideFooter({ onSignOut }: { onSignOut: () => void }) {
  const me = useStore((s) => s.me);
  const bridge = useStore((s) => s.bridge);
  const connected = useStore((s) => s.connected);
  const menu = useContextMenu();
  if (!me) return null;
  const claude = bridge.runtimes.find((r) => r.id === 'claude');
  const status = !connected
    ? 'Reconnecting…'
    : !bridge.online
      ? 'Your agents are asleep: bridge offline'
      : claude?.ok
        ? `Agents ready · ${claude.detail}`
        : 'Agents ready';
  return (
    <div className="side-foot">
      <button
        type="button"
        className="me"
        onClick={(e) => menu(e, [{ label: 'Switch user', run: onSignOut }])}
        title={bridge.runtimes.map((r) => `${r.id}: ${r.detail}`).join('\n') || undefined}
      >
        <span className="avatar" style={{ background: personColor(me.handle) }}>
          {me.displayName.slice(0, 1).toUpperCase()}
        </span>
        <span className="who">
          <b>{me.displayName}</b>
          <span className="hint small">
            <span className={`led ${connected && bridge.online ? 'on' : ''}`} /> {status}
          </span>
        </span>
      </button>
    </div>
  );
}
