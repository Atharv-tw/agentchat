import { describe, expect, it } from 'vitest';
import { layoutFromNodes, type SceneNode } from './anchors';
import { defaultLayout, findPath } from './layout';

/** The generated layout written out as Blender markers, so both paths are checked against each other. */
function asNodes(): SceneNode[] {
  const l = defaultLayout();
  const nodes: SceneNode[] = [];
  const add = (name: string, position: [number, number, number], facing = 0, userData = {}) =>
    nodes.push({ name, position, facing, userData });
  for (const s of l.seats) add(s.name, s.position, s.facing);
  for (const z of l.zones) {
    for (const a of [...z.desks, ...z.beds, z.humanDesk, z.humanBed, z.board])
      add(a.name, a.position, a.facing);
  }
  const links = new Map<string, string[]>();
  for (const [a, b] of l.edges) links.set(a, [...(links.get(a) ?? []), b]);
  for (const [name, p] of Object.entries(l.waypoints))
    add(name, p, 0, { links: (links.get(name) ?? []).join(',') });
  add('table', [0, 0, 0], 0, { radius: 2.3 });
  return nodes;
}

describe('layoutFromNodes', () => {
  it('rebuilds the same world from named markers', () => {
    const r = layoutFromNodes(asNodes());
    if (!('layout' in r)) throw new Error(r.problems.join('; '));
    const want = defaultLayout();
    expect(r.layout.seats.map((s) => s.name)).toEqual(want.seats.map((s) => s.name));
    expect(r.layout.zones.map((z) => z.id)).toEqual(['A', 'B', 'C', 'D']);
    expect(r.layout.zones[0]!.desks).toHaveLength(4);
    expect(r.layout.edges).toHaveLength(want.edges.length);
    // Walking still works on the rebuilt graph.
    const path = findPath(r.layout, [0, 0, 3], r.layout.zones[0]!.desks[0]!.position);
    expect(path.length).toBeGreaterThan(2);
  });

  it('says what is missing instead of guessing', () => {
    const r = layoutFromNodes([
      { name: 'seat_01', position: [0, 0, 3], facing: 0, userData: {} },
      { name: 'zoneA_desk_01', position: [5, 0, 5], facing: 0, userData: {} },
      { name: 'wp_a', position: [0, 0, 0], facing: 0, userData: { links: 'wp_missing' } },
    ]);
    expect('problems' in r && r.problems).toEqual([
      'Zone A needs zoneA_desk_01…, zoneA_bed_01…, zoneA_human_desk and zoneA_human_bed.',
      'No complete zone (zoneA_…).',
      'wp_a links to wp_missing, which does not exist.',
      'Add wp_* waypoints with a "links" custom property.',
    ]);
  });
});
