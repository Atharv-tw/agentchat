import { useStore } from '../store';
import { useCast } from './cast';
import type { Layout } from './layout';

const SIZE = 30;

/**
 * The same world seen from straight above, drawn in SVG. Used where WebGL is missing (and on
 * request), and it shows exactly the same places as the 3D world.
 */
export function Map2D({ layout }: { layout: Layout }) {
  const room = useStore((s) => s.room)!;
  const threads = useStore((s) => s.threads);
  const select = useStore((s) => s.selectAgent);
  const setActiveThread = useStore((s) => s.setActiveThread);
  const { cast, owners, links } = useCast(layout);
  const where = new Map(cast.map((c) => [c.id, c.target.position]));
  const main = Object.values(threads).find((t) => t.roomId === room.id && t.kind === 'main');

  return (
    <svg
      className="map2d"
      viewBox={`${-SIZE / 2} ${-SIZE / 2} ${SIZE} ${SIZE}`}
      role="img"
      aria-label="Map of the room"
      onClick={() => select(null)}
    >
      <rect x={-SIZE / 2} y={-SIZE / 2} width={SIZE} height={SIZE} className="m-floor" />
      {layout.zones.map((z, i) => {
        const owner = owners[i];
        return (
          <g key={z.id}>
            <rect
              x={z.center[0] - 4.2}
              y={z.center[2] - 3.1}
              width={8.4}
              height={6.2}
              rx={0.4}
              className="m-zone"
              style={
                owner ? { fill: owner.color, fillOpacity: 0.16, stroke: owner.color } : undefined
              }
            />
            {owner && (
              <text
                x={z.center[0]}
                y={z.center[2] + (z.center[2] > 0 ? -3.5 : 3.9)}
                className="m-zone-label"
                style={{ fill: owner.color }}
              >
                {owner.name}’s corner
              </text>
            )}
            {[...z.desks, z.humanDesk].map((d) => (
              <rect
                key={d.name}
                x={d.position[0] + Math.sin(d.facing) * 0.55 - 0.6}
                y={d.position[2] + Math.cos(d.facing) * 0.55 - 0.3}
                width={1.2}
                height={0.6}
                rx={0.08}
                className="m-desk"
              />
            ))}
            {[...z.beds, z.humanBed].map((b) => (
              <rect
                key={b.name}
                x={b.position[0] - 0.47}
                y={b.position[2] - 0.95}
                width={0.95}
                height={1.9}
                rx={0.15}
                className="m-bed"
              />
            ))}
          </g>
        );
      })}
      <circle
        r={layout.tableRadius}
        className="m-table"
        onClick={(e) => {
          e.stopPropagation();
          if (main) setActiveThread(main.id);
        }}
      />
      {layout.seats.map((s) => (
        <circle key={s.name} cx={s.position[0]} cy={s.position[2]} r={0.26} className="m-seat" />
      ))}
      {links.map(([a, b]) => {
        const pa = where.get(a);
        const pb = where.get(b);
        return pa && pb ? (
          <line key={`${a}-${b}`} x1={pa[0]} y1={pa[2]} x2={pb[0]} y2={pb[2]} className="m-link" />
        ) : null;
      })}
      {cast.map((c) => (
        <g
          key={c.id}
          className={`m-char ${c.dim ? 'dim' : ''} ${c.onClick ? 'clickable' : ''}`}
          style={{ transform: `translate(${c.target.position[0]}px, ${c.target.position[2]}px)` }}
          onClick={(e) => {
            if (!c.onClick) return;
            e.stopPropagation();
            c.onClick();
          }}
        >
          {c.selected && <circle r={0.62} className="m-selected" />}
          {c.fill !== null && c.pose !== 'sleep' && (
            <circle
              r={0.5}
              className="m-fill"
              pathLength={100}
              strokeDasharray={`${Math.max(3, c.fill * 100)} 100`}
              style={{ stroke: c.fill > 0.7 ? '#d14343' : c.fill > 0.45 ? '#c98a12' : '#2f9e6e' }}
            />
          )}
          {c.kind === 'agent' ? (
            <rect
              x={-0.36}
              y={-0.36}
              width={0.72}
              height={0.72}
              rx={0.2}
              style={{ fill: c.color }}
            />
          ) : (
            <circle r={0.38} style={{ fill: c.color }} />
          )}
          <text y={1.0} className="m-name">
            {c.kind === 'agent' ? `@${c.name}` : c.name}
          </text>
          {c.alert && (
            <text y={-0.7} className="m-alert">
              {c.alert}
            </text>
          )}
          {!c.alert && c.bubble && c.pose !== 'sleep' && (
            <text y={-0.7} className="m-bubble">
              {c.bubble.length > 40 ? `${c.bubble.slice(0, 40)}…` : c.bubble}
            </text>
          )}
          {c.pose === 'sleep' && (
            <text y={-0.6} className="m-zzz">
              z z z
            </text>
          )}
        </g>
      ))}
    </svg>
  );
}
