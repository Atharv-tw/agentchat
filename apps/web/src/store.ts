import type {
  Agent,
  AgentPresence,
  Approval,
  HubToClient,
  HumanPresence,
  Message,
  Room,
  Run,
  RuntimeStatus,
  Template,
  Thread,
  User,
} from '@agentchat/protocol';
import { create } from 'zustand';

export type Stream = { runId: string; threadId: string; agentId: string; text: string };
export type Toast = { id: number; text: string };

type State = {
  connected: boolean;
  me: User | null;
  users: Record<string, User>;
  rooms: Room[];
  templates: Template[];
  room: Room | null;
  threads: Record<string, Thread>;
  messages: Record<string, Message[]>;
  hasMore: Record<string, boolean>;
  streams: Record<string, Stream>;
  agents: Record<string, Agent>;
  runs: Record<string, Run>;
  agentPresence: Record<string, AgentPresence>;
  humanPresence: Record<string, HumanPresence>;
  approvals: Record<string, Approval>;
  bridge: { online: boolean; runtimes: RuntimeStatus[] };
  activeThreadId: string | null;
  selectedAgentId: string | null;
  creatingAgent: boolean;
  editingAgentId: string | null;
  inspectingRunId: string | null;
  toasts: Toast[];
};

type Actions = {
  apply(msg: HubToClient): void;
  setConnected(connected: boolean): void;
  setActiveThread(id: string | null): void;
  selectAgent(id: string | null): void;
  setCreatingAgent(open: boolean): void;
  setEditingAgent(id: string | null): void;
  inspectRun(id: string | null): void;
  toast(text: string): void;
  dismissToast(id: number): void;
};

const LIVE = new Set(['queued', 'running', 'waiting_approval']);
let toastId = 0;

const byId = <T extends { id: string }>(items: T[]) =>
  Object.fromEntries(items.map((i) => [i.id, i])) as Record<string, T>;

function insertMessage(list: Message[] | undefined, message: Message): Message[] {
  const current = list ?? [];
  if (current.some((m) => m.id === message.id)) return current;
  const next = [...current, message];
  next.sort((a, b) => a.seq - b.seq);
  return next;
}

export const useStore = create<State & Actions>((set, get) => ({
  connected: false,
  me: null,
  users: {},
  rooms: [],
  templates: [],
  room: null,
  threads: {},
  messages: {},
  hasMore: {},
  streams: {},
  agents: {},
  runs: {},
  agentPresence: {},
  humanPresence: {},
  approvals: {},
  bridge: { online: false, runtimes: [] },
  activeThreadId: null,
  selectedAgentId: null,
  creatingAgent: false,
  editingAgentId: null,
  inspectingRunId: null,
  toasts: [],

  setConnected: (connected) => set({ connected }),
  setActiveThread: (activeThreadId) => set({ activeThreadId }),
  selectAgent: (selectedAgentId) => set({ selectedAgentId }),
  setCreatingAgent: (creatingAgent) => set({ creatingAgent }),
  setEditingAgent: (editingAgentId) => set({ editingAgentId }),
  inspectRun: (inspectingRunId) => set({ inspectingRunId }),
  toast: (text) => {
    const id = ++toastId;
    set((s) => ({ toasts: [...s.toasts, { id, text }] }));
    setTimeout(() => get().dismissToast(id), 6000);
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  apply: (msg) => {
    switch (msg.type) {
      case 'welcome':
        set({
          me: msg.me,
          users: byId(msg.users),
          rooms: msg.rooms,
          templates: msg.templates,
        });
        return;
      case 'snapshot': {
        const messages: Record<string, Message[]> = {};
        for (const m of msg.messages) (messages[m.threadId] ??= []).push(m);
        for (const list of Object.values(messages)) list.sort((a, b) => a.seq - b.seq);
        const main = msg.threads.find((t) => t.kind === 'main');
        set((s) => ({
          room: msg.room,
          threads: byId(msg.threads),
          messages,
          hasMore: Object.fromEntries(
            msg.threads.map((t) => [
              t.id,
              (messages[t.id]?.length ?? 0) >= (t.kind === 'main' ? 100 : 50),
            ]),
          ),
          streams: {},
          agents: byId(msg.agents),
          runs: byId(msg.runs),
          agentPresence: Object.fromEntries(msg.agentPresence.map((p) => [p.agentId, p])),
          humanPresence: Object.fromEntries(msg.humanPresence.map((p) => [p.userId, p])),
          approvals: byId(msg.approvals),
          activeThreadId:
            s.activeThreadId && msg.threads.some((t) => t.id === s.activeThreadId)
              ? s.activeThreadId
              : (main?.id ?? null),
          selectedAgentId: null,
        }));
        return;
      }
      case 'room.upsert':
        set((s) => ({
          rooms: s.rooms.some((r) => r.id === msg.room.id)
            ? s.rooms.map((r) => (r.id === msg.room.id ? msg.room : r))
            : [...s.rooms, msg.room],
          room: s.room?.id === msg.room.id ? msg.room : s.room,
        }));
        return;
      case 'thread.upsert':
        set((s) => ({ threads: { ...s.threads, [msg.thread.id]: msg.thread } }));
        return;
      case 'message.new':
      case 'message.update':
        set((s) => {
          const streams = { ...s.streams };
          if (msg.message.runId) delete streams[msg.message.runId];
          const list =
            msg.type === 'message.update'
              ? (s.messages[msg.message.threadId] ?? []).map((m) =>
                  m.id === msg.message.id ? msg.message : m,
                )
              : insertMessage(s.messages[msg.message.threadId], msg.message);
          return { messages: { ...s.messages, [msg.message.threadId]: list }, streams };
        });
        return;
      case 'message.stream':
        set((s) => {
          const prev = s.streams[msg.runId];
          return {
            streams: {
              ...s.streams,
              [msg.runId]: {
                runId: msg.runId,
                threadId: msg.threadId,
                agentId: msg.agentId,
                text: (prev?.text ?? '') + msg.text,
              },
            },
          };
        });
        return;
      case 'history':
        set((s) => {
          let list = s.messages[msg.threadId] ?? [];
          for (const m of msg.messages) list = insertMessage(list, m);
          return {
            messages: { ...s.messages, [msg.threadId]: list },
            hasMore: { ...s.hasMore, [msg.threadId]: msg.hasMore },
          };
        });
        return;
      case 'agent.upsert':
        set((s) => ({
          agents: { ...s.agents, [msg.agent.id]: msg.agent },
          selectedAgentId:
            msg.agent.retiredAt !== null && s.selectedAgentId === msg.agent.id
              ? null
              : s.selectedAgentId,
        }));
        return;
      case 'run.upsert':
        set((s) => {
          const streams = { ...s.streams };
          if (!LIVE.has(msg.run.status) && msg.run.status !== 'done') delete streams[msg.run.id];
          return { runs: { ...s.runs, [msg.run.id]: msg.run }, streams };
        });
        return;
      case 'presence':
        set({
          agentPresence: Object.fromEntries(msg.agents.map((p) => [p.agentId, p])),
          humanPresence: Object.fromEntries(msg.humans.map((p) => [p.userId, p])),
        });
        return;
      case 'bridge.status':
        set({ bridge: { online: msg.online, runtimes: msg.runtimes } });
        return;
      case 'approval.upsert':
        set((s) => {
          const approvals = { ...s.approvals };
          if (msg.approval.status === 'pending') approvals[msg.approval.id] = msg.approval;
          else delete approvals[msg.approval.id];
          return { approvals };
        });
        return;
      case 'dm.opened':
        set({ activeThreadId: msg.thread.id });
        return;
      case 'error':
        get().toast(msg.message);
        return;
      case 'ack':
        return;
    }
  },
}));

/** A stable colour per person, from their handle. */
export function personColor(seed: string): string {
  let h = 0;
  for (const c of seed) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `hsl(${h} 62% 52%)`;
}
