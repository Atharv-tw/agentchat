import { useMemo } from 'react';
import { personColor, useStore } from '../store';
import type { CharacterProps, Pose } from './Character';
import type { Anchor, Layout, Vec3 } from './layout';

export type Cast = Omit<CharacterProps, 'layout'>;

/** Extra spots around the table for when everyone is home and the seats run out. */
function standingSpot(i: number): Anchor {
  const a = (i / 10) * Math.PI * 2 + 0.3;
  const position: Vec3 = [Math.sin(a) * 4.1, 0, Math.cos(a) * 4.1];
  return { name: `stand_${i}`, position, facing: Math.atan2(-position[0], -position[2]) };
}

function tail(text: string, n = 90): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > n ? `…${clean.slice(-n)}` : clean;
}

/**
 * Who stands where, for both the 3D world and the 2D map. People sit at the table while they
 * read the main thread, work at their desk in a DM or branch, and sleep when offline. Agents sit
 * at the table when free or talking in the room, work at a desk in their owner's corner, and
 * sleep while their owner's bridge is offline.
 */
export function useCast(layout: Layout): {
  cast: Cast[];
  owners: ({ name: string; color: string } | null)[];
  /** [asker, consulted] pairs while a consultation runs. */
  links: [string, string][];
} {
  const room = useStore((s) => s.room);
  const users = useStore((s) => s.users);
  const agents = useStore((s) => s.agents);
  const templates = useStore((s) => s.templates);
  const threads = useStore((s) => s.threads);
  const agentPresence = useStore((s) => s.agentPresence);
  const humanPresence = useStore((s) => s.humanPresence);
  const streams = useStore((s) => s.streams);
  const selected = useStore((s) => s.selectedAgentId);
  const select = useStore((s) => s.selectAgent);
  const delegations = useStore((s) => s.delegations);

  return useMemo(() => {
    // Before any chat exists the office is empty.
    if (!room) return { cast: [], owners: [], links: [] };
    const humans = room.memberIds.filter((id) => users[id]);
    const zoneFor = (userId: string) =>
      layout.zones[Math.max(0, humans.indexOf(userId)) % layout.zones.length]!;
    const out: Cast[] = [];
    let seat = 0;
    let standing = 0;
    const nextSeat = () => layout.seats[seat++] ?? standingSpot(standing++);

    for (const userId of humans) {
      const u = users[userId]!;
      const p = humanPresence[userId];
      const zone = zoneFor(userId);
      const viewing = p?.viewingThreadId ? threads[p.viewingThreadId] : undefined;
      let target: Anchor;
      let pose: Pose;
      if (!p?.online) {
        target = zone.humanBed;
        pose = 'sleep';
      } else if (!viewing || viewing.kind === 'main') {
        target = nextSeat();
        pose = target.name.startsWith('stand') ? 'stand' : 'sit';
      } else {
        target = zone.humanDesk;
        pose = 'work';
      }
      out.push({
        id: userId,
        kind: 'human',
        name: u.displayName,
        color: personColor(u.handle),
        prop: null,
        target,
        pose,
        bubble: null,
        alert: null,
        fill: null,
        dim: !p?.online,
        selected: false,
        queued: 0,
      });
    }

    const perOwner = new Map<string, number>();
    for (const agentId of room.agentIds) {
      const agent = agents[agentId];
      if (!agent || agent.retiredAt !== null) continue;
      const k = perOwner.get(agent.ownerId) ?? 0;
      perOwner.set(agent.ownerId, k + 1);
      const zone = zoneFor(agent.ownerId);
      const p = agentPresence[agentId];
      const state = p?.state ?? 'asleep';
      const runThread = p?.threadId ? threads[p.threadId] : undefined;
      const atTable =
        state === 'idle' ||
        state === 'talking' ||
        (state === 'waiting' && runThread?.kind === 'main');
      let target: Anchor;
      let pose: Pose;
      if (state === 'asleep') {
        target = zone.beds[k % zone.beds.length]!;
        pose = 'sleep';
      } else if (atTable) {
        target = nextSeat();
        pose = target.name.startsWith('stand') ? 'stand' : 'sit';
      } else {
        target = zone.desks[k % zone.desks.length]!;
        pose = 'work';
      }
      const stream = Object.values(streams).find((s) => s.agentId === agentId);
      const template = templates.find((t) => t.id === agent.template);
      let bubble: string | null = null;
      if (state === 'talking' || state === 'working') {
        bubble = stream?.text ? tail(stream.text) : (p?.activity ?? 'thinking…');
      }
      out.push({
        id: agentId,
        kind: 'agent',
        name: agent.name,
        color: template?.color ?? '#888888',
        prop: template?.prop ?? null,
        target,
        pose,
        bubble,
        alert:
          state === 'waiting'
            ? 'needs approval'
            : Object.values(delegations).some(
                  (d) => d.childAgentId === agentId && d.status === 'pending_acceptance',
                )
              ? 'assignment waiting'
              : null,
        fill: p?.contextFill ?? null,
        dim: false,
        selected: selected === agentId,
        queued: p?.queued ?? 0,
        onClick: () => select(agentId),
      });
    }

    const owners = layout.zones.map((_, i) => {
      const userId = humans[i];
      const u = userId ? users[userId] : undefined;
      return u ? { name: u.displayName, color: personColor(u.handle) } : null;
    });
    const present = new Set(out.map((c) => c.id));
    const links: [string, string][] = Object.values(delegations)
      .filter(
        (d) =>
          d.kind === 'consult' &&
          (d.status === 'queued' || d.status === 'running') &&
          d.parentAgentId,
      )
      .map((d) => [d.parentAgentId!, d.childAgentId] as [string, string])
      .filter(([a, b]) => present.has(a) && present.has(b));
    return { cast: out, owners, links };
  }, [
    room,
    users,
    agents,
    templates,
    threads,
    agentPresence,
    humanPresence,
    streams,
    selected,
    select,
    layout,
  ]);
}
