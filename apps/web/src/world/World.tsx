import { Component, type ReactNode, useEffect, useMemo, useState } from 'react';
import { Icon } from '../components/icons';
import { useStore } from '../store';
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

/** Dark when chosen, or when "same as system" and the system is dark. */
function useDark(): boolean {
  const theme = useStore((s) => s.theme);
  const query = '(prefers-color-scheme: dark)';
  const [systemDark, setSystemDark] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setSystemDark(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return theme === 'dark' || (theme === 'system' && systemDark);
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

/**
 * The office, filling the whole window behind the panels. A pill bar at the bottom switches
 * between 3D and the flat map, re-centres the view, and explains what the places mean.
 */
export function World() {
  const office = useOffice();
  const characterModel = useCharacterModel();
  const fallback = useMemo(() => defaultLayout(), []);
  // The Blender office's markers decide where everything is, when it has them all.
  const layout = office?.layout ?? fallback;
  const dark = useDark();
  const canRender3D = useMemo(webglAvailable, []);
  const [mode, setMode] = useState<'3d' | 'map'>(() => {
    try {
      return localStorage.getItem(MODE_KEY) === 'map' ? 'map' : '3d';
    } catch {
      return '3d';
    }
  });
  const [recenter, setRecenter] = useState(0);
  const [legend, setLegend] = useState(false);
  const panelHidden = useStore((s) => s.panelHidden);
  const setPanelHidden = useStore((s) => s.setPanelHidden);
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
    <>
      <div className="world-canvas">
        {show3D ? (
          <Fallback fallback={map}>
            <World3D
              layout={layout}
              dark={dark}
              office={office}
              characterModel={characterModel}
              recenter={recenter}
            />
          </Fallback>
        ) : (
          map
        )}
      </div>
      <div className="worldbar glass" role="toolbar" aria-label="View">
        <button
          type="button"
          className={show3D ? 'on' : ''}
          disabled={!canRender3D}
          onClick={() => choose('3d')}
          title={canRender3D ? '3D view' : '3D needs WebGL, which this browser has turned off'}
        >
          <Icon name="cube" />
          <span>3D</span>
        </button>
        <button type="button" className={show3D ? '' : 'on'} onClick={() => choose('map')}>
          <Icon name="map" />
          <span>Map</span>
        </button>
        <span className="sep" />
        <button type="button" onClick={() => setRecenter((n) => n + 1)} disabled={!show3D}>
          <Icon name="target" />
          <span>Recenter</span>
        </button>
        <button
          type="button"
          className={`narrow-only ${panelHidden ? '' : 'on'}`}
          onClick={() => setPanelHidden(!panelHidden)}
        >
          <Icon name="panel" />
          <span>{panelHidden ? 'Show chat' : 'Hide chat'}</span>
        </button>
        <button
          type="button"
          className={legend ? 'on' : ''}
          onClick={() => setLegend((l) => !l)}
          aria-expanded={legend}
          aria-label="What am I looking at?"
        >
          <Icon name="help" />
        </button>
        {legend && (
          <div className="legend glass" role="note">
            <b>Table:</b> free, or talking in the chat. <b>Desk:</b> working. <b>Bed:</b> asleep,
            because its owner is offline.
            {show3D &&
              ' Drag to move, scroll to zoom, right-drag to turn. Click someone to see more.'}
            {!canRender3D && ' 3D needs WebGL, which this browser has turned off.'}
          </div>
        )}
      </div>
    </>
  );
}
