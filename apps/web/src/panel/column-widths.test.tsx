// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ColumnHandle } from './ColumnHandle.js';
import {
  clampColumn,
  COLUMN_KEYS,
  COLUMN_MIN,
  columnMax,
  columnTrack,
  readColumnWidth,
  writeColumnWidth,
  type Column,
} from './column-widths.js';

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('innerWidth', 1600);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the side panels widths (P8-29)', () => {
  it('clamps to the minimum and to half the window', () => {
    expect(clampColumn(100, 1600)).toBe(COLUMN_MIN);
    expect(clampColumn(300.4, 1600)).toBe(300);
    expect(clampColumn(1200, 1600)).toBe(800);
    expect(columnMax(300)).toBe(COLUMN_MIN); // a tiny window never goes under the minimum
    // Next to a 700 px side column the navigation leaves the centre its 360 px.
    expect(columnMax(1600, 700)).toBe(540);
    expect(clampColumn(800, 1600, 700)).toBe(540);
    expect(clampColumn(Number.NaN, 1600)).toBeUndefined();
  });

  it('reads back what was stored, and the default for nothing or garbage', () => {
    expect(readColumnWidth('nav')).toBeUndefined();
    writeColumnWidth('nav', 320);
    expect(readColumnWidth('nav')).toBe(320);
    expect(readColumnWidth('side')).toBeUndefined();
    localStorage.setItem(COLUMN_KEYS.side, 'wide');
    expect(readColumnWidth('side')).toBeUndefined();
    localStorage.setItem(COLUMN_KEYS.side, '50');
    expect(readColumnWidth('side')).toBe(COLUMN_MIN); // a hand-edited value is held to the minimum
    writeColumnWidth('nav', undefined);
    expect(localStorage.getItem(COLUMN_KEYS.nav)).toBeNull();
  });

  it('works without storage (private mode)', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(readColumnWidth('nav')).toBeUndefined();
    expect(() => writeColumnWidth('nav', 300)).not.toThrow();
    vi.restoreAllMocks();
  });

  it('never lets a stored width take more than half the window or squeeze the centre', () => {
    // Next to the other panel's stored width…
    expect(columnTrack('nav', 400, 500)).toBe('max(220px, min(400px, 50vw, calc(100vw - 860px)))');
    // …or, without one, its default range's widest (side 420 px, navigation 260 px).
    expect(columnTrack('nav', 400, undefined)).toBe(
      'max(220px, min(400px, 50vw, calc(100vw - 780px)))',
    );
    expect(columnTrack('side', 400, undefined)).toBe(
      'max(220px, min(400px, 50vw, calc(100vw - 620px)))',
    );
    expect(columnTrack('nav', undefined, 300)).toBeUndefined();
  });
});

function Harness({ column, initial }: { column: Column; initial?: number }) {
  const [width, setWidth] = useState<number | undefined>(initial);
  return (
    <div className="pnl-grid" data-testid="grid">
      <span data-testid="width">{width ?? 'default'}</span>
      <ColumnHandle column={column} width={width} other={undefined} onWidth={setWidth} />
    </div>
  );
}
const handle = () => screen.getByRole('separator');
const shown = () => screen.getByTestId('width').textContent;

describe('a side panel handle (P8-29)', () => {
  it('a drag widens the navigation to the right and is saved when it ends', () => {
    render(<Harness column="nav" initial={300} />);
    fireEvent.pointerDown(handle(), { button: 0, clientX: 300, pointerId: 1 });
    fireEvent.pointerMove(handle(), { clientX: 360, pointerId: 1 });
    // While dragging the grid shows the width; nothing is saved yet.
    expect(screen.getByTestId('grid').style.getPropertyValue('--pnl-nav-col')).toBe(
      'max(220px, min(360px, 50vw, calc(100vw - 780px)))',
    );
    expect(shown()).toBe('300');
    fireEvent.pointerUp(handle(), { clientX: 360, pointerId: 1 });
    expect(shown()).toBe('360');
  });

  it('a drag to the left widens the side column, never under the minimum', () => {
    render(<Harness column="side" initial={300} />);
    fireEvent.pointerDown(handle(), { button: 0, clientX: 1000, pointerId: 1 });
    fireEvent.pointerMove(handle(), { clientX: 950, pointerId: 1 });
    fireEvent.pointerUp(handle(), { clientX: 950, pointerId: 1 });
    expect(shown()).toBe('350');
    fireEvent.pointerDown(handle(), { button: 0, clientX: 950, pointerId: 1 });
    fireEvent.pointerMove(handle(), { clientX: 1500, pointerId: 1 });
    fireEvent.pointerUp(handle(), { clientX: 1500, pointerId: 1 });
    expect(shown()).toBe(String(COLUMN_MIN));
  });

  it('a click without a move keeps the default', () => {
    render(<Harness column="nav" />);
    fireEvent.pointerDown(handle(), { button: 0, clientX: 300, pointerId: 1 });
    fireEvent.pointerUp(handle(), { clientX: 300, pointerId: 1 });
    expect(shown()).toBe('default');
  });

  it('the arrow keys move it, Home and End go to the limits', () => {
    render(<Harness column="nav" initial={300} />);
    fireEvent.keyDown(handle(), { key: 'ArrowRight' });
    expect(shown()).toBe('316');
    fireEvent.keyDown(handle(), { key: 'ArrowLeft' });
    fireEvent.keyDown(handle(), { key: 'ArrowLeft' });
    expect(shown()).toBe('284');
    fireEvent.keyDown(handle(), { key: 'Home' });
    expect(shown()).toBe(String(COLUMN_MIN));
    fireEvent.keyDown(handle(), { key: 'End' });
    expect(shown()).toBe('800');
  });

  it('Escape cancels a drag: the width before it, nothing saved', () => {
    render(<Harness column="nav" initial={300} />);
    fireEvent.pointerDown(handle(), { button: 0, clientX: 300, pointerId: 1 });
    fireEvent.pointerMove(handle(), { clientX: 400, pointerId: 1 });
    fireEvent.keyDown(handle(), { key: 'Escape' });
    expect(screen.getByTestId('grid').style.getPropertyValue('--pnl-nav-col')).toBe(
      'max(220px, min(300px, 50vw, calc(100vw - 780px)))',
    );
    fireEvent.pointerUp(handle(), { clientX: 400, pointerId: 1 });
    expect(shown()).toBe('300');
  });

  it('reports its width to assistive technology', () => {
    render(<Harness column="side" initial={340} />);
    expect(handle().getAttribute('aria-valuenow')).toBe('340');
    expect(handle().getAttribute('aria-valuemin')).toBe(String(COLUMN_MIN));
    expect(handle().getAttribute('aria-valuemax')).toBe('800');
  });

  it('a double click returns to the default width', () => {
    render(<Harness column="side" initial={400} />);
    fireEvent.doubleClick(handle());
    expect(shown()).toBe('default');
  });
});
