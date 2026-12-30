import { describe, expect, it } from 'vitest';
import type { Agent, Id } from '@galactic/protocol';
import { domain as fx } from '@galactic/protocol/fixtures';
import { agentsFor } from './shared.js';

/** `agentsFor` before the index (P8-33): the reference its results must match. */
function scan(agents: Record<Id, Agent>, of: { projectId: Id } | { taskId: Id }): Agent[] {
  return Object.values(agents)
    .filter((a) =>
      'taskId' in of
        ? a.role === 'steward' && a.taskId === of.taskId
        : a.role === 'waykeeper' && a.projectId === of.projectId,
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

const agent = (id: Id, over: Partial<Agent>): Agent => ({
  ...fx.agent,
  id,
  taskId: undefined,
  projectId: undefined,
  ...over,
});

const T1 = '2026-12-18T10:00:00.000Z';
const T2 = '2026-12-18T11:00:00.000Z';

// Inserted out of order; same-instant ties broken by id; a Steward carrying a projectId and a
// Waykeeper carrying a taskId must not leak into the other list.
const agents: Record<Id, Agent> = Object.fromEntries(
  [
    agent('s-c', { role: 'steward', taskId: 't1', projectId: 'p1', createdAt: T2 }),
    agent('s-b', { role: 'steward', taskId: 't1', createdAt: T1 }),
    agent('s-a', { role: 'steward', taskId: 't1', createdAt: T1 }),
    agent('s-z', { role: 'steward', taskId: 't2', createdAt: T1 }),
    agent('w-b', { role: 'waykeeper', projectId: 'p1', createdAt: T2 }),
    agent('w-a', { role: 'waykeeper', projectId: 'p1', taskId: 't1', createdAt: T2 }),
    agent('w-c', { role: 'waykeeper', projectId: 'p1', createdAt: T1 }),
    agent('w-x', { role: 'waykeeper', projectId: 'p2', createdAt: T1 }),
    agent('h', { role: 'harmonizer', createdAt: T1 }),
  ].map((a) => [a.id, a]),
);

const ids = (list: Agent[]) => list.map((a) => a.id);

describe('agentsFor, indexed (P8-33)', () => {
  it('returns the same lists as the full scan, ties ordered by id', () => {
    for (const of of [
      { taskId: 't1' },
      { taskId: 't2' },
      { taskId: 'none' },
      { projectId: 'p1' },
      { projectId: 'p2' },
      { projectId: 'none' },
    ])
      expect(ids(agentsFor({ agents }, of))).toEqual(ids(scan(agents, of)));
    expect(ids(agentsFor({ agents }, { taskId: 't1' }))).toEqual(['s-a', 's-b', 's-c']);
    expect(ids(agentsFor({ agents }, { projectId: 'p1' }))).toEqual(['w-c', 'w-a', 'w-b']);
  });

  it('reuses the index for the same agents object and hands out fresh arrays', () => {
    const first = agentsFor({ agents }, { taskId: 't1' });
    first.reverse(); // a caller (the history page) reverses what it gets
    const second = agentsFor({ agents }, { taskId: 't1' });
    expect(second).not.toBe(first);
    expect(ids(second)).toEqual(['s-a', 's-b', 's-c']);
    // Same index: the same agent objects come back, in place.
    expect(second[0]).toBe(agents['s-a']);
  });

  it('builds the index once per agents object', () => {
    let reads = 0;
    const counted = new Proxy(agents, {
      ownKeys(target) {
        reads += 1;
        return Reflect.ownKeys(target);
      },
    });
    agentsFor({ agents: counted }, { taskId: 't1' });
    agentsFor({ agents: counted }, { projectId: 'p1' });
    agentsFor({ agents: counted }, { taskId: 't2' });
    expect(reads).toBe(1);
  });

  it('rebuilds it for a new agents object', () => {
    const before = agentsFor({ agents }, { taskId: 't2' });
    const next = {
      ...agents,
      's-y': agent('s-y', { role: 'steward', taskId: 't2', createdAt: T1 }),
    };
    expect(ids(agentsFor({ agents: next }, { taskId: 't2' }))).toEqual(['s-y', 's-z']);
    expect(ids(agentsFor({ agents }, { taskId: 't2' }))).toEqual(ids(before));
  });
});
