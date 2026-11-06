import type { Thread } from '@agentchat/protocol';
import { useMemo, useState } from 'react';
import { send } from '../socket';
import { type MenuItem, useStore } from '../store';
import { useContextMenu } from './Menu';

/** The chats in this room: the main chat with its subchats nested under it, then private chats. */
export function Sidebar() {
  const room = useStore((s) => s.room)!;
  const threads = useStore((s) => s.threads);
  const agents = useStore((s) => s.agents);
  const draftSubchat = useStore((s) => s.draftSubchat);

  const { roots, children, dms } = useMemo(() => {
    const all = Object.values(threads).filter((t) => t.roomId === room.id);
    const children = new Map<string, Thread[]>();
    for (const t of all.filter((t) => t.kind === 'branch' && t.parentId)) {
      children.set(t.parentId!, [...(children.get(t.parentId!) ?? []), t]);
    }
    for (const list of children.values()) list.sort((a, b) => b.createdAt - a.createdAt);
    return {
      roots: all.filter((t) => t.kind === 'main'),
      children,
      dms: all.filter((t) => t.kind === 'dm').sort((a, b) => a.createdAt - b.createdAt),
    };
  }, [threads, room.id]);

  return (
    <nav className="sidebar" aria-label="Chats">
      <div className="side-head">
        <span>Chats</span>
        {roots[0] && (
          <button
            type="button"
            className="icon-btn"
            title="Start a subchat"
            onClick={() => draftSubchat({ parentId: roots[0]!.id })}
          >
            +
          </button>
        )}
      </div>
      {roots.map((t) => (
        <ChatNode key={t.id} thread={t} childrenOf={children} depth={0} />
      ))}
      {dms.length > 0 && (
        <>
          <div className="side-head">
            <span>Private</span>
          </div>
          {dms.map((t) => (
            <ChatRow
              key={t.id}
              thread={t}
              label={agents[t.memberAgentIds[0] ?? '']?.name ?? t.title}
              depth={0}
            />
          ))}
        </>
      )}
    </nav>
  );
}

function ChatNode({
  thread,
  childrenOf,
  depth,
}: {
  thread: Thread;
  childrenOf: Map<string, Thread[]>;
  depth: number;
}) {
  const kids = childrenOf.get(thread.id) ?? [];
  const [open, setOpen] = useState(true);
  return (
    <div className="node">
      <ChatRow
        thread={thread}
        label={thread.kind === 'main' ? thread.title : thread.title}
        depth={depth}
        count={kids.length}
        open={open}
        onToggle={kids.length ? () => setOpen((o) => !o) : undefined}
      />
      {open && kids.length > 0 && (
        <div className="kids">
          {kids.map((k) => (
            <ChatNode key={k.id} thread={k} childrenOf={childrenOf} depth={depth + 1} />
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
}: {
  thread: Thread;
  label: string;
  depth: number;
  count?: number;
  open?: boolean;
  onToggle?: () => void;
}) {
  const active = useStore((s) => s.activeThreadId === thread.id);
  const me = useStore((s) => s.me);
  const agents = useStore((s) => s.agents);
  const delegations = useStore((s) => s.delegations);
  const setActive = useStore((s) => s.setActiveThread);
  const draftSubchat = useStore((s) => s.draftSubchat);
  const openDoc = useStore((s) => s.openDoc);
  const menu = useContextMenu();

  const agentHere =
    thread.kind === 'branch'
      ? thread.memberAgentIds.map((id) => agents[id]?.name).filter(Boolean)
      : [];
  const waitingForMe = thread.delegationId
    ? delegations[thread.delegationId]?.status === 'pending_acceptance' &&
      agents[delegations[thread.delegationId]!.childAgentId]?.ownerId === me?.id
    : false;

  const items: MenuItem[] = [{ label: 'Open', run: () => setActive(thread.id) }];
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
      onClick={() => setActive(thread.id)}
      onContextMenu={(e) => menu(e, items)}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter') setActive(thread.id);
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
