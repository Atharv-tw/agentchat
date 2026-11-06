import { Component, type ReactNode, useEffect, useMemo, useState } from 'react';
import { defaultLayout } from './layout';
import { Map2D } from './Map2D';
import { useCharacterModel, useOffice } from './models';
import { World3D } from './World3D';

const MODE_KEY = 'agentchat.worldMode';

function webglAvailable(): boolean {
  try {
    const canvas = document.createElement('canvas');
    return Boolean(canvas.getContext('webgl2') ?? canvas.getContext('webgl'));
  } catch {
    return false;
  }
}

function usePrefersDark(): boolean {
  const query = '(prefers-color-scheme: dark)';
  const [dark, setDark] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setDark(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return dark;
}

/** If the 3D renderer throws (a lost GPU, a driver bug), fall back to the map instead of a blank pane. */
class Fallback extends Component<
  { children: ReactNode; fallback: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export function World() {
  const office = useOffice();
  const characterModel = useCharacterModel();
  const fallback = useMemo(() => defaultLayout(), []);
  // The Blender office's markers decide where everything is, when it has them all.
  const layout = office?.layout ?? fallback;
  const dark = usePrefersDark();
  const canRender3D = useMemo(webglAvailable, []);
  const [mode, setMode] = useState<'3d' | 'map'>(() => {
    try {
      return localStorage.getItem(MODE_KEY) === 'map' ? 'map' : '3d';
    } catch {
      return '3d';
    }
  });
  const show3D = mode === '3d' && canRender3D;

  const choose = (next: '3d' | 'map') => {
    setMode(next);
    try {
      localStorage.setItem(MODE_KEY, next);
    } catch {
      // Not remembered; fine.
    }
  };

  const map = <Map2D layout={layout} />;
  return (
    <div className="world-canvas">
      {show3D ? (
        <Fallback fallback={map}>
          {<World3D layout={layout} dark={dark} office={office} characterModel={characterModel} />}
        </Fallback>
      ) : (
        map
      )}
      <div className="world-overlay">
        <div className="legend">
          Table: free or talking · Desk: working · Bed: offline
          {show3D && '. Drag to pan, scroll to zoom, right-drag to turn.'}
          {!canRender3D && '. 3D needs WebGL, which this browser has turned off.'}
        </div>
        <div className="spacer" />
        <div className="seg" role="group" aria-label="View">
          <button
            type="button"
            className={show3D ? 'on' : ''}
            disabled={!canRender3D}
            onClick={() => choose('3d')}
          >
            3D
          </button>
          <button type="button" className={show3D ? '' : 'on'} onClick={() => choose('map')}>
            Map
          </button>
        </div>
      </div>
    </div>
  );
}
