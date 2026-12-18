// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HistoryClearCounts, HistoryClearPreview } from '@galactic/protocol';
import {
  ClearHistory,
  ClearHistoryApiError,
  createClearHistoryApi,
  type ClearHistoryApi,
} from './ClearHistory.js';

/** P8-34 — the settings' "Clear history": the counts, a confirmation, the clear, its result. */

afterEach(cleanup);

const zero: HistoryClearCounts = {
  projects: 0,
  tasks: 0,
  agents: 0,
  questions: 0,
  proposals: 0,
  deliverables: 0,
  areas: 0,
  jobs: 0,
  panels: 0,
  events: 0,
  transcriptChunks: 0,
  bodiesFreed: 0,
};
const counts: HistoryClearCounts = {
  ...zero,
  projects: 31,
  tasks: 346,
  agents: 388,
  questions: 1113,
  proposals: 172,
  events: 38810,
  transcriptChunks: 22999,
  bodiesFreed: 16,
};
const selection = { projects: ['p-old'], tasks: ['t-old'], proposals: [] };
const preview = (over: Partial<HistoryClearPreview> = {}): HistoryClearPreview => ({
  counts,
  selection,
  running: [],
  bytes: 181 * 2 ** 20,
  ...over,
});

function fakeApi(over: Partial<ClearHistoryApi> = {}): ClearHistoryApi {
  let cleared = false;
  return {
    preview: vi.fn(() =>
      Promise.resolve(
        cleared
          ? preview({ counts: zero, selection: { projects: [], tasks: [], proposals: [] } })
          : preview(),
      ),
    ),
    clear: vi.fn(() => {
      cleared = true;
      return Promise.resolve({
        counts,
        backup: 'galactic-20261218T101500000Z-pre-clear.sqlite',
        logId: 'log-2',
        seq: 58838,
        bytesBefore: 181 * 2 ** 20,
        bytesAfter: 85 * 2 ** 20,
        priorDifferences: [],
      });
    }),
    ...over,
  };
}

describe('Clear history (P8-34)', () => {
  it('shows what would go, asks for confirmation, clears and says what it did', async () => {
    const api = fakeApi();
    render(<ClearHistory token="t" api={api} />);
    const what = await screen.findByLabelText('what would be removed');
    expect(what.textContent).toMatch(/31 projects, 346 tasks, 388 agents, 1113 questions/);
    expect(what.textContent).toMatch(/38810 events/);
    expect(what.textContent).toMatch(/16 bodies would be free again/);
    expect(what.textContent).toMatch(/181\.0 MB/);

    fireEvent.click(screen.getByRole('button', { name: 'Clear history…' }));
    const confirm = screen.getByRole('group', { name: 'confirm clearing the history' });
    expect(confirm.textContent).toMatch(/Delete 31 projects and 346 tasks/);
    // Cancelling clears nothing.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(api.clear).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Clear history…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete for good' }));
    const status = await screen.findByRole('status');
    expect(status.textContent).toMatch(/Cleared 31 projects/);
    expect(status.textContent).toMatch(/from 181\.0 MB to 85\.0 MB/);
    expect(status.textContent).toMatch(/backups\/galactic-20261218T101500000Z-pre-clear\.sqlite/);
    expect(api.clear).toHaveBeenCalledTimes(1);
    expect(api.clear).toHaveBeenCalledWith(selection); // what the user was shown, nothing else
    expect(await screen.findByText(/Nothing to clear/)).toBeTruthy(); // counted again
  });

  it('lists what still runs and offers no clear until it ends', async () => {
    const api = fakeApi({
      preview: () =>
        Promise.resolve(preview({ running: [{ id: 'a-1', label: 'Steward of "Old work"' }] })),
    });
    render(<ClearHistory token="t" api={api} />);
    const running = await screen.findByRole('list', { name: 'still running' });
    expect(running.textContent).toBe('Steward of "Old work"');
    expect(
      (screen.getByRole('button', { name: 'Clear history…' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('says why a clear was refused', async () => {
    const api = fakeApi({
      clear: () =>
        Promise.reject(
          new ClearHistoryApiError(409, 'Something still runs', 'busy', [
            { id: 'a-1', label: 'Waykeeper of "Old"' },
          ]),
        ),
    });
    render(<ClearHistory token="t" api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Clear history…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete for good' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/Not cleared: Something still runs/);
    expect(alert.textContent).toMatch(/Waykeeper of "Old"/);
  });

  it('is managed on the Mac: a remote client is told so', async () => {
    const api = fakeApi({
      preview: () => Promise.reject(new ClearHistoryApiError(403, 'no', 'remote_control')),
    });
    render(<ClearHistory token="t" api={api} />);
    expect((await screen.findByRole('note')).textContent).toMatch(/on the Mac itself/);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('calls the endpoint with the token and the confirmation', async () => {
    const fetchImpl = vi.fn((_url: string, _init?: RequestInit) =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            counts: zero,
            logId: 'log-1',
            seq: 3,
            bytesBefore: 1,
            bytesAfter: 1,
            priorDifferences: [],
          }),
          { status: 200 },
        ),
      ),
    );
    const api = createClearHistoryApi('tok', fetchImpl as unknown as typeof fetch);
    await api.clear(selection);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('/api/history/clear');
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe(JSON.stringify({ confirm: true, selection }));
    expect((init?.headers as Record<string, string>)['authorization']).toBe('Bearer tok');

    fetchImpl.mockImplementationOnce(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            error: 'busy',
            message: 'still runs',
            running: [{ id: 'a-1', label: 'x' }],
          }),
          { status: 409 },
        ),
      ),
    );
    await expect(api.clear(selection)).rejects.toMatchObject({
      status: 409,
      code: 'busy',
      running: [{ id: 'a-1', label: 'x' }],
    });
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
  });
});
