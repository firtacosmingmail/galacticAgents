import { stewardName, taskShortName } from '@galactic/protocol';
import { createContext, useContext, useState } from 'react';
import type { Actor, Agent, Id, Project, Task } from '@galactic/protocol';
import type { WorldState } from '../../state/reduce.js';
import type { Api } from '../api.js';

/**
 * Small pieces the hierarchy console (P2-18) shares: the API in context, a per-widget action
 * runner with its own error line, and how agents and actors are named on the page.
 */

export const ApiContext = createContext<Api | undefined>(undefined);

export function useApi(): Api {
  const api = useContext(ApiContext);
  if (!api) throw new Error('the hierarchy console needs an ApiContext');
  return api;
}

/** Runs one action at a time for a widget; a refusal is kept for its error line. */
export function useAction() {
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { run, error, busy, clear: () => setError(undefined) };
}

export function ErrorLine({ error }: { error: string | undefined }) {
  return error ? (
    <p className="error" role="alert">
      {error}
    </p>
  ) : null;
}

export function StatePill({ state }: { state: string | undefined }) {
  const s = state ?? 'unknown';
  return <span className={`pill state-${s}`}>{s.replace(/_/g, ' ')}</span>;
}

/** "Harmonizer", "Waykeeper · CSV tool", "Steward · write the parser". */
export function agentLabel(
  agent: Agent | undefined,
  world: Pick<WorldState, 'projects' | 'tasks'>,
): string {
  if (!agent) return 'an agent';
  switch (agent.role) {
    case 'harmonizer':
      return 'Harmonizer';
    case 'waykeeper': {
      const project: Project | undefined = agent.projectId
        ? world.projects[agent.projectId]
        : undefined;
      return `Waykeeper · ${project?.name ?? agent.projectId ?? agent.id}`;
    }
    case 'steward': {
      const task: Task | undefined = agent.taskId ? world.tasks[agent.taskId] : undefined;
      // a Steward is called by its task's star name and short name (P15-11): "Vega · Prospect list"
      return task ? `${stewardName(task)} · ${taskShortName(task)}` : `Steward · ${agent.id}`;
    }
  }
}

/** Who an actor is, as the page says it. */
export function actorLabel(
  actor: Actor | undefined,
  world: Pick<WorldState, 'agents' | 'projects' | 'tasks'>,
): string {
  if (!actor) return 'nobody';
  if (actor.type === 'user') return 'you';
  if (actor.type === 'system') return 'the system';
  return actor.id ? agentLabel(world.agents[actor.id], world) : 'an agent';
}

interface AgentIndex {
  /** Each task's Stewards, oldest first. */
  byTask: Map<Id, Agent[]>;
  /** Each project's Waykeepers, oldest first. */
  byProject: Map<Id, Agent[]>;
}

/**
 * The agents by task and by project (P8-33), built once per `world.agents` object: the reducer
 * replaces that object on every agent change, so the same object always means the same index.
 */
const agentIndexes = new WeakMap<Record<Id, Agent>, AgentIndex>();

function agentIndex(agents: Record<Id, Agent>): AgentIndex {
  const cached = agentIndexes.get(agents);
  if (cached) return cached;
  const byTask = new Map<Id, Agent[]>();
  const byProject = new Map<Id, Agent[]>();
  const add = (map: Map<Id, Agent[]>, key: Id, agent: Agent) => {
    const list = map.get(key);
    if (list) list.push(agent);
    else map.set(key, [agent]);
  };
  for (const a of Object.values(agents)) {
    if (a.role === 'steward' && a.taskId != null) add(byTask, a.taskId, a);
    else if (a.role === 'waykeeper' && a.projectId != null) add(byProject, a.projectId, a);
  }
  const byAge = (a: Agent, b: Agent) =>
    a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
  for (const list of byTask.values()) list.sort(byAge);
  for (const list of byProject.values()) list.sort(byAge);
  const index = { byTask, byProject };
  agentIndexes.set(agents, index);
  return index;
}

/**
 * The agents of the hierarchy that run a project (its Waykeepers) or a task (its Stewards),
 * oldest first. A fresh array each call: callers may reverse or sort it.
 */
export function agentsFor(
  world: Pick<WorldState, 'agents'>,
  of: { projectId: Id } | { taskId: Id },
): Agent[] {
  const index = agentIndex(world.agents);
  const list = 'taskId' in of ? index.byTask.get(of.taskId) : index.byProject.get(of.projectId);
  return list ? [...list] : [];
}
