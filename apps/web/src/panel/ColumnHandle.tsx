import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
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

/** A panel's width now: the stored one, or the default range's as laid out. */
function widthOf(handle: HTMLElement, column: Column, width: number | undefined): number {
  if (width !== undefined) return width;
  const panel = handle.parentElement?.querySelector<HTMLElement>(SELECTOR[column]);
  return Math.round(panel?.getBoundingClientRect().width ?? 0) || COLUMN_MIN;
}

const viewport = () => (typeof window === 'undefined' ? 1280 : window.innerWidth);

/**
 * A side panel's drag handle (P8-29), over its inner edge: drag it, or focus it and use the arrow
 * keys (Home: the minimum, End: half the window); a double click returns to the default width.
 * While dragging, the width is set on the grid directly (no re-render per move); it is saved once,
 * when the drag ends.
 */
export function ColumnHandle({
  column,
  width,
  onWidth,
}: {
  column: Column;
  /** The stored width; `undefined` = the layout's default. */
  width: number | undefined;
  onWidth: (width: number | undefined) => void;
}) {
  const self = useRef<HTMLDivElement>(null);
  // The width now, for assistive technology: the stored one, or the default range's as laid out.
  const [measured, setMeasured] = useState<number>(width ?? COLUMN_MIN);
  useLayoutEffect(() => {
    if (self.current) setMeasured(widthOf(self.current, column, width));
  }, [column, width]);
  const drag = useRef<{ x: number; start: number; last: number; moved: boolean } | undefined>(
    undefined,
  );
  const current = (el: HTMLElement) => widthOf(el, column, width);
  // Dragging right widens the navigation and narrows the side column.
  const sign = column === 'nav' ? 1 : -1;
  const show = (el: HTMLElement, w: number) =>
    el.parentElement?.style.setProperty(VAR[column], columnTrack(w) ?? '');

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const start = current(e.currentTarget);
    drag.current = { x: e.clientX, start, last: start, moved: false };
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
    const next = clampColumn(d.start + sign * (e.clientX - d.x), viewport()) ?? d.start;
    d.last = next;
    d.moved = true;
    show(e.currentTarget, next);
  };
  const end = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    drag.current = undefined;
    e.currentTarget.classList.remove('is-dragging');
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
      // Already released.
    }
    // A click without a move changes nothing (the default stays the default).
    if (!d.moved) return;
    onWidth(d.last);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const now = current(e.currentTarget);
    const step = e.key.startsWith('Page') ? 3 * COLUMN_STEP : COLUMN_STEP;
    const widen = column === 'nav' ? ['ArrowRight', 'PageUp'] : ['ArrowLeft', 'PageUp'];
    const narrow = column === 'nav' ? ['ArrowLeft', 'PageDown'] : ['ArrowRight', 'PageDown'];
    const next = widen.includes(e.key)
      ? now + step
      : narrow.includes(e.key)
        ? now - step
        : e.key === 'Home'
          ? COLUMN_MIN
          : e.key === 'End'
            ? columnMax(viewport())
            : undefined;
    if (next === undefined) return;
    e.preventDefault();
    onWidth(clampColumn(next, viewport()));
  };
  return (
    <div
      ref={self}
      className={`pnl-col-handle pnl-col-handle-${column}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={LABEL[column]}
      aria-valuemin={COLUMN_MIN}
      aria-valuemax={columnMax(viewport())}
      aria-valuenow={measured}
      aria-valuetext={`${measured} pixels wide${width === undefined ? ' (default)' : ''}`}
      title="Drag to resize (or focus and use the arrow keys); double-click for the default width"
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onKeyDown={onKeyDown}
      onDoubleClick={() => onWidth(undefined)}
    />
  );
}
