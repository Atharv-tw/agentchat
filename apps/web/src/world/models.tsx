import { useFrame } from '@react-three/fiber';
import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { type GLTF, GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { layoutFromNodes, type SceneNode } from './anchors';
import type { Pose } from './Character';
import type { Layout } from './layout';

export const OFFICE_URL = '/models/office.glb';
export const CHARACTER_URL = '/models/character.glb';

/** Whether a model file is there (Vite answers missing files with HTML, so check the type too). */
export function useAsset(url: string): boolean | null {
  const [found, setFound] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    fetch(url, { method: 'HEAD' })
      .then(
        (r) =>
          live && setFound(r.ok && !(r.headers.get('content-type') ?? '').includes('text/html')),
      )
      .catch(() => live && setFound(false));
    return () => {
      live = false;
    };
  }, [url]);
  return found;
}

/** The markers (empties) in a Blender scene, in world space. */
function sceneNodes(scene: THREE.Object3D): SceneNode[] {
  scene.updateMatrixWorld(true);
  const nodes: SceneNode[] = [];
  const p = new THREE.Vector3();
  const q = new THREE.Quaternion();
  const e = new THREE.Euler();
  scene.traverse((o) => {
    if (!/^(seat_|zone[A-Z]_|wp_|table$)/.test(o.name)) return;
    o.getWorldPosition(p);
    o.getWorldQuaternion(q);
    e.setFromQuaternion(q, 'YXZ');
    nodes.push({ name: o.name, position: [p.x, 0, p.z], facing: e.y, userData: o.userData ?? {} });
  });
  return nodes;
}

export type OfficeAsset = { scene: THREE.Object3D; layout: Layout | null; problems: string[] };

/** Loads a .glb once it is known to exist; null until then, or when it is absent or broken. */
function useGltf(url: string): GLTF | null {
  const present = useAsset(url);
  const [gltf, setGltf] = useState<GLTF | null>(null);
  useEffect(() => {
    if (!present) return;
    let live = true;
    new GLTFLoader()
      .loadAsync(url)
      .then((g) => live && setGltf(g))
      .catch((err) => console.warn(`[world] could not load ${url}`, err));
    return () => {
      live = false;
    };
  }, [url, present]);
  return gltf;
}

/** office.glb, if there is one: the scene to draw and the layout its markers describe. */
export function useOffice(): OfficeAsset | null {
  const gltf = useGltf(OFFICE_URL);
  return useMemo(() => {
    if (!gltf) return null;
    const result = layoutFromNodes(sceneNodes(gltf.scene));
    gltf.scene.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) {
        o.castShadow = true;
        o.receiveShadow = true;
      }
    });
    if ('problems' in result) console.warn('[world] office.glb markers:', result.problems);
    return 'layout' in result
      ? { scene: gltf.scene, layout: result.layout, problems: [] }
      : { scene: gltf.scene, layout: null, problems: result.problems };
  }, [gltf]);
}

const THEMED: Record<string, [light: string, dark: string]> = {
  theme_floor: ['#f7f7f7', '#0d0d0d'],
  theme_wall: ['#ffffff', '#161616'],
  theme_ground: ['#ffffff', '#000000'],
  theme_path: ['#ededed', '#1a1a1a'],
  theme_edge: ['#e9e9e9', '#151515'],
};
/** Light materials glow a little in light mode so white reads as white, not lit grey. */
const GLOW_IN_LIGHT: Record<string, number> = {
  theme_ground: 0.2,
  theme_floor: 0.08,
  theme_wall: 0.1,
};

const materialsOf = (mesh: THREE.Mesh) =>
  (Array.isArray(mesh.material) ? mesh.material : [mesh.material]) as THREE.MeshStandardMaterial[];

/**
 * Dresses office.glb for what is happening: floors, walls and grounds white or black with the
 * theme, lamps glowing at night, each corner's rug and blankets in its person's colour, and the
 * screen lit at every desk where someone is working.
 */
export function useOfficeLook(
  office: OfficeAsset | null,
  dark: boolean,
  owners: ({ color: string } | null)[],
  working: Set<string>,
): void {
  // Tinted and lit things get their own copy of the material, once.
  const own = useMemo(() => {
    const zones = new Map<string, THREE.MeshStandardMaterial>();
    const screens = new Map<string, THREE.MeshStandardMaterial>();
    office?.scene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      const zone = /^zone([A-Z])_tint/.exec(o.name);
      const screen = /^(zone[A-Z]_(?:human_)?desk(?:_\d+)?)_screen/.exec(o.name);
      if (!zone && !screen) return;
      const copy = (mesh.material as THREE.MeshStandardMaterial).clone();
      mesh.material = copy;
      if (zone) zones.set(zone[1]!, copy);
      if (screen) screens.set(`${screen[1]!}#${o.uuid}`, copy);
    });
    return { zones, screens };
  }, [office]);

  useEffect(() => {
    office?.scene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      for (const m of materialsOf(mesh)) {
        const themed = THEMED[m.name];
        if (themed) {
          m.color.set(dark ? themed[1] : themed[0]);
          m.emissive.set('#ffffff');
          m.emissiveIntensity = dark ? 0 : (GLOW_IN_LIGHT[m.name] ?? 0);
        }
        // Plants and wood sit in shadow at night.
        if (/^(leaf|trunk)/.test(m.name)) {
          m.userData.day ??= m.color.clone();
          m.color.copy(m.userData.day as THREE.Color).multiplyScalar(dark ? 0.45 : 1);
        }
        if (m.name === 'lamp') {
          m.emissive.set('#ffd99a');
          m.emissiveIntensity = dark ? 2.4 : 0.25;
        }
      }
    });
  }, [office, dark]);

  useEffect(() => {
    const ids = office?.layout?.zones.map((z) => z.id) ?? [];
    for (const [id, m] of own.zones) {
      const owner = owners[ids.indexOf(id)];
      const base = new THREE.Color(dark ? '#1c1c1c' : '#e9ecf0');
      m.color.copy(owner ? base.lerp(new THREE.Color(owner.color), dark ? 0.45 : 0.5) : base);
    }
  }, [own, owners, dark, office]);

  useEffect(() => {
    for (const [key, m] of own.screens) {
      const on = working.has(key.split('#')[0]!);
      m.emissive.set(on ? '#7d9bff' : '#000000');
      m.emissiveIntensity = on ? 1.4 : 0;
    }
  }, [own, working]);
}

/** character.glb, if there is one. */
export function useCharacterModel(): GLTF | null {
  return useGltf(CHARACTER_URL);
}

const CLIP_FOR: Record<Pose | 'walk', string[]> = {
  walk: ['Walk', 'Run'],
  sit: ['Sit', 'Idle'],
  work: ['SitType', 'Type', 'Sit', 'Idle'],
  sleep: ['Sleep', 'Lie', 'Idle'],
  stand: ['Idle'],
};

/**
 * One character from character.glb: its own copy of the rigged model, tinted with the agent's
 * colour on materials named "tint", with hair for people and an antenna for agents, playing the
 * clip that matches what it is doing.
 */
export function ModelBody({
  gltf,
  color,
  pose,
  walking,
  dim,
  kind,
}: {
  gltf: GLTF;
  color: string;
  pose: Pose;
  walking: boolean;
  dim: boolean;
  kind: 'agent' | 'human';
}) {
  const model = useMemo(() => {
    const copy = cloneSkinned(gltf.scene);
    copy.traverse((o) => {
      if (o.name.startsWith('variant_')) o.visible = o.name.startsWith(`variant_${kind}_`);
    });
    copy.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.castShadow = true;
      const tint = (m: THREE.Material) => {
        const c = m.clone() as THREE.MeshStandardMaterial;
        if (/tint/i.test(m.name) && 'color' in c) c.color = new THREE.Color(color);
        c.transparent = dim;
        c.opacity = dim ? 0.45 : 1;
        return c;
      };
      mesh.material = Array.isArray(mesh.material) ? mesh.material.map(tint) : tint(mesh.material);
    });
    return copy;
  }, [gltf.scene, color, dim, kind]);
  const mixer = useMemo(() => new THREE.AnimationMixer(model), [model]);
  const current = useRef<THREE.AnimationAction | null>(null);

  useEffect(() => {
    const names = CLIP_FOR[walking ? 'walk' : pose];
    const clip = names.map((n) => gltf.animations.find((a) => a.name === n)).find(Boolean);
    if (!clip) return;
    const next = mixer.clipAction(clip);
    if (current.current === next) return;
    next.reset().fadeIn(0.25).play();
    current.current?.fadeOut(0.25);
    current.current = next;
  }, [pose, walking, mixer, gltf.animations]);

  useEffect(() => () => void mixer.stopAllAction(), [mixer]);
  useFrame((_, dt) => mixer.update(Math.min(dt, 0.05)));
  return <primitive object={model} />;
}
