// @vitest-environment jsdom
//
// P8-31 / P8-32 — a chat line renders once: an event that changes nothing it shows, a status
// change, another row's change or a new message never renders the older lines again, and the
// Markdown of an unchanged line is never parsed again.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { createElement, type ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ConversationEntry,
  EventEnvelope,
  ServerMessage,
  TranscriptChunk,
} from '@galactic/protocol';
import type * as ReactMarkdown from 'react-markdown';
import type { TranscriptView } from '../../state/transcript-view.js';
import type * as Reply from './Reply.js';
import { domain as fx, events as ev } from '@galactic/protocol/fixtures';
import type { Api } from '../../console/api.js';
import { ApiContext } from '../../console/hierarchy/shared.js';
import { useConversationStore } from '../../state/conversation.js';
import { useAppStore } from '../../state/store.js';
import { TranscriptLog } from '../steward/TranscriptLog.js';
import { Conversation } from './Conversation.js';

/** Every Markdown parse (by text) and every line render (by its Reply button's label). */
const seen = vi.hoisted(() => ({ parses: [] as string[], lines: [] as string[] }));

vi.mock('react-markdown', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactMarkdown>();
  const Counted = (props: ComponentProps<typeof actual.default>) => {
    seen.parses.push(String(props.children));
    return createElement(actual.default, props);
  };
  return { ...actual, default: Counted };
});

vi.mock('./Reply.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Reply>();
  // A line renders its Reply button every time it renders: the button counts the line's renders.
  const ReplyButton = (props: ComponentProps<typeof actual.ReplyButton>) => {
    seen.lines.push(props.label);
    return actual.ReplyButton(props);
  };
  return { ...actual, ReplyButton };
});

const H = fx.harmonizer.id;
const at = (s: number) => new Date(Date.UTC(2026, 9, 2, 10, 0, s)).toISOString();

const history: ConversationEntry[] = [
  {
    id: 'm:msg-1',
    agentId: H,
    kind: 'message',
    at: at(1),
    sender: { type: 'user' },
    text: 'you said 1',
    messageId: 'msg-1',
    seq: 1,
    cursor: 'c1',
  },
  {
    id: `r:${H}:2`,
    agentId: H,
    kind: 'reply',
    at: at(2),
    sender: { type: 'agent', id: H },
    text: '**brain** said 2',
    chunkSeq: 2,
    cursor: 'c2',
  },
];

let seq = 100;
const event = (e: EventEnvelope['event']) =>
  useAppStore
    .getState()
    .apply({ type: 'event', seq: ++seq, at: at(50), event: e } as ServerMessage);
const count = (list: string[], needle: string) => list.filter((s) => s.includes(needle)).length;

beforeEach(() => {
  seq = 100;
  seen.parses.length = 0;
  seen.lines.length = 0;
  useAppStore.getState().reset();
  useConversationStore.getState().reset();
  useAppStore.getState().apply({
    type: 'snapshot',
    logId: 'log-a',
    seq: 100,
    agents: [fx.harmonizer, fx.agent],
    bodies: [fx.body],
    projects: [fx.project],
    tasks: [fx.task],
    questions: [],
    proposals: [],
    statuses: [{ ...fx.status, agentId: H }],
  } as ServerMessage);
  useAppStore.setState({
    status: 'live',
    subscribeTranscript: vi.fn(),
    unsubscribeTranscript: vi.fn(),
  });
});
afterEach(() => cleanup());

describe('chat lines render once (P8-31, P8-32)', () => {
  it('an unrelated event, a status or row change, and a new message leave the older lines alone', async () => {
    const api = {
      conversation: async () => ({ entries: history, hasMore: false, lastSeq: 2 }),
    } as unknown as Api;
    const { container } = render(
      <ApiContext.Provider value={api}>
        <Conversation agentId={H} />
      </ApiContext.Provider>,
    );
    // The Markdown renderer is loaded on demand: its first load may take a while in a cold run.
    await waitFor(() => expect(container.querySelector('.pnl-line-brain strong')).not.toBeNull(), {
      timeout: 5_000,
    });
    const userLine = count(seen.lines, 'you said 1');
    const brainLine = count(seen.lines, 'brain** said 2');
    const parsed = count(seen.parses, 'brain** said 2');
    expect(userLine).toBeGreaterThan(0);
    expect(brainLine).toBeGreaterThan(0);
    expect(parsed).toBeGreaterThan(0);
    const world = useAppStore.getState().world;

    act(() => {
      // Events that change no row: the world is the same object.
      event(ev['agent.tool_call']);
      event(ev['agent.idle']);
      event(ev['message.delivered']);
    });
    expect(useAppStore.getState().world).toBe(world);
    act(() => {
      // The brain's own status, another agent's, and a row the chat does not show.
      useAppStore.getState().apply({
        type: 'status',
        statuses: [
          { ...fx.status, agentId: H, currentActivity: 'reading' },
          { ...fx.status, agentId: fx.agent.id },
        ],
      });
      event({ ...ev['task.state_changed'] });
    });
    expect(useAppStore.getState().world).not.toBe(world);

    act(() => {
      // A new line from the brain.
      useAppStore.getState().apply({
        type: 'transcript',
        agentId: H,
        chunks: [{ agentId: H, seq: 3, at: at(3), kind: 'text', text: '*brain* said 3' }],
      });
    });
    await screen.findByText('said 3', { exact: false });
    await waitFor(() => expect(count(seen.parses, 'brain* said 3')).toBeGreaterThan(0));

    expect(count(seen.lines, 'you said 1')).toBe(userLine);
    expect(count(seen.lines, 'brain** said 2')).toBe(brainLine);
    expect(count(seen.parses, 'brain** said 2')).toBe(parsed);
    expect(count(seen.lines, 'brain* said 3')).toBeGreaterThan(0);
  });

  it("a Steward transcript's new chunk does not parse the older ones again", async () => {
    const chunk = (n: number): TranscriptChunk => ({
      agentId: fx.agent.id,
      seq: n,
      at: at(n),
      kind: 'text',
      text: `**chunk** ${n}`,
    });
    const view: TranscriptView = { status: 'ready', hasMore: false, loadingOlder: false };
    const loadOlder = async () => {};
    const { container, rerender } = render(
      <TranscriptLog chunks={[chunk(1)]} view={view} loadOlder={loadOlder} />,
    );
    await waitFor(() => expect(container.querySelector('.stw-text strong')).not.toBeNull(), {
      timeout: 5_000,
    });
    const parsed = count(seen.parses, 'chunk** 1');
    rerender(<TranscriptLog chunks={[chunk(1), chunk(2)]} view={view} loadOlder={loadOlder} />);
    await waitFor(() => expect(count(seen.parses, 'chunk** 2')).toBeGreaterThan(0));
    expect(count(seen.parses, 'chunk** 1')).toBe(parsed);
  });
});
