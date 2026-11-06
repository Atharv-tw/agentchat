import type { Card, HubToClient, Message, Room, RuntimeStatus, Thread } from '@agentchat/protocol';
import type { RunManager } from './runs';
import type { Store } from './store';
import type { Templates } from './templates';

/** What the feature modules (ledger, scribe, plans, branches, delegation) need from the hub. */
export interface HubApi {
  readonly store: Store;
  readonly templates: Templates;
  readonly runs: RunManager;
  postSystem(threadId: string, text: string, card?: Card): Message | null;
  broadcastThread(thread: Thread, msg: HubToClient): void;
  broadcastRoom(roomId: string, msg: HubToClient): void;
  sendToUser(userId: string, msg: HubToClient): void;
  /** The runtimes a person's bridge reported, or null when it is offline. */
  bridgeRuntimes(userId: string): RuntimeStatus[] | null;
  roomOf(thread: Thread): Room | null;
}
