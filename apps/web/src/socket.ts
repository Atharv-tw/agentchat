import type { ClientToHub, HubToClient } from '@agentchat/protocol';
import { useStore } from './store';

let worker: Worker | null = null;
let handle: string | null = null;
let joinedRoomId: string | null = null;
const ROOM_KEY = 'agentchat.room';

function lastRoom(): string | null {
  try {
    return localStorage.getItem(ROOM_KEY);
  } catch {
    return null;
  }
}

/** What this browser is called in "Your devices". */
function deviceName(): string {
  const ua = navigator.userAgent;
  const browser = /Firefox\//.test(ua)
    ? 'Firefox'
    : /Edg\//.test(ua)
      ? 'Edge'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Browser';
  const os = /Mac OS X/.test(ua)
    ? 'Mac'
    : /Windows/.test(ua)
      ? 'Windows'
      : /Android/.test(ua)
        ? 'Android'
        : /iPhone|iPad/.test(ua)
          ? 'iPhone'
          : /Linux/.test(ua)
            ? 'Linux'
            : '';
  return os ? `${browser} on ${os}` : browser;
}

function onMessage(msg: HubToClient): void {
  const state = useStore.getState();
  if (msg.type === 'error' && !msg.message) return;
  if (msg.type === 'device.state') {
    state.setConnected(msg.state === 'ready');
    state.setDevice(msg.state, msg.canSelfApprove);
    return;
  }
  state.apply(msg);
  if (msg.type === 'welcome') {
    const want = joinedRoomId ?? lastRoom();
    const target = msg.rooms.find((r) => r.id === want) ?? msg.rooms[0];
    if (target) joinRoom(target.id);
  }
  if (msg.type === 'snapshot') {
    joinedRoomId = msg.room.id;
    try {
      localStorage.setItem(ROOM_KEY, msg.room.id);
    } catch {
      // Not remembered across reloads; fine.
    }
  }
}

/**
 * Starts this browser's device: a Worker holding your copy of the chats and talking to the hub.
 * On a dev hub `asHandle` picks the seeded person; on a hosted one the session cookie says.
 */
export function connect(asHandle: string, hosted = false): void {
  handle = asHandle;
  worker?.terminate();
  worker = new Worker(new URL('./device/worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (
    ev: MessageEvent<{ type: string; msg?: HubToClient; persistent?: boolean; error?: string }>,
  ) => {
    const data = ev.data;
    if (data.type === 'ui' && data.msg) onMessage(data.msg);
    else if (data.type === 'busy') useStore.getState().setDevice('busy', false);
    else if (data.type === 'storage' && data.persistent === false)
      useStore
        .getState()
        .toast('This browser can’t keep your chats offline; they load from your other devices.');
    else if (data.type === 'failed') useStore.getState().toast(`Couldn’t start: ${data.error}`);
  };
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const query = hosted ? '' : `?devUser=${encodeURIComponent(asHandle)}`;
  worker.postMessage({
    type: 'start',
    url: `${proto}://${location.host}/ws/device${query}`,
    dev: !hosted,
    key: `${location.host}-${hosted ? 'me' : asHandle}`.replace(/[^a-z0-9.-]/gi, '_'),
    deviceName: deviceName(),
  });
}

export function disconnect(): void {
  worker?.terminate();
  worker = null;
  handle = null;
}

export function send(msg: ClientToHub): void {
  worker?.postMessage({ type: 'ui', msg });
}

export function joinRoom(roomId: string): void {
  joinedRoomId = roomId;
  send({ type: 'room.join', roomId });
}

/** Opens a thread in any chat: switches straight to it here, or joins its chat first. */
export function openThread(roomId: string, threadId: string): void {
  const state = useStore.getState();
  state.setActiveThread(threadId);
  if (state.room?.id !== roomId) joinRoom(roomId);
}

export function currentHandle(): string | null {
  return handle;
}
