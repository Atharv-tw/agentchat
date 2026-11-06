import type { ThreeEvent } from '@react-three/fiber';
import { useEffect, useMemo } from 'react';
import * as THREE from 'three';
import type { Anchor, Layout, Zone } from './layout';

export type Palette = {
  bg: string;
  floor: string;
  wall: string;
  wood: string;
  woodDark: string;
  fabric: string;
  pillow: string;
  metal: string;
  screen: string;
};

export const LIGHT: Palette = {
  bg: '#e9e3d6',
  floor: '#d8cdb9',
  wall: '#c9bda6',
  wood: '#b98a5e',
  woodDark: '#8a6240',
  fabric: '#efe7da',
  pillow: '#ffffff',
  metal: '#5d5a66',
  screen: '#1f2430',
};

export const DARK: Palette = {
  bg: '#16161c',
  floor: '#26252e',
  wall: '#2f2e39',
  wood: '#7a5a3f',
  woodDark: '#5a4230',
  fabric: '#3a3946',
  pillow: '#cfcbd8',
  metal: '#8b889a',
  screen: '#0d1018',
};

const pointer = {
  onPointerOver: (e: ThreeEvent<PointerEvent>) => {
    e.stopPropagation();
    document.body.style.cursor = 'pointer';
  },
  onPointerOut: () => {
    document.body.style.cursor = '';
  },
};

/** Text painted on the floor. Unlike an HTML tag it needs no React portal and scales with zoom. */
export function FloorLabel({
  text,
  color,
  position,
}: {
  text: string;
  color: string;
  position: [number, number, number];
}) {
  const texture = useMemo(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1024;
    canvas.height = 160;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.font = '700 76px system-ui, -apple-system, Segoe UI, sans-serif';
      ctx.fillStyle = color;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, 512, 84);
    }
    const t = new THREE.CanvasTexture(canvas);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    return t;
  }, [text, color]);
  useEffect(() => () => texture.dispose(), [texture]);
  // Lying flat along the corner's edge nearest the table, reading upright from the camera.
  return (
    <mesh position={position} rotation={[-Math.PI / 2, 0, 0]}>
      <planeGeometry args={[5.2, 0.81]} />
      <meshBasicMaterial map={texture} transparent depthWrite={false} />
    </mesh>
  );
}

function Desk({ anchor, pal, big = false }: { anchor: Anchor; pal: Palette; big?: boolean }) {
  const w = big ? 1.8 : 1.2;
  // The desk sits in front of where the character sits, in the direction it faces.
  const dx = Math.sin(anchor.facing) * 0.55;
  const dz = Math.cos(anchor.facing) * 0.55;
  return (
    <group position={anchor.position}>
      <group position={[dx, 0, dz]} rotation={[0, anchor.facing, 0]}>
        <mesh position={[0, 0.72, 0]} castShadow receiveShadow>
          <boxGeometry args={[w, 0.06, 0.6]} />
          <meshStandardMaterial color={pal.wood} />
        </mesh>
        {[-1, 1].map((s) => (
          <mesh key={s} position={[(s * (w - 0.1)) / 2, 0.36, 0]} castShadow>
            <boxGeometry args={[0.06, 0.72, 0.5]} />
            <meshStandardMaterial color={pal.woodDark} />
          </mesh>
        ))}
        <mesh position={[0, 1.02, 0.18]} castShadow>
          <boxGeometry args={[0.55, 0.36, 0.04]} />
          <meshStandardMaterial color={pal.screen} emissive="#3a5bd0" emissiveIntensity={0.25} />
        </mesh>
      </group>
      <mesh position={[0, 0.25, 0]} castShadow>
        <boxGeometry args={[0.42, 0.06, 0.42]} />
        <meshStandardMaterial color={pal.metal} />
      </mesh>
    </group>
  );
}

function Bed({ anchor, pal, color }: { anchor: Anchor; pal: Palette; color: string }) {
  return (
    <group position={anchor.position} rotation={[0, anchor.facing, 0]}>
      <mesh position={[0, 0.18, 0]} castShadow receiveShadow>
        <boxGeometry args={[0.95, 0.36, 1.9]} />
        <meshStandardMaterial color={pal.fabric} />
      </mesh>
      <mesh position={[0, 0.37, -0.25]} receiveShadow>
        <boxGeometry args={[0.97, 0.04, 1.2]} />
        <meshStandardMaterial color={color} />
      </mesh>
      <mesh position={[0, 0.42, 0.7]} castShadow>
        <boxGeometry args={[0.6, 0.12, 0.32]} />
        <meshStandardMaterial color={pal.pillow} />
      </mesh>
    </group>
  );
}

function ZoneFurniture({
  zone,
  pal,
  owner,
}: {
  zone: Zone;
  pal: Palette;
  owner: { name: string; color: string } | null;
}) {
  const color = owner?.color ?? pal.fabric;
  return (
    <group>
      <mesh
        position={[zone.center[0], 0.011, zone.center[2]]}
        rotation={[-Math.PI / 2, 0, 0]}
        receiveShadow
      >
        <planeGeometry args={[8.4, 6.2]} />
        <meshStandardMaterial color={color} transparent opacity={owner ? 0.22 : 0.08} />
      </mesh>
      {zone.desks.map((d) => (
        <Desk key={d.name} anchor={d} pal={pal} />
      ))}
      {zone.beds.map((b) => (
        <Bed key={b.name} anchor={b} pal={pal} color={color} />
      ))}
      <Desk anchor={zone.humanDesk} pal={pal} big />
      <Bed anchor={zone.humanBed} pal={pal} color={color} />
      <group position={zone.board.position} rotation={[0, zone.board.facing, 0]}>
        <mesh position={[0, 1.0, 0]} castShadow>
          <boxGeometry args={[1.4, 0.9, 0.06]} />
          <meshStandardMaterial color={pal.fabric} />
        </mesh>
        <mesh position={[0, 0.5, 0]}>
          <boxGeometry args={[0.06, 1.0, 0.06]} />
          <meshStandardMaterial color={pal.woodDark} />
        </mesh>
      </group>
      {owner && (
        <FloorLabel
          text={`${owner.name}’s corner`}
          color={owner.color}
          position={[zone.center[0], 0.02, zone.center[2] + (zone.center[2] > 0 ? -3.55 : 3.55)]}
        />
      )}
    </group>
  );
}

export function Room({
  layout,
  pal,
  owners,
  onTable,
}: {
  layout: Layout;
  pal: Palette;
  owners: ({ name: string; color: string } | null)[];
  onTable: () => void;
}) {
  return (
    <group>
      <mesh rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
        <planeGeometry args={[30, 30]} />
        <meshStandardMaterial color={pal.floor} />
      </mesh>
      {[
        [0, -15, 30, 0.3],
        [-15, 0, 0.3, 30],
      ].map(([x, z, w, d]) => (
        <mesh key={`${x}-${z}`} position={[x!, 0.6, z!]} castShadow receiveShadow>
          <boxGeometry args={[w!, 1.2, d!]} />
          <meshStandardMaterial color={pal.wall} />
        </mesh>
      ))}
      <group
        onClick={(e) => {
          e.stopPropagation();
          onTable();
        }}
        {...pointer}
      >
        <mesh position={[0, 0.78, 0]} castShadow receiveShadow>
          <cylinderGeometry args={[layout.tableRadius, layout.tableRadius, 0.1, 48]} />
          <meshStandardMaterial color={pal.wood} />
        </mesh>
        <mesh position={[0, 0.38, 0]} castShadow>
          <cylinderGeometry args={[0.35, 0.6, 0.76, 24]} />
          <meshStandardMaterial color={pal.woodDark} />
        </mesh>
      </group>
      {layout.seats.map((s) => (
        <mesh key={s.name} position={[s.position[0], 0.22, s.position[2]]} castShadow receiveShadow>
          <cylinderGeometry args={[0.26, 0.22, 0.44, 16]} />
          <meshStandardMaterial color={pal.metal} />
        </mesh>
      ))}
      {layout.zones.map((z, i) => (
        <ZoneFurniture key={z.id} zone={z} pal={pal} owner={owners[i] ?? null} />
      ))}
    </group>
  );
}
