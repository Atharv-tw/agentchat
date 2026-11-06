/**
 * Writes the generated world's markers to assets/blender/markers.json, for make_markers.py to turn
 * into Blender empties. Positions are three.js / glTF space (Y up). Run: pnpm markers
 */
import { writeFileSync } from 'node:fs';
import { defaultLayout } from '../apps/web/src/world/layout';

const l = defaultLayout();
const markers: { name: string; position: number[]; facing: number; links?: string[] }[] = [];
for (const s of l.seats) markers.push({ name: s.name, position: s.position, facing: s.facing });
for (const z of l.zones) {
  for (const a of [...z.desks, ...z.beds, z.humanDesk, z.humanBed, z.board]) {
    markers.push({ name: a.name, position: a.position, facing: a.facing });
  }
  markers.push({ name: `zone${z.id}_center`, position: z.center, facing: 0 });
}
const links = new Map<string, string[]>();
for (const [a, b] of l.edges) links.set(a, [...(links.get(a) ?? []), b]);
for (const [name, p] of Object.entries(l.waypoints))
  markers.push({ name, position: p, facing: 0, links: links.get(name) ?? [] });
markers.push({ name: 'table', position: [0, 0, 0], facing: 0 });

const out = new URL('../assets/blender/markers.json', import.meta.url);
writeFileSync(out, `${JSON.stringify({ tableRadius: l.tableRadius, markers }, null, 1)}\n`);
console.log(`wrote ${markers.length} markers to assets/blender/markers.json`);
