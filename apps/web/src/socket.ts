import type { ClientToHub, HubToClient } from '@agentchat/protocol';
import { useStore } from './store';

let ws: WebSocket | null = null;
let handle: string | null = null;
let backoff = 500;
let joinedRoomId: string | null = null;
/**
 * True once the room is joined on this connection, or once the hub has said hello to someone
 * with no chats yet (so they can create their first). Actions wait until then.
 */
let inRoom = false;
const queue: string[] = [];
const ROOM_KEY = 'agentchat.room';

function lastRoom(): string | null {
  try {
    return localStorage.getItem(ROOM_KEY);
  } catch {
    return null;
  }
}

/** Connects as a dev user. Reconnects on its own and rejoins the room it was in. */
export function connect(asHandle: string): void {
  handle = asHandle;
  open();
}

function open(): void {
  if (!handle) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const socket = new WebSocket(
    `${proto}://${location.host}/ws/client?devUser=${encodeURIComponent(handle)}`,
  );
  ws = socket;
  socket.onopen = () => {
    backoff = 500;
    inRoom = false;
    useStore.getState().setConnected(true);
  };
  socket.onmessage = (event) => {
    const msg = JSON.parse(event.data as string) as HubToClient;
    const state = useStore.getState();
    state.apply(msg);
    if (msg.type === 'welcome') {
      const want = joinedRoomId ?? lastRoom();
      const target = msg.rooms.find((r) => r.id === want) ?? msg.rooms[0];
      if (target) joinRoom(target.id);
      else {
        inRoom = true;
        flush();
      }
    }
    if (msg.type === 'snapshot') {
      // The hub may have moved us (a new chat joins it at once); rejoin that one after a reconnect.
      joinedRoomId = msg.room.id;
      try {
        localStorage.setItem(ROOM_KEY, msg.room.id);
      } catch {
        // Not remembered across reloads; fine.
      }
      // Only now does the hub know which room this connection is in, so its replies reach us.
      inRoom = true;
      flush();
    }
  };
  socket.onclose = (event) => {
    inRoom = false;
    useStore.getState().setConnected(false);
    if (ws !== socket) return;
    if (event.code === 4001) {
      useStore.getState().toast('The hub does not know you. Pick a user again.');
      return;
    }
    setTimeout(open, backoff);
    backoff = Math.min(backoff * 2, 8000);
  };
}

export function disconnect(): void {
  const socket = ws;
  ws = null;
  handle = null;
  socket?.close();
}

function flush(): void {
  if (ws?.readyState !== WebSocket.OPEN) return;
  for (const raw of queue.splice(0)) ws.send(raw);
}

export function send(msg: ClientToHub): void {
  const raw = JSON.stringify(msg);
  if (ws?.readyState === WebSocket.OPEN && inRoom) ws.send(raw);
  else queue.push(raw);
}

export function joinRoom(roomId: string): void {
  joinedRoomId = roomId;
  inRoom = false;
  const raw = JSON.stringify({ type: 'room.join', roomId } satisfies ClientToHub);
  if (ws?.readyState === WebSocket.OPEN) ws.send(raw);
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
