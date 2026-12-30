// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ServerMessage } from '@galactic/protocol';
import { domain as fx, events as ev } from '@galactic/protocol/fixtures';
import { useAppStore, useWorld } from './store.js';

let seq = 1;
const event = (e: Extract<ServerMessage, { type: 'event' }>['event']) =>
  useAppStore.getState().apply({ type: 'event', seq: ++seq, at: fx.NOW, event: e });

beforeEach(() => {
  seq = 1;
  useAppStore.getState().reset();
  useAppStore.getState().apply({
    type: 'snapshot',
    logId: 'log-a',
    seq: 1,
    agents: [fx.agent],
    bodies: [],
    projects: [fx.project],
    tasks: [fx.task],
    questions: [],
    proposals: [],
    statuses: [],
  });
});

describe('useWorld (P8-31)', () => {
  it('renders again only when one of its records changes', () => {
    let renders = 0;
    const { result } = renderHook(() => {
      renders++;
      return useWorld('projects', 'tasks');
    });
    const first = result.current;
    const before = renders;
    act(() => {
      event(ev['agent.tool_call']); // no row changes
      event(ev['agent.finished']); // a cost report: `spend` changes
      useAppStore.getState().apply({ type: 'status', statuses: [fx.status] });
    });
    expect(renders).toBe(before);
    expect(result.current).toBe(first);

    act(() => void event(ev['task.state_changed']));
    expect(renders).toBe(before + 1);
    expect(result.current.tasks).not.toBe(first.tasks);
    expect(result.current.projects).toBe(first.projects);
  });
});
