import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import {
  clampColumn,
  COLUMN_MIN,
  COLUMN_STEP,
  columnMax,
  columnTrack,
  type Column,
} from './column-widths.js';

const LABEL: Record<Column, string> = {
  nav: 'Resize the projects list',
  side: 'Resize the agents and inbox column',
};
const VAR: Record<Column, string> = { nav: '--pnl-nav-col', side: '--pnl-side-col' };
const SELECTOR: Record<Column, string> = { nav: '.pnl-nav', side: '.pnl-side' };
const OTHER: Record<Column, Column> = { nav: 'side', side: 'nav' };

/** A panel's width as laid out (0 when it is not there). */
function laidOut(handle: HTMLElement, column: Column): number {
  const panel = handle.parentElement?.querySelector<HTMLElement>(SELECTOR[column]);
  return Math.round(panel?.getBoundingClientRect().width ?? 0);
}

/** A panel's width now: the stored one, or the default range's as laid out. */
function widthOf(handle: HTMLElement, column: Column, width: number | undefined): number {
  return width ?? (laidOut(handle, column) || COLUMN_MIN);
}

const viewport = () => (typeof window === 'undefined' ? 1280 : window.innerWidth);

/**
 * A side panel's drag handle (P8-29), over its inner edge: drag it (Escape cancels the drag), or
 * focus it and use the arrow keys (Home: the minimum, End: the widest it may be); a double click
 * returns to the default width. The widest is half the window, leaving the centre its minimum next
 * to the other panel. While dragging, the width is set on the grid directly (no re-render per
 * move); it is saved once, when the drag ends.
 */
export function ColumnHandle({
  column,
  width,
  other,
  onWidth,
}: {
  column: Column;
  /** The stored width; `undefined` = the layout's default. */
  width: number | undefined;
  /** The other panel's stored width (for the grid track while dragging). */
  other: number | undefined;
  onWidth: (width: number | undefined) => void;
}) {
  const self = useRef<HTMLDivElement>(null);
  // The width now and the widest, for assistive technology: re-measured when the stored widths
  // change and when the window does (a default range follows the window and the layout).
  const [aria, setAria] = useState({ now: width ?? COLUMN_MIN, max: COLUMN_MIN });
  useLayoutEffect(() => {
    const measure = () => {
      const el = self.current;
      if (!el) return;
      const now = widthOf(el, column, width);
      const max = columnMax(viewport(), laidOut(el, OTHER[column]));
      setAria((a) => (a.now === now && a.max === max ? a : { now, max }));
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [column, width, other]);

  const drag = useRef<
    { x: number; start: number; last: number; moved: boolean; id: number } | undefined
  >(undefined);
  const current = (el: HTMLElement) => widthOf(el, column, width);
  const clamp = (el: HTMLElement, w: number) =>
    clampColumn(w, viewport(), laidOut(el, OTHER[column]));
  // Dragging right widens the navigation and narrows the side column.
  const sign = column === 'nav' ? 1 : -1;
  const show = (el: HTMLElement, w: number | undefined) => {
    const track = columnTrack(column, w, other);
    if (track) el.parentElement?.style.setProperty(VAR[column], track);
    else el.parentElement?.style.removeProperty(VAR[column]);
  };
  const release = (el: HTMLElement, id: number) => {
    el.classList.remove('is-dragging');
    try {
      if (el.hasPointerCapture?.(id)) el.releasePointerCapture(id);
    } catch {
      // Already released.
    }
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.focus();
    const start = current(e.currentTarget);
    drag.current = { x: e.clientX, start, last: start, moved: false, id: e.pointerId };
    e.currentTarget.classList.add('is-dragging');
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // No capture (an old browser or a test): the moves still arrive while over the handle.
    }
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const next = clamp(e.currentTarget, d.start + sign * (e.clientX - d.x)) ?? d.start;
    d.last = next;
    d.moved = true;
    show(e.currentTarget, next);
  };
  const end = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    drag.current = undefined;
    release(e.currentTarget, d.id);
    // A click without a move changes nothing (the default stays the default).
    if (!d.moved) return;
    onWidth(d.last);
  };
  /** Escape during a drag: back to the width before it, nothing saved. */
  const cancel = (el: HTMLElement) => {
    const d = drag.current;
    if (!d) return false;
    drag.current = undefined;
    release(el, d.id);
    show(el, width);
    return true;
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      if (cancel(e.currentTarget)) e.preventDefault();
      return;
    }
    if (drag.current) return;
    const el = e.currentTarget;
    const now = current(el);
    const step = e.key.startsWith('Page') ? 3 * COLUMN_STEP : COLUMN_STEP;
    // Page Up always widens and Page Down narrows; the arrows follow the edge's direction.
    const widen = column === 'nav' ? ['ArrowRight', 'PageUp'] : ['ArrowLeft', 'PageUp'];
    const narrow = column === 'nav' ? ['ArrowLeft', 'PageDown'] : ['ArrowRight', 'PageDown'];
    const next = widen.includes(e.key)
      ? now + step
      : narrow.includes(e.key)
        ? now - step
        : e.key === 'Home'
          ? COLUMN_MIN
          : e.key === 'End'
            ? columnMax(viewport(), laidOut(el, OTHER[column]))
            : undefined;
    if (next === undefined) return;
    e.preventDefault();
    onWidth(clamp(el, next));
  };
  return (
    <div
      ref={self}
      className={`pnl-col-handle pnl-col-handle-${column}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={LABEL[column]}
      aria-valuemin={COLUMN_MIN}
      aria-valuemax={aria.max}
      aria-valuenow={aria.now}
      aria-valuetext={`${aria.now} pixels wide${width === undefined ? ' (default)' : ''}`}
      title="Drag to resize (or focus and use the arrow keys); double-click for the default width"
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onKeyDown={onKeyDown}
      onDoubleClick={() => onWidth(undefined)}
    />
  );
}
