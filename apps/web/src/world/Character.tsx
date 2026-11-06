import { RoundedBox } from '@react-three/drei';
import { type ThreeEvent, useFrame } from '@react-three/fiber';
import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { type Anchor, findPath, type Layout } from './layout';
import { ModelBody } from './models';

export type Pose = 'sit' | 'work' | 'sleep' | 'stand';

export type CharacterProps = {
  id: string;
  kind: 'agent' | 'human';
  name: string;
  color: string;
  prop: string | null;
  target: Anchor;
  pose: Pose;
  bubble: string | null;
  /** A flag over its head: something waits for its owner. */
  alert: string | null;
  fill: number | null;
  dim: boolean;
  selected: boolean;
  queued: number;
  layout: Layout;
  onClick?: () => void;
};

/** Where each character's name tag should float, in world space, updated every frame. */
export type TagAnchors = Map<string, THREE.Vector3>;

const SPEED = 3.2;

function lerpAngle(a: number, b: number, t: number): number {
  const d = Math.atan2(Math.sin(b - a), Math.cos(b - a));
  return a + d * t;
}

/** A tiny prop per agent category, so a planner and a bug hunter look different at a glance. */
function Prop({ kind, color }: { kind: string; color: string }) {
  const dark = '#2b2b33';
  switch (kind) {
    case 'clipboard':
      return (
        <group position={[0.34, 0.72, 0.18]} rotation={[-0.5, 0, 0.1]}>
          <mesh castShadow>
            <boxGeometry args={[0.26, 0.34, 0.03]} />
            <meshStandardMaterial color="#c89a5b" />
          </mesh>
          <mesh position={[0, -0.02, 0.02]}>
            <boxGeometry args={[0.2, 0.24, 0.01]} />
            <meshStandardMaterial color="#ffffff" />
          </mesh>
        </group>
      );
    case 'book':
      return (
        <mesh position={[0.34, 0.72, 0.18]} rotation={[-0.4, 0.3, 0]} castShadow>
          <boxGeometry args={[0.26, 0.32, 0.08]} />
          <meshStandardMaterial color={color} />
        </mesh>
      );
    case 'headset':
      return (
        <mesh position={[0, 1.17, 0]} rotation={[0, 0, 0]}>
          <torusGeometry args={[0.29, 0.035, 8, 24, Math.PI]} />
          <meshStandardMaterial color={dark} />
        </mesh>
      );
    case 'magnifier':
      return (
        <group position={[0.36, 0.86, 0.18]} rotation={[0, 0, -0.5]}>
          <mesh>
            <torusGeometry args={[0.11, 0.025, 8, 20]} />
            <meshStandardMaterial color={dark} />
          </mesh>
          <mesh position={[0, -0.2, 0]}>
            <cylinderGeometry args={[0.025, 0.025, 0.2, 8]} />
            <meshStandardMaterial color={dark} />
          </mesh>
        </group>
      );
    case 'shield':
      return (
        <mesh position={[0.36, 0.7, 0.12]} rotation={[Math.PI / 2, 0, 0.2]} castShadow>
          <cylinderGeometry args={[0.2, 0.2, 0.05, 6]} />
          <meshStandardMaterial color={color} metalness={0.4} roughness={0.4} />
        </mesh>
      );
    case 'scales':
      return (
        <group position={[0.36, 0.8, 0.14]}>
          <mesh>
            <boxGeometry args={[0.34, 0.025, 0.025]} />
            <meshStandardMaterial color="#c9a227" />
          </mesh>
          {[-0.15, 0.15].map((x) => (
            <mesh key={x} position={[x, -0.08, 0]}>
              <cylinderGeometry args={[0.07, 0.07, 0.015, 12]} />
              <meshStandardMaterial color="#c9a227" />
            </mesh>
          ))}
        </group>
      );
    case 'mug':
      return (
        <mesh position={[0.34, 0.7, 0.16]} castShadow>
          <cylinderGeometry args={[0.08, 0.07, 0.16, 12]} />
          <meshStandardMaterial color={color} />
        </mesh>
      );
    default:
      return null;
  }
}

function ContextRing({ fill }: { fill: number }) {
  const color = fill > 0.7 ? '#d14343' : fill > 0.45 ? '#c98a12' : '#2f9e6e';
  return (
    <group rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.03, 0]}>
      <mesh>
        <ringGeometry args={[0.42, 0.48, 40]} />
        <meshBasicMaterial color="#000000" transparent opacity={0.15} />
      </mesh>
      <mesh rotation={[0, 0, Math.PI / 2]}>
        <ringGeometry args={[0.42, 0.48, 40, 1, 0, Math.max(0.05, fill) * Math.PI * 2]} />
        <meshBasicMaterial color={color} />
      </mesh>
    </group>
  );
}

export function Character(p: CharacterProps & { tags: TagAnchors; model?: GLTF | null }) {
  const outer = useRef<THREE.Group>(null);
  const body = useRef<THREE.Group>(null);
  const pos = useRef(new THREE.Vector3(...p.target.position));
  const path = useRef<THREE.Vector3[]>([]);
  const heading = useRef(p.target.facing);
  const [walking, setWalking] = useState(false);
  const phase = useMemo(() => Math.random() * Math.PI * 2, []);
  const [tx, , tz] = p.target.position;

  // A new place to be: walk there along the waypoints instead of jumping.
  useEffect(() => {
    const goal = new THREE.Vector3(tx, 0, tz);
    if (pos.current.distanceTo(goal) < 0.05) return;
    const points = findPath(p.layout, [pos.current.x, 0, pos.current.z], [tx, 0, tz]);
    path.current = points.slice(1).map((v) => new THREE.Vector3(...v));
    setWalking(true);
  }, [tx, tz, p.layout]);

  useFrame((state, delta) => {
    const g = outer.current;
    const b = body.current;
    if (!g || !b) return;
    const t = state.clock.elapsedTime + phase;
    const dt = Math.min(delta, 0.05);
    if (path.current.length > 0) {
      const next = path.current[0]!;
      const d = next.clone().sub(pos.current);
      d.y = 0;
      const step = SPEED * dt;
      if (d.length() <= step) {
        pos.current.copy(next);
        path.current.shift();
        if (path.current.length === 0) setWalking(false);
      } else {
        d.normalize();
        pos.current.addScaledVector(d, step);
        heading.current = Math.atan2(d.x, d.z);
      }
      g.rotation.y = lerpAngle(g.rotation.y, heading.current, 0.25);
      if (p.model) b.position.set(0, 0, 0);
      else b.position.set(0, Math.abs(Math.sin(t * 9)) * 0.09, 0);
      b.rotation.set(0, 0, Math.sin(t * 9) * 0.05);
    } else {
      g.rotation.y = lerpAngle(g.rotation.y, p.target.facing, 0.12);
      if (p.model) {
        // The model's own clips do the sitting, typing and sleeping.
        b.position.set(0, 0, 0);
        b.rotation.set(0, 0, 0);
      } else if (p.pose === 'sleep') {
        b.position.set(0, 0.45, 0.62);
        b.rotation.set(Math.PI / 2, 0, 0);
        b.scale.setScalar(1 + Math.sin(t * 1.2) * 0.015);
      } else if (p.pose === 'work') {
        b.position.set(0, -0.2 + Math.abs(Math.sin(t * 7)) * 0.02, 0);
        b.rotation.set(0.14, 0, 0);
        b.scale.setScalar(1);
      } else if (p.pose === 'sit') {
        b.position.set(0, -0.2 + Math.sin(t * 1.6) * 0.012, 0);
        b.rotation.set(0, 0, 0);
        b.scale.setScalar(1);
      } else {
        b.position.set(0, Math.sin(t * 2) * 0.01, 0);
        b.rotation.set(0, 0, 0);
        b.scale.setScalar(1);
      }
    }
    g.position.copy(pos.current);
    const lying = p.pose === 'sleep' && path.current.length === 0;
    const anchor = p.tags.get(p.id) ?? new THREE.Vector3();
    anchor.set(
      pos.current.x,
      (lying ? 1.25 : p.kind === 'human' ? 2.15 : 2.05) * 1.35,
      pos.current.z,
    );
    p.tags.set(p.id, anchor);
  });

  useEffect(() => () => void p.tags.delete(p.id), [p.id, p.tags]);

  const asleep = p.pose === 'sleep' && !walking;
  const clickable = Boolean(p.onClick);
  const events = clickable
    ? {
        onClick: (e: ThreeEvent<MouseEvent>) => {
          e.stopPropagation();
          p.onClick?.();
        },
        onPointerOver: (e: ThreeEvent<PointerEvent>) => {
          e.stopPropagation();
          document.body.style.cursor = 'pointer';
        },
        onPointerOut: () => {
          document.body.style.cursor = '';
        },
      }
    : {};
  const opacity = p.dim ? 0.45 : 1;

  return (
    <group ref={outer} scale={1.35} {...events}>
      {p.selected && (
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.025, 0]}>
          <ringGeometry args={[0.52, 0.6, 40]} />
          <meshBasicMaterial color="#8b7cf6" />
        </mesh>
      )}
      {p.fill !== null && !asleep && <ContextRing fill={p.fill} />}
      <group ref={body}>
        {p.model ? (
          <ModelBody
            gltf={p.model}
            color={p.color}
            pose={p.pose}
            walking={walking}
            dim={p.dim}
            kind={p.kind}
          />
        ) : (
          <>
            <mesh position={[0, 0.56, 0]} castShadow>
              <capsuleGeometry args={[0.26, p.kind === 'human' ? 0.5 : 0.4, 6, 14]} />
              <meshStandardMaterial color={p.color} transparent={p.dim} opacity={opacity} />
            </mesh>
            {p.kind === 'agent' ? (
              <group position={[0, 1.15, 0]}>
                <RoundedBox args={[0.52, 0.42, 0.44]} radius={0.12} smoothness={4} castShadow>
                  <meshStandardMaterial color="#f4f2f8" transparent={p.dim} opacity={opacity} />
                </RoundedBox>
                <mesh position={[0, 0, 0.215]}>
                  <planeGeometry args={[0.4, 0.26]} />
                  <meshStandardMaterial color="#1c1d26" />
                </mesh>
                {[-0.09, 0.09].map((x) => (
                  <mesh key={x} position={[x, asleep ? -0.01 : 0.01, 0.222]}>
                    {asleep ? (
                      <boxGeometry args={[0.07, 0.012, 0.01]} />
                    ) : (
                      <sphereGeometry args={[0.035, 10, 10]} />
                    )}
                    <meshStandardMaterial
                      color={p.color}
                      emissive={p.color}
                      emissiveIntensity={1.4}
                    />
                  </mesh>
                ))}
                <mesh position={[0, 0.27, 0]}>
                  <cylinderGeometry args={[0.012, 0.012, 0.14, 6]} />
                  <meshStandardMaterial color="#8a8798" />
                </mesh>
                <mesh position={[0, 0.35, 0]}>
                  <sphereGeometry args={[0.04, 10, 10]} />
                  <meshStandardMaterial
                    color={p.color}
                    emissive={p.color}
                    emissiveIntensity={0.8}
                  />
                </mesh>
              </group>
            ) : (
              <group position={[0, 1.28, 0]}>
                <mesh castShadow>
                  <sphereGeometry args={[0.24, 20, 20]} />
                  <meshStandardMaterial color="#f1d3b8" transparent={p.dim} opacity={opacity} />
                </mesh>
                <mesh position={[0, 0.08, -0.03]} rotation={[-0.3, 0, 0]}>
                  <sphereGeometry args={[0.25, 20, 12, 0, Math.PI * 2, 0, Math.PI / 2]} />
                  <meshStandardMaterial color="#3b2f2a" />
                </mesh>
              </group>
            )}
          </>
        )}
        {p.prop && <Prop kind={p.prop} color={p.color} />}
      </group>
    </group>
  );
}
