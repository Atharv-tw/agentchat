import type { ClientToHub, HubToClient } from '@agentchat/protocol';
import { useStore } from './store';

let ws: WebSocket | null = null;
let handle: string | null = null;
let backoff = 500;
let joinedRoomId: string | null = null;
const queue: string[] = [];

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
    useStore.getState().setConnected(true);
    for (const raw of queue.splice(0)) socket.send(raw);
  };
  socket.onmessage = (event) => {
    const msg = JSON.parse(event.data as string) as HubToClient;
    const state = useStore.getState();
    state.apply(msg);
    if (msg.type === 'welcome') {
      const target = msg.rooms.find((r) => r.id === joinedRoomId) ?? msg.rooms[0];
      if (target) joinRoom(target.id);
    }
  };
  socket.onclose = (event) => {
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

export function send(msg: ClientToHub): void {
  const raw = JSON.stringify(msg);
  if (ws?.readyState === WebSocket.OPEN) ws.send(raw);
  else queue.push(raw);
}

export function joinRoom(roomId: string): void {
  joinedRoomId = roomId;
  send({ type: 'room.join', roomId });
}

export function currentHandle(): string | null {
  return handle;
}
