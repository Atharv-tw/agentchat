import type { Anchor, Layout, Vec3, Zone } from './layout';

/** A named node from the Blender scene: an empty (marker) with its place, facing and custom properties. */
export type SceneNode = {
  name: string;
  position: Vec3;
  /** Rotation around the vertical axis, in radians. */
  facing: number;
  userData: Record<string, unknown>;
};

const SEAT = /^seat_(\d+)$/;
const ZONE = /^zone([A-Z])_(desk|bed)_(\d+)$/;
const ZONE_ONE = /^zone([A-Z])_(human_desk|human_bed|board|center)$/;
const WAYPOINT = /^wp_[a-z0-9_]+$/i;

/**
 * Builds the world layout from the markers in `office.glb`. Names are the contract with Blender
 * (see assets/blender/README.md). Waypoint links come from a custom property `links` on each
 * `wp_*` empty: a comma-separated list of other waypoint names. Returns the problems instead when
 * something the world needs is missing.
 */
export function layoutFromNodes(nodes: SceneNode[]): { layout: Layout } | { problems: string[] } {
  const problems: string[] = [];
  const anchor = (n: SceneNode): Anchor => ({
    name: n.name,
    position: n.position,
    facing: n.facing,
  });
  const byNumber = (a: Anchor, b: Anchor) =>
    a.name.localeCompare(b.name, undefined, { numeric: true });

  const seats = nodes
    .filter((n) => SEAT.test(n.name))
    .map(anchor)
    .sort(byNumber);
  if (seats.length === 0) problems.push('No seat_01… markers around the table.');

  const zoneIds = [
    ...new Set(
      nodes.map((n) => ZONE.exec(n.name)?.[1] ?? ZONE_ONE.exec(n.name)?.[1]).filter(Boolean),
    ),
  ].sort() as string[];
  const zones: Zone[] = [];
  for (const id of zoneIds) {
    const of = (kind: string) =>
      nodes
        .filter((n) => ZONE.exec(n.name)?.[1] === id && ZONE.exec(n.name)?.[2] === kind)
        .map(anchor)
        .sort(byNumber);
    const one = (kind: string) => {
      const n = nodes.find((x) => x.name === `zone${id}_${kind}`);
      return n ? anchor(n) : null;
    };
    const desks = of('desk');
    const beds = of('bed');
    const humanDesk = one('human_desk');
    const humanBed = one('human_bed');
    const board = one('board');
    if (!desks.length || !beds.length || !humanDesk || !humanBed) {
      problems.push(
        `Zone ${id} needs zone${id}_desk_01…, zone${id}_bed_01…, zone${id}_human_desk and zone${id}_human_bed.`,
      );
      continue;
    }
    const spots = [...desks, ...beds, humanDesk, humanBed];
    const center: Vec3 = one('center')?.position ?? [
      spots.reduce((s, a) => s + a.position[0], 0) / spots.length,
      0,
      spots.reduce((s, a) => s + a.position[2], 0) / spots.length,
    ];
    zones.push({
      id,
      center,
      desks,
      beds,
      humanDesk,
      humanBed,
      board: board ?? { name: `zone${id}_board`, position: center, facing: 0 },
    });
  }
  if (zones.length === 0) problems.push('No complete zone (zoneA_…).');

  const waypoints: Record<string, Vec3> = {};
  const edges: [string, string][] = [];
  for (const n of nodes) if (WAYPOINT.test(n.name)) waypoints[n.name] = n.position;
  for (const n of nodes) {
    if (!WAYPOINT.test(n.name)) continue;
    const links =
      typeof n.userData.links === 'string'
        ? n.userData.links
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
    for (const other of links) {
      if (!(other in waypoints))
        problems.push(`${n.name} links to ${other}, which does not exist.`);
      else edges.push([n.name, other]);
    }
  }
  if (Object.keys(waypoints).length < 2 || edges.length === 0)
    problems.push('Add wp_* waypoints with a "links" custom property.');

  const table = nodes.find((n) => n.name === 'table');
  const tableRadius = typeof table?.userData.radius === 'number' ? table.userData.radius : 2.3;
  return problems.length
    ? { problems }
    : { layout: { tableRadius, seats, zones, waypoints, edges } };
}
