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
 * colour on materials named "tint", playing the clip that matches what it is doing.
 */
export function ModelBody({
  gltf,
  color,
  pose,
  walking,
  dim,
}: {
  gltf: GLTF;
  color: string;
  pose: Pose;
  walking: boolean;
  dim: boolean;
}) {
  const model = useMemo(() => {
    const copy = cloneSkinned(gltf.scene);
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
  }, [gltf.scene, color, dim]);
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
