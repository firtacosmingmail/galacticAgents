import { useCallback, useState } from 'react';

/**
 * Per browser: the widths Cosmin dragged the side panels to (P8-29, 2026-11-20: "I want to be able
 * to resize the side panels, inbox, agents and projects, when I drag them. keep a min width
 * though"). The navigation (Projects) and the side column (managed agents and inbox) each have
 * one, in CSS pixels; none stored = the layout's own default range. A device preference like the
 * dock's height (`dock-state.ts`), so it lives in localStorage, not the server.
 */
export type Column = 'nav' | 'side';

export const COLUMN_KEYS: Record<Column, string> = {
  nav: 'galactic.panel.width.nav',
  side: 'galactic.panel.width.side',
};
/** The narrowest a side panel may be dragged. */
export const COLUMN_MIN = 220;
/** One arrow-key press on a handle; Page Up / Page Down move three times as far. */
export const COLUMN_STEP = 16;

/** What the centre (the chat and the scene) always keeps, however wide the side panels are. */
export const CENTRE_MIN = 360;
/** The widest each column's default range goes (`panel.css`), when it has no stored width. */
export const COLUMN_DEFAULT_MAX: Record<Column, number> = { nav: 260, side: 420 };

/**
 * The widest a side panel may be: half the window, and never so wide that the centre would get
 * less than `CENTRE_MIN` next to the other panel (`other`, its width now; 0 = none). Never under
 * the minimum.
 */
export function columnMax(viewport: number, other = 0): number {
  return Math.max(
    COLUMN_MIN,
    Math.min(Math.floor(viewport / 2), Math.floor(viewport - other - CENTRE_MIN)),
  );
}

/** A width clamped to the minimum and to `columnMax`; not a number = no width. */
export function clampColumn(width: number, viewport: number, other = 0): number | undefined {
  if (!Number.isFinite(width)) return undefined;
  return Math.round(Math.min(columnMax(viewport, other), Math.max(COLUMN_MIN, width)));
}

/** The stored width, or `undefined` (none, unreadable, or not a number above zero). */
export function readColumnWidth(column: Column): number | undefined {
  try {
    const raw = localStorage.getItem(COLUMN_KEYS[column]);
    if (!raw) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.max(COLUMN_MIN, Math.round(n)) : undefined;
  } catch {
    return undefined;
  }
}

export function writeColumnWidth(column: Column, width: number | undefined): void {
  try {
    if (width === undefined) localStorage.removeItem(COLUMN_KEYS[column]);
    else localStorage.setItem(COLUMN_KEYS[column], String(width));
  } catch {
    // No storage (private mode): the width lasts for this page only.
  }
}

/**
 * The grid's track for a width: never wider than half the window, and leaving the centre
 * `CENTRE_MIN` next to the other panel (its stored width, else its default range's widest), even
 * when the window shrank after the drag. `undefined` leaves the CSS default.
 */
export function columnTrack(
  column: Column,
  width: number | undefined,
  other: number | undefined,
): string | undefined {
  if (width === undefined) return undefined;
  const room = CENTRE_MIN + (other ?? COLUMN_DEFAULT_MAX[column === 'nav' ? 'side' : 'nav']);
  return `max(${COLUMN_MIN}px, min(${width}px, 50vw, calc(100vw - ${room}px)))`;
}

export interface ColumnWidths {
  nav: number | undefined;
  side: number | undefined;
  /** Sets (clamped by the caller) and saves a width; `undefined` returns to the default. */
  set: (column: Column, width: number | undefined) => void;
}

export function useColumnWidths(): ColumnWidths {
  const [widths, setWidths] = useState(() => ({
    nav: readColumnWidth('nav'),
    side: readColumnWidth('side'),
  }));
  const set = useCallback((column: Column, width: number | undefined) => {
    writeColumnWidth(column, width);
    setWidths((w) => ({ ...w, [column]: width }));
  }, []);
  return { ...widths, set };
}
