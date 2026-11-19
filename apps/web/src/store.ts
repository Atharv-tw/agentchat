import type {
  Agent,
  AgentPresence,
  Approval,
  Delegation,
  Doc,
  DocComment,
  DocVersion,
  HubToClient,
  HumanPresence,
  LedgerEntry,
  Message,
  Room,
  Run,
  RuntimeStatus,
  Summary,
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
  /** My agents in every chat. */
  myAgents: Record<string, Agent>;
  room: Room | null;
  threads: Record<string, Thread>;
  /** Every thread I can see in every chat, for the chats list. */
  threadIndex: Record<string, Thread>;
  /** Light, dark, or whatever the system says. */
  theme: Theme;
  /** How wide the chat panel is, and whether it is tucked away to show the world. */
  panelWidth: number;
  panelHidden: boolean;
  /** Text to drop into the typing bar, from a suggestion. */
  composerSeed: string | null;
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
  ledger: Record<string, LedgerEntry>;
  summaries: Record<string, Summary>;
  docs: Record<string, Doc>;
  docVersions: Record<string, DocVersion[]>;
  docComments: Record<string, DocComment[]>;
  delegations: Record<string, Delegation>;
  /** Report drafts waiting for this person's approval, by branch. */
  reportDrafts: Record<string, string>;
  openDocId: string | null;
  drawer: Drawer | null;
  subchatDraft: SubchatDraft | null;
  menu: MenuState | null;
};

export type Drawer = 'tasks' | 'docs' | 'memory';
export type Theme = 'system' | 'light' | 'dark';

/** A subchat about to be started: from a chat, a message, or an agent's suggestion. */
export type SubchatDraft = {
  parentId: string;
  title?: string;
  focus?: string;
  mode?: 'full' | 'overview' | 'specific';
  fromMessageId?: string;
};

export type MenuItem = { label: string; run: () => void; danger?: boolean };
export type MenuState = { x: number; y: number; items: MenuItem[] };

type Actions = {
  apply(msg: HubToClient): void;
  setConnected(connected: boolean): void;
  /** This browser as a device: ready, waiting for approval, signed out, or open in another tab. */
  device: { state: string; canSelfApprove: boolean };
  setDevice(state: string, canSelfApprove: boolean): void;
  /** Your devices (browsers and computers), a code being shown, and devices waiting for a yes. */
  devices: import('@agentchat/protocol').DeviceInfo[];
  pairCode: { code: string; expiresAt: number } | null;
  pendingDevices: import('@agentchat/protocol').DeviceInfo[];
  runContexts: Record<string, { manifest: unknown; prompt: string | null }>;
  setActiveThread(id: string | null): void;
  /**
   * The "Connect your computer" dialog: open from the menu, or because you tried to start a chat
   * or send a message while no computer of yours is running your agents. What you were
   * doing (`action`); it goes ahead if you carry on without a computer.
   */
  connect: { why: 'menu' | 'chat' | 'message'; action: (() => void) | null } | null;
  /** You said "not now" this session, so starting chats and sending don't ask again. */
  connectSkipped: boolean;
  openConnect(why: 'menu' | 'chat' | 'message', action?: () => void): void;
  closeConnect(carryOn: boolean): void;
  /** Runs `action` now if a computer of yours is online (or you skipped); otherwise asks first. */
  withComputer(why: 'chat' | 'message', action: () => void): void;
  setTheme(theme: Theme): void;
  setPanelWidth(width: number, save?: boolean): void;
  setPanelHidden(hidden: boolean): void;
  seedComposer(text: string | null): void;
  selectAgent(id: string | null): void;
  setCreatingAgent(open: boolean): void;
  setEditingAgent(id: string | null): void;
  inspectRun(id: string | null): void;
  openDoc(id: string | null): void;
  setDrawer(drawer: Drawer | null): void;
  draftSubchat(draft: SubchatDraft | null): void;
  openMenu(menu: MenuState | null): void;
  dropDraft(threadId: string): void;
  toast(text: string): void;
  dismissToast(id: number): void;
};

const THREAD_KEY = 'agentchat.thread';
const THEME_KEY = 'agentchat.theme';
const PANEL_KEY = 'agentchat.panelWidth';

function saved(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function remember(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage can be blocked; the app works without it.
  }
}

function savedTheme(): Theme {
  const t = saved(THEME_KEY);
  return t === 'light' || t === 'dark' ? t : 'system';
}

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
  device: { state: 'connecting', canSelfApprove: false },
  devices: [],
  pairCode: null,
  pendingDevices: [],
  runContexts: {},
  me: null,
  users: {},
  rooms: [],
  templates: [],
  myAgents: {},
  room: null,
  threads: {},
  threadIndex: {},
  theme: savedTheme(),
  panelWidth: Number(saved(PANEL_KEY)) || 440,
  panelHidden: false,
  composerSeed: null,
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
  ledger: {},
  summaries: {},
  docs: {},
  docVersions: {},
  docComments: {},
  delegations: {},
  reportDrafts: {},
  openDocId: null,
  drawer: null,
  subchatDraft: null,
  menu: null,

  openDoc: (openDocId) => set({ openDocId, menu: null }),
  setDrawer: (drawer) => set({ drawer }),
  draftSubchat: (subchatDraft) => set({ subchatDraft, menu: null }),
  openMenu: (menu) => set({ menu }),
  dropDraft: (threadId) =>
    set((s) => {
      const reportDrafts = { ...s.reportDrafts };
      delete reportDrafts[threadId];
      return { reportDrafts };
    }),

  setConnected: (connected) => set({ connected }),
  setDevice: (state, canSelfApprove) => set({ device: { state, canSelfApprove } }),
  connect: null,
  connectSkipped: false,
  openConnect: (why, action) => set({ connect: { why, action: action ?? null } }),
  closeConnect: (carryOn) => {
    const pending = get().connect;
    set({ connect: null, ...(carryOn && pending?.why !== 'menu' ? { connectSkipped: true } : {}) });
    if (carryOn) pending?.action?.();
  },
  withComputer: (why, action) => {
    const { connected, bridge, connectSkipped } = get();
    // Only ask when the hub is reachable and says none of your computers is online.
    if (!connected || bridge.online || connectSkipped) action();
    else set({ connect: { why, action } });
  },
  setActiveThread: (activeThreadId) => {
    if (activeThreadId) remember(THREAD_KEY, activeThreadId);
    set({ activeThreadId });
  },
  setPanelWidth: (panelWidth, save = false) => {
    if (save) remember(PANEL_KEY, String(Math.round(panelWidth)));
    set({ panelWidth });
  },
  setPanelHidden: (panelHidden) => set({ panelHidden }),
  seedComposer: (composerSeed) => set({ composerSeed }),
  setTheme: (theme) => {
    remember(THEME_KEY, theme);
    set({ theme });
  },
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
          myAgents: byId(msg.myAgents),
          threadIndex: byId(msg.threads),
        });
        return;
      case 'snapshot': {
        const messages: Record<string, Message[]> = {};
        for (const m of msg.messages) (messages[m.threadId] ??= []).push(m);
        for (const list of Object.values(messages)) list.sort((a, b) => a.seq - b.seq);
        const main = msg.threads.find((t) => t.kind === 'main');
        // Open what was open before (this tab, or the last visit), else the chat's main thread.
        const want = get().activeThreadId ?? saved(THREAD_KEY);
        set((s) => ({
          room: msg.room,
          threads: byId(msg.threads),
          threadIndex: {
            ...Object.fromEntries(
              Object.entries(s.threadIndex).filter(([, t]) => t.roomId !== msg.room.id),
            ),
            ...byId(msg.threads),
          },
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
          ledger: byId(msg.ledger),
          summaries: Object.fromEntries(
            msg.summaries.filter((x) => !x.closed).map((x) => [x.threadId, x]),
          ),
          docs: byId(msg.docs),
          docVersions: {},
          docComments: {},
          delegations: byId(msg.delegations),
          activeThreadId:
            want && msg.threads.some((t) => t.id === want) ? want : (main?.id ?? null),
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
        set((s) => ({
          threadIndex: { ...s.threadIndex, [msg.thread.id]: msg.thread },
          threads:
            msg.thread.roomId === s.room?.id
              ? { ...s.threads, [msg.thread.id]: msg.thread }
              : s.threads,
        }));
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
          myAgents:
            msg.agent.ownerId === s.me?.id
              ? { ...s.myAgents, [msg.agent.id]: msg.agent }
              : s.myAgents,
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
      case 'ledger.upsert':
        set((s) => ({ ledger: { ...s.ledger, [msg.entry.id]: msg.entry } }));
        return;
      case 'summary.upsert':
        if (msg.summary.closed) return;
        set((s) => ({ summaries: { ...s.summaries, [msg.summary.threadId]: msg.summary } }));
        return;
      case 'doc.upsert':
        set((s) => ({ docs: { ...s.docs, [msg.doc.id]: msg.doc } }));
        return;
      case 'doc.detail':
        set((s) => ({
          docVersions: { ...s.docVersions, [msg.docId]: msg.versions },
          docComments: { ...s.docComments, [msg.docId]: msg.comments },
        }));
        return;
      case 'doc.version':
        set((s) => {
          const list = (s.docVersions[msg.version.docId] ?? []).filter(
            (v) => v.version !== msg.version.version,
          );
          return {
            docVersions: {
              ...s.docVersions,
              [msg.version.docId]: [...list, msg.version].sort((a, b) => a.version - b.version),
            },
          };
        });
        return;
      case 'comment.upsert':
        set((s) => {
          const list = (s.docComments[msg.comment.docId] ?? []).filter(
            (c) => c.id !== msg.comment.id,
          );
          return {
            docComments: {
              ...s.docComments,
              [msg.comment.docId]: [...list, msg.comment].sort((a, b) => a.createdAt - b.createdAt),
            },
          };
        });
        return;
      case 'delegation.upsert':
        set((s) => ({ delegations: { ...s.delegations, [msg.delegation.id]: msg.delegation } }));
        return;
      case 'report.drafted':
        set((s) => ({ reportDrafts: { ...s.reportDrafts, [msg.threadId]: msg.body } }));
        return;
      case 'dm.opened':
        remember(THREAD_KEY, msg.thread.id);
        set((s) => ({
          activeThreadId: msg.thread.id,
          threads: { ...s.threads, [msg.thread.id]: msg.thread },
          threadIndex: { ...s.threadIndex, [msg.thread.id]: msg.thread },
        }));
        return;
      case 'error':
        if (msg.message) get().toast(msg.message);
        return;
      case 'computers':
        set((s) => ({
          devices: msg.devices,
          pendingDevices: s.pendingDevices.filter(
            (p) => !msg.devices.some((d) => d.deviceId === p.deviceId && d.sig),
          ),
        }));
        return;
      case 'pair.code':
        set({ pairCode: { code: msg.code, expiresAt: msg.expiresAt } });
        return;
      case 'device.pending':
        set((s) => ({
          pendingDevices: [
            ...s.pendingDevices.filter((d) => d.deviceId !== msg.device.deviceId),
            msg.device,
          ],
        }));
        return;
      case 'run.context':
        set((s) => ({
          runContexts: {
            ...s.runContexts,
            [msg.runId]: { manifest: msg.manifest, prompt: msg.prompt },
          },
        }));
        return;
      case 'device.state':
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
  return `hsl(${h}, 62%, 52%)`;
}
