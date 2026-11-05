/**
 * Where things are in the world. Every spot has the same name it will have as a marker (an empty)
 * in the Blender scene, so swapping this generated layout for `office.glb` changes no other code:
 * `seat_01..12`, `zoneA_desk_01..04`, `zoneA_bed_01..04`, `zoneA_human_desk`, `zoneA_human_bed`,
 * `zoneA_board`, and `wp_*` waypoints.
 */

export type Vec3 = [number, number, number];

export type Anchor = {
  name: string;
  position: Vec3;
  /** Which way a character faces when it gets there (radians around Y). */
  facing: number;
};

export type Zone = {
  id: string;
  center: Vec3;
  desks: Anchor[];
  beds: Anchor[];
  humanDesk: Anchor;
  humanBed: Anchor;
  board: Anchor;
};

export type Layout = {
  tableRadius: number;
  seats: Anchor[];
  zones: Zone[];
  waypoints: Record<string, Vec3>;
  edges: [string, string][];
};

const pad = (n: number) => String(n).padStart(2, '0');
const faceToward = (from: Vec3, to: Vec3) => Math.atan2(to[0] - from[0], to[2] - from[2]);

export function defaultLayout(): Layout {
  const tableRadius = 2.3;
  const seats: Anchor[] = Array.from({ length: 12 }, (_, i) => {
    const a = (i / 12) * Math.PI * 2;
    const position: Vec3 = [Math.sin(a) * 3.15, 0, Math.cos(a) * 3.15];
    return { name: `seat_${pad(i + 1)}`, position, facing: faceToward(position, [0, 0, 0]) };
  });

  const corners: [string, number, number][] = [
    ['A', -1, -1],
    ['B', 1, -1],
    ['C', -1, 1],
    ['D', 1, 1],
  ];
  const zones: Zone[] = corners.map(([id, sx, sz]) => {
    const cx = sx * 8.5;
    const cz = sz * 8.5;
    const desks: Anchor[] = [0, 1, 2, 3].map((i) => {
      // A row of desks along the outer wall; the chair side faces the wall.
      const position: Vec3 = [cx + (i - 1.5) * 1.6, 0, cz + sz * 1.5];
      return { name: `zone${id}_desk_${pad(i + 1)}`, position, facing: sz > 0 ? 0 : Math.PI };
    });
    const beds: Anchor[] = [0, 1, 2, 3].map((i) => {
      const position: Vec3 = [cx + (i - 1.5) * 1.6, 0, cz - sz * 1.9];
      return { name: `zone${id}_bed_${pad(i + 1)}`, position, facing: sz > 0 ? 0 : Math.PI };
    });
    const humanDesk: Anchor = {
      name: `zone${id}_human_desk`,
      position: [cx + sx * 3.4, 0, cz + sz * 0.2],
      facing: sx > 0 ? Math.PI / 2 : -Math.PI / 2,
    };
    const humanBed: Anchor = {
      name: `zone${id}_human_bed`,
      position: [cx + sx * 3.4, 0, cz - sz * 1.9],
      facing: sz > 0 ? 0 : Math.PI,
    };
    const board: Anchor = {
      name: `zone${id}_board`,
      position: [cx - sx * 3.2, 0, cz + sz * 0.4],
      facing: faceToward([cx - sx * 3.2, 0, cz], [cx, 0, cz]),
    };
    return { id, center: [cx, 0, cz], desks, beds, humanDesk, humanBed, board };
  });

  // A ring path around the table, spokes out to each zone, and a point inside every zone.
  const waypoints: Record<string, Vec3> = {};
  const edges: [string, string][] = [];
  const ring = 8;
  for (let i = 0; i < ring; i++) {
    const a = (i / ring) * Math.PI * 2 + Math.PI / 8;
    waypoints[`wp_ring_${i}`] = [Math.sin(a) * 4.7, 0, Math.cos(a) * 4.7];
    edges.push([`wp_ring_${i}`, `wp_ring_${(i + 1) % ring}`]);
  }
  for (const zone of zones) {
    const [cx, , cz] = zone.center;
    const entry = `wp_zone${zone.id}_entry`;
    const inside = `wp_zone${zone.id}_in`;
    waypoints[entry] = [cx * 0.62, 0, cz * 0.62];
    waypoints[inside] = [cx, 0, cz];
    const nearest = nearestNode(waypoints, waypoints[entry]!, (n) => n.startsWith('wp_ring_'));
    edges.push([entry, nearest], [entry, inside]);
  }
  return { tableRadius, seats, zones, waypoints, edges };
}

function dist(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[2] - b[2]);
}

function nearestNode(
  waypoints: Record<string, Vec3>,
  p: Vec3,
  filter: (name: string) => boolean = () => true,
): string {
  let best = '';
  let bestD = Number.POSITIVE_INFINITY;
  for (const [name, w] of Object.entries(waypoints)) {
    if (!filter(name)) continue;
    const d = dist(w, p);
    if (d < bestD) {
      bestD = d;
      best = name;
    }
  }
  return best;
}

/** A walking path from `from` to `to` over the waypoint graph (A*), ends included. */
export function findPath(layout: Layout, from: Vec3, to: Vec3): Vec3[] {
  if (dist(from, to) < 2.5) return [from, to];
  const start = nearestNode(layout.waypoints, from);
  const goal = nearestNode(layout.waypoints, to);
  const neighbours = new Map<string, string[]>();
  for (const [a, b] of layout.edges) {
    neighbours.set(a, [...(neighbours.get(a) ?? []), b]);
    neighbours.set(b, [...(neighbours.get(b) ?? []), a]);
  }
  const w = layout.waypoints;
  const open = new Set([start]);
  const came = new Map<string, string>();
  const g = new Map([[start, 0]]);
  const f = new Map([[start, dist(w[start]!, w[goal]!)]]);
  while (open.size > 0) {
    let current = '';
    let lowest = Number.POSITIVE_INFINITY;
    for (const n of open) {
      const score = f.get(n) ?? Number.POSITIVE_INFINITY;
      if (score < lowest) {
        lowest = score;
        current = n;
      }
    }
    if (current === goal) {
      const nodes = [current];
      while (came.has(nodes[0]!)) nodes.unshift(came.get(nodes[0]!)!);
      return [from, ...nodes.map((n) => w[n]!), to];
    }
    open.delete(current);
    for (const next of neighbours.get(current) ?? []) {
      const tentative = (g.get(current) ?? 0) + dist(w[current]!, w[next]!);
      if (tentative < (g.get(next) ?? Number.POSITIVE_INFINITY)) {
        came.set(next, current);
        g.set(next, tentative);
        f.set(next, tentative + dist(w[next]!, w[goal]!));
        open.add(next);
      }
    }
  }
  return [from, to];
}
