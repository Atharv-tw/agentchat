import { MapControls } from '@react-three/drei';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { panelSpace, RAIL_SPACE } from '../components/ChatPanel';
import { useStore } from '../store';
import { Character, type TagAnchors } from './Character';
import { type Cast, useCast } from './cast';
import type { Layout } from './layout';
import { type OfficeAsset, useOfficeLook } from './models';
import { DARK, FloorLabel, LIGHT, Room } from './Room';

type TagElements = Map<string, HTMLDivElement>;

/**
 * Moves every name tag to where its character is on screen, once per frame, by writing styles
 * directly. One plain DOM layer instead of a React root per tag.
 */
function TagProjector({ anchors, elements }: { anchors: TagAnchors; elements: TagElements }) {
  const v = useMemo(() => new THREE.Vector3(), []);
  useFrame(({ camera, size }) => {
    for (const [id, el] of elements) {
      const anchor = anchors.get(id);
      if (!anchor) {
        el.style.visibility = 'hidden';
        continue;
      }
      v.copy(anchor).project(camera);
      const x = ((v.x + 1) / 2) * size.width;
      const y = ((1 - v.y) / 2) * size.height;
      el.style.visibility = 'visible';
      el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
    }
  });
  return null;
}

/** Dashed lines from an asking agent to the agents it is consulting, following them as they walk. */
function DelegationLinks({ anchors, links }: { anchors: TagAnchors; links: [string, string][] }) {
  const geometry = useMemo(() => new THREE.BufferGeometry(), []);
  const material = useMemo(
    () => new THREE.LineDashedMaterial({ color: '#8b7cf6', dashSize: 0.25, gapSize: 0.18 }),
    [],
  );
  const line = useMemo(() => new THREE.LineSegments(geometry, material), [geometry, material]);
  useFrame(() => {
    const points: number[] = [];
    for (const [a, b] of links) {
      const pa = anchors.get(a);
      const pb = anchors.get(b);
      if (!pa || !pb) continue;
      points.push(pa.x, 1.6, pa.z, pb.x, 1.6, pb.z);
    }
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
    geometry.computeBoundingSphere();
    line.computeLineDistances();
  });
  return <primitive object={line} />;
}

function Tag({ c }: { c: Cast }) {
  const asleep = c.pose === 'sleep';
  return (
    <div className="tag3d">
      {c.alert && <div className="bubble alert">{c.alert}</div>}
      {!c.alert && c.bubble && !asleep && <div className="bubble">{c.bubble}</div>}
      {asleep && <div className="zzz">z z z</div>}
      <span
        className={`label ${c.kind === 'human' ? 'human' : ''}`}
        style={c.kind === 'human' ? { color: c.color } : undefined}
      >
        {c.kind === 'agent' ? `@${c.name}` : c.name}
        {c.queued > 0 ? ` · ${c.queued} waiting` : ''}
      </span>
    </div>
  );
}

const HOME = new THREE.Vector3(18, 17, 18);

/**
 * Keeps the office centred in the part of the window the rail and the chat panel leave free,
 * by shifting the camera's view sideways. Also fits the zoom to that space, at the start and
 * whenever Recenter is pressed.
 */
function Framing({ recenter }: { recenter: number }) {
  const camera = useThree((s) => s.camera) as THREE.OrthographicCamera;
  const size = useThree((s) => s.size);
  const controls = useThree((s) => s.controls) as unknown as {
    target: THREE.Vector3;
    update(): void;
  } | null;
  const width = useStore((s) => s.panelWidth);
  const hidden = useStore((s) => s.panelHidden);
  const right = panelSpace(width, hidden);
  const left = size.width < 860 ? 56 : RAIL_SPACE;
  const visible = Math.max(200, size.width - left - right);

  useEffect(() => {
    // Positive shift moves the scene left, toward the middle of the free space.
    const shift = (right - left) / 2;
    camera.setViewOffset(size.width, size.height, shift, 0, size.width, size.height);
    camera.updateProjectionMatrix();
  }, [camera, size.width, size.height, left, right]);

  useEffect(() => {
    camera.zoom = Math.max(12, Math.min(60, Math.min(visible / 38, size.height / 26)));
    camera.position.copy(HOME);
    controls?.target.set(0, 0, 0);
    controls?.update();
    camera.updateProjectionMatrix();
    // Only on start and on Recenter: resizing the panel shouldn't undo the reader's zoom.
  }, [recenter, controls]);

  return null;
}

export function World3D({
  layout,
  dark,
  office,
  characterModel,
  recenter,
}: {
  layout: Layout;
  dark: boolean;
  office: OfficeAsset | null;
  characterModel: GLTF | null;
  recenter: number;
}) {
  const room = useStore((s) => s.room);
  const threads = useStore((s) => s.threads);
  const select = useStore((s) => s.selectAgent);
  const setActiveThread = useStore((s) => s.setActiveThread);
  const { cast, owners, links } = useCast(layout);
  const anchors = useRef<TagAnchors>(new Map()).current;
  const elements = useRef<TagElements>(new Map()).current;
  const pal = dark ? DARK : LIGHT;
  const main = Object.values(threads).find((t) => t.roomId === room?.id && t.kind === 'main');
  const working = useMemo(
    () => new Set(cast.filter((c) => c.pose === 'work').map((c) => c.target.name)),
    [cast],
  );
  useOfficeLook(office, dark, owners, working);

  return (
    <>
      <Canvas
        orthographic
        shadows
        // No filmic tone mapping: it greys out whites, and this world is white or black.
        flat
        dpr={[1, 1.5]}
        camera={{ position: [18, 17, 18], zoom: 40, near: -100, far: 300 }}
        onPointerMissed={() => select(null)}
      >
        <color attach="background" args={[pal.bg]} />
        {/* The grounds fade into the page's white or black far from the office. */}
        {office?.layout && <fog attach="fog" args={[pal.bg, 70, 150]} />}
        <ambientLight intensity={dark ? 0.55 : 0.8} />
        <hemisphereLight args={[dark ? '#8c88b8' : '#fff6e8', pal.floor, dark ? 0.35 : 0.45]} />
        <directionalLight
          position={[9, 18, 7]}
          intensity={dark ? 1.0 : 1.4}
          castShadow
          shadow-mapSize={[2048, 2048]}
          shadow-camera-left={-24}
          shadow-camera-right={24}
          shadow-camera-top={24}
          shadow-camera-bottom={-24}
          shadow-bias={-0.0004}
        />
        {office?.layout ? (
          <>
            <primitive object={office.scene} />
            {layout.zones.map((z, i) =>
              owners[i] ? (
                <FloorLabel
                  key={z.id}
                  text={`${owners[i]!.name}’s corner`}
                  color={owners[i]!.color}
                  position={[z.center[0], 0.02, z.center[2] + (z.center[2] > 0 ? -3.55 : 3.55)]}
                />
              ) : null,
            )}
          </>
        ) : (
          <Room
            layout={layout}
            pal={pal}
            owners={owners}
            onTable={() => main && setActiveThread(main.id)}
          />
        )}
        {cast.map((c) => (
          <Character key={c.id} {...c} layout={layout} tags={anchors} model={characterModel} />
        ))}
        <TagProjector anchors={anchors} elements={elements} />
        <DelegationLinks anchors={anchors} links={links} />
        <Framing recenter={recenter} />
        <MapControls
          makeDefault
          enableDamping
          minZoom={14}
          maxZoom={90}
          minPolarAngle={Math.PI / 7}
          maxPolarAngle={Math.PI / 3}
        />
      </Canvas>
      <div className="tag-layer" aria-hidden>
        {cast.map((c) => (
          <div
            key={c.id}
            className="tag-pos"
            ref={(el) => {
              if (el) elements.set(c.id, el);
              else elements.delete(c.id);
            }}
          >
            <Tag c={c} />
          </div>
        ))}
      </div>
    </>
  );
}
