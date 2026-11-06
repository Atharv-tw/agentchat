import { useEffect } from 'react';
import { type MenuItem, useStore } from '../store';

/** Opens the shared right-click menu at the pointer. */
export function useContextMenu() {
  const openMenu = useStore((s) => s.openMenu);
  return (
    e: { preventDefault(): void; stopPropagation(): void; clientX: number; clientY: number },
    items: MenuItem[],
  ) => {
    e.preventDefault();
    e.stopPropagation();
    if (items.length) openMenu({ x: e.clientX, y: e.clientY, items });
  };
}

/** The one right-click menu, closed by any click elsewhere, Escape, or scrolling. */
export function ContextMenu() {
  const menu = useStore((s) => s.menu);
  const close = useStore((s) => s.openMenu);
  useEffect(() => {
    if (!menu) return;
    const shut = () => close(null);
    const key = (e: KeyboardEvent) => e.key === 'Escape' && shut();
    window.addEventListener('pointerdown', shut);
    window.addEventListener('keydown', key);
    window.addEventListener('blur', shut);
    window.addEventListener('wheel', shut, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', shut);
      window.removeEventListener('keydown', key);
      window.removeEventListener('blur', shut);
      window.removeEventListener('wheel', shut);
    };
  }, [menu, close]);
  if (!menu) return null;
  const x = Math.min(menu.x, window.innerWidth - 230);
  const y = Math.min(menu.y, window.innerHeight - 40 * menu.items.length - 16);
  return (
    <div
      className="ctxmenu"
      style={{ left: x, top: y }}
      role="menu"
      onPointerDown={(e) => e.stopPropagation()}
    >
      {menu.items.map((item) => (
        <button
          key={item.label}
          type="button"
          role="menuitem"
          className={item.danger ? 'danger' : ''}
          onClick={() => {
            close(null);
            item.run();
          }}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}
