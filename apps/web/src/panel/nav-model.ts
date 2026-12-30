import { ENDED_STATES, type Agent, type Id, type WorkState, taskLabel } from '@galactic/protocol';
import type { WorldState } from '../state/reduce.js';
import type { Selection } from '../state/selection.js';
import { agentsFor } from '../console/hierarchy/shared.js';

/**
 * The panel's navigation, as data (P25-02): the projects (sub-projects and tasks nested) and the
 * standalone asteroid tasks, each with its derived state (P2-15) and what clicking it selects.
 * "Blocked on user" is the loudest state (SPEC §4.4), so blocked items sort first at every level.
 */
export interface NavItem {
  /** `project:<id>` or `task:<id>`. */
  key: string;
  kind: 'project' | 'task';
  id: Id;
  label: string;
  state: WorkState;
  blocked: boolean;
  /** What clicking the item selects: the project's Waykeeper or the task's Steward, if any. */
  selection?: Selection | undefined;
  /** The agent ids the item stands for (to highlight it when one of them is selected). */
  agentIds: Id[];
  /** Completed or archived (P4-12): listed only with "Show closed", or while selected. */
  closed: boolean;
  /** A project's Stewards (P4-09): see `stewardCount`. Undefined on tasks. */
  stewards?: StewardCount | undefined;
  children: NavItem[];
}

/**
 * How many Stewards a project uses, by task: the tasks whose Steward is active now, and all the
 * tasks that have had one in the client's world.
 */
export interface StewardCount {
  active: number;
  total: number;
}

export interface NavModel {
  projects: NavItem[];
  asteroids: NavItem[];
  /**
   * How many closed items are hidden: the pruned top-level items, one per pruned subtree (the
   * outermost closed item; the work nested inside it is not counted again).
   */
  hiddenClosed: number;
}

/**
 * Closed work (P4-12): a completed project or task (closed by the user or its Waykeeper) and
 * archived work. A failed (cancelled) item is not closed: it can still be picked up again, and it
 * is what Archive applies to.
 */
export const CLOSED: ReadonlySet<WorkState> = new Set<WorkState>(['completed', 'archived']);

export interface NavOptions {
  /** List closed work too (P4-12's "Show closed"). */
  showClosed?: boolean;
  /** The selected agent: its task or project is listed even when closed (a deep link). */
  selectedAgent?: Id | undefined;
}

const FINISHED: ReadonlySet<WorkState> = new Set(['completed', 'failed', 'moved']);

/** 0 blocked on user, 1 open work, 2 finished, 3 archived. */
export function navRank(state: WorkState): number {
  if (state === 'blocked_on_user') return 0;
  if (state === 'archived') return 3;
  if (FINISHED.has(state)) return 2;
  return 1;
}

const byRank = (a: NavItem & { createdAt: string }, b: NavItem & { createdAt: string }) =>
  navRank(a.state) - navRank(b.state) ||
  a.createdAt.localeCompare(b.createdAt) ||
  a.id.localeCompare(b.id);

/** The agent an item opens: the newest one still running, else the newest one. */
export function primaryAgent(world: Pick<WorldState, 'statuses'>, agents: Agent[]) {
  const newestFirst = [...agents].reverse();
  return newestFirst.find((a) => isRunning(world, a.id)) ?? newestFirst[0];
}

/** Whether an agent is running: it has a status and the status is not an ended one. */
function isRunning(world: Pick<WorldState, 'statuses'>, agentId: Id): boolean {
  const s = world.statuses[agentId]?.state;
  return s !== undefined && !ENDED_STATES.has(s);
}

/**
 * How many Stewards a project uses (P4-09), counted by task — the work being done, not every
 * Steward process ever spawned: `total` is the project's own tasks that have had a Steward (a
 * sub-project's tasks count on the sub-project's own row, under its own Waykeeper; a respawned
 * task counts once), leaving out archived tasks unless closed work is shown (P4-12; a completed
 * task still counts: it is work its Stewards did). `active` is those whose newest Steward (`primaryAgent`, the one the task opens) is
 * live and not paused: waiting for input still counts (it is live and needs the user), paused
 * does not.
 */
export function stewardCount(
  world: Pick<WorldState, 'agents' | 'tasks' | 'statuses'>,
  projectId: Id,
  opts: { showClosed?: boolean } = {},
): StewardCount {
  const tasks = new Set<Id>();
  for (const a of Object.values(world.agents)) {
    if (a.role !== 'steward' || !a.taskId) continue;
    const task = world.tasks[a.taskId];
    if (!task || task.projectId !== projectId) continue;
    if (task.state === 'archived' && opts.showClosed !== true) continue;
    tasks.add(a.taskId);
  }
  let active = 0;
  for (const taskId of tasks) {
    const newest = primaryAgent(world, agentsFor(world, { taskId }));
    const state = newest ? world.statuses[newest.id]?.state : undefined;
    if (state !== undefined && !ENDED_STATES.has(state) && state !== 'paused') active += 1;
  }
  return { active, total: tasks.size };
}

type Sortable = NavItem & { createdAt: string };

const strip = ({ createdAt: _c, children, ...item }: Sortable): NavItem => ({
  ...item,
  children: (children as Sortable[]).map(strip),
});

/**
 * The navigation (P25-02). Closed work (P4-12) — completed or archived projects with everything
 * nested in them, completed or archived tasks — is left out unless `showClosed`; the item that
 * holds the selected agent (and the path to it) is listed anyway, so a deep link to closed work
 * still shows where it is.
 */
export function buildNav(
  world: Pick<WorldState, 'agents' | 'projects' | 'statuses' | 'tasks'>,
  opts: NavOptions = {},
): NavModel {
  const taskItem = (taskId: Id): Sortable => {
    const task = world.tasks[taskId]!;
    const agents = agentsFor(world, { taskId });
    const agent = primaryAgent(world, agents);
    return {
      key: `task:${task.id}`,
      kind: 'task',
      id: task.id,
      label: taskLabel(task),
      state: task.state,
      blocked: task.state === 'blocked_on_user',
      closed: CLOSED.has(task.state),
      selection: agent ? { kind: 'steward', id: agent.id } : undefined,
      agentIds: agents.map((a) => a.id),
      children: [],
      createdAt: task.createdAt,
    };
  };

  const projects = Object.values(world.projects);
  const projectItem = (projectId: Id): Sortable => {
    const project = world.projects[projectId]!;
    const agents = agentsFor(world, { projectId });
    const agent = primaryAgent(world, agents);
    const subs = projects.filter((p) => p.parentProjectId === project.id).map((p) => p.id);
    const tasks = Object.values(world.tasks)
      .filter((t) => t.projectId === project.id)
      .map((t) => t.id);
    return {
      key: `project:${project.id}`,
      kind: 'project',
      id: project.id,
      label: project.name,
      state: project.state,
      blocked: project.state === 'blocked_on_user',
      closed: CLOSED.has(project.state),
      selection: agent ? { kind: 'waykeeper', id: agent.id } : undefined,
      agentIds: agents.map((a) => a.id),
      stewards: stewardCount(world, project.id, opts),
      children: [...subs.map(projectItem), ...tasks.map(taskItem)].sort(byRank),
      createdAt: project.createdAt,
    };
  };

  const top = projects
    .filter((p) => !p.parentProjectId || !world.projects[p.parentProjectId])
    .map((p) => projectItem(p.id))
    .sort(byRank);
  const asteroids = Object.values(world.tasks)
    .filter((t) => !t.projectId)
    .map((t) => taskItem(t.id))
    .sort(byRank);

  let hiddenClosed = 0;
  const prune = (items: NavItem[]): NavItem[] =>
    items.flatMap((item) => {
      if (opts.showClosed !== true && item.closed && !containsAgent(item, opts.selectedAgent)) {
        hiddenClosed += 1;
        return [];
      }
      return [{ ...item, children: prune(item.children) }];
    });
  return {
    projects: prune(top.map(strip)),
    asteroids: prune(asteroids.map(strip)),
    hiddenClosed,
  };
}

/** Whether an item, or anything nested in it, stands for one of these agents. */
export function containsAgent(item: NavItem, agentId: Id | undefined): boolean {
  if (agentId === undefined) return false;
  return item.agentIds.includes(agentId) || item.children.some((c) => containsAgent(c, agentId));
}

/**
 * Whether something nested in the item (not the item itself) stands for this agent: selecting a
 * project's own Waykeeper keeps its row compact (P4-09), selecting work inside it opens the path.
 */
export function childContainsAgent(item: NavItem, agentId: Id | undefined): boolean {
  return item.children.some((c) => containsAgent(c, agentId));
}

/** Whether anything nested in the item is blocked on the user. */
export function hasBlockedChild(item: NavItem): boolean {
  return item.children.some((c) => c.blocked || hasBlockedChild(c));
}
