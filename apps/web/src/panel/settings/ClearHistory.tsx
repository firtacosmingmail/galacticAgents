import { useCallback, useEffect, useState } from 'react';
import {
  HistoryClearPreview,
  HistoryClearResponse,
  type HistoryClearBlocker,
  type HistoryClearCounts,
  type HistoryClearSelection,
} from '@galactic/protocol';

/**
 * "Clear history" in the settings (P8-34; SPEC decision 168): what would be deleted for good —
 * every finished project and finished standalone task with everything under them (counts from
 * the server's dry run, `GET /api/history/clear`) — a confirmation, then the clear (`POST`, with
 * the dry run's selection: work that finished since is not removed) and what it did. A backup is taken first, by the server. Refused while work it would remove still
 * runs (listed). On the Mac only: a remote client gets 403 `remote_control` and the section says to
 * use the Mac. After a clear the server makes every page take a fresh snapshot; this section keeps
 * its own result on screen.
 */

export interface ClearHistoryApi {
  preview(): Promise<HistoryClearPreview>;
  /** Clears what the dry run listed (`selection`) and the user confirmed, nothing else. */
  clear(selection: HistoryClearSelection): Promise<HistoryClearResponse>;
}

export class ClearHistoryApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    /** `busy`: what still runs. */
    readonly running: HistoryClearBlocker[] = [],
  ) {
    super(message);
  }
}

export function createClearHistoryApi(
  token: string,
  fetchImpl: typeof fetch = (...a) => fetch(...a),
): ClearHistoryApi {
  const call = async (method: 'GET' | 'POST', body?: unknown): Promise<unknown> => {
    const res = await fetchImpl('/api/history/clear', {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    let answer: Record<string, unknown> = {};
    try {
      answer = (await res.json()) as Record<string, unknown>;
    } catch {
      // not JSON: the status says enough
    }
    if (!res.ok) {
      throw new ClearHistoryApiError(
        res.status,
        (answer['message'] as string | undefined) ??
          (answer['error'] as string | undefined) ??
          `${res.status}`,
        answer['error'] as string | undefined,
        Array.isArray(answer['running']) ? (answer['running'] as HistoryClearBlocker[]) : [],
      );
    }
    return answer;
  };
  return {
    preview: async () => HistoryClearPreview.parse(await call('GET')),
    clear: async (selection) =>
      HistoryClearResponse.parse(await call('POST', { confirm: true, selection })),
  };
}

const sizeOf = (bytes: number) =>
  bytes >= 2 ** 20
    ? `${(bytes / 2 ** 20).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The counts in words, the ones that are not zero. */
export function countsInWords(c: HistoryClearCounts): string[] {
  return [
    c.projects > 0 && plural(c.projects, 'project'),
    c.tasks > 0 && plural(c.tasks, 'task'),
    c.agents > 0 && plural(c.agents, 'agent'),
    c.questions > 0 && plural(c.questions, 'question'),
    c.proposals > 0 && plural(c.proposals, 'card'),
    c.deliverables > 0 && plural(c.deliverables, 'deliverable'),
    c.areas > 0 && plural(c.areas, 'area'),
    c.jobs > 0 && plural(c.jobs, 'job'),
    c.panels > 0 && plural(c.panels, 'dashboard panel'),
    c.events > 0 && plural(c.events, 'event'),
    c.transcriptChunks > 0 && plural(c.transcriptChunks, 'transcript chunk'),
  ].filter((x): x is string => typeof x === 'string');
}

const nothing = (c: HistoryClearCounts) => Object.values(c).every((n) => n === 0);

type State =
  | { kind: 'loading' }
  | { kind: 'remote' }
  | { kind: 'unavailable' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; preview: HistoryClearPreview };

export function ClearHistory({ token, api: injected }: { token: string; api?: ClearHistoryApi }) {
  const [api] = useState<ClearHistoryApi>(() => injected ?? createClearHistoryApi(token));
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<HistoryClearResponse>();
  const [failure, setFailure] = useState<{ message: string; running: HistoryClearBlocker[] }>();

  const load = useCallback(
    (cancelled: () => boolean = () => false) =>
      api.preview().then(
        (preview) => {
          if (!cancelled()) setState({ kind: 'ready', preview });
        },
        (error: unknown) => {
          if (cancelled()) return;
          if (error instanceof ClearHistoryApiError && error.code === 'remote_control') {
            setState({ kind: 'remote' });
          } else if (error instanceof ClearHistoryApiError && error.status === 404) {
            setState({ kind: 'unavailable' });
          } else setState({ kind: 'error', message: (error as Error).message });
        },
      ),
    [api],
  );

  useEffect(() => {
    let stop = false;
    void load(() => stop);
    return () => {
      stop = true;
    };
  }, [load]);

  const clear = async (selection: HistoryClearSelection) => {
    setBusy(true);
    setFailure(undefined);
    setResult(undefined);
    try {
      setResult(await api.clear(selection));
      setConfirming(false);
      await load();
    } catch (error) {
      setFailure({
        message: (error as Error).message,
        running: error instanceof ClearHistoryApiError ? error.running : [],
      });
      setConfirming(false);
      await load();
    } finally {
      setBusy(false);
    }
  };

  const preview = state.kind === 'ready' ? state.preview : undefined;
  const words = preview ? countsInWords(preview.counts) : [];

  return (
    <section className="set-section" aria-label="Clear history">
      <div className="set-head">
        <h2 className="set-title">Clear history</h2>
      </div>
      <p className="set-intro">
        Deletes for good every finished project (completed or archived) and every finished
        standalone task, with their agents, questions, chats, transcripts and events. Running
        projects keep their whole history; the Harmonizer and its chat stay; nothing on disk outside
        the database is touched. A backup is taken first.
      </p>
      {state.kind === 'loading' && <p className="set-muted">Counting what would go…</p>}
      {state.kind === 'remote' && (
        <p className="set-note" role="note">
          History is cleared on the Mac itself.
        </p>
      )}
      {state.kind === 'unavailable' && (
        <p className="set-note" role="note">
          This Mission Control cannot clear its history; update it to do it here.
        </p>
      )}
      {state.kind === 'error' && (
        <p className="set-error" role="alert">
          Could not count what would go: {state.message}
        </p>
      )}
      {preview && nothing(preview.counts) && (
        <p className="set-muted">Nothing to clear: no finished projects or tasks.</p>
      )}
      {preview && !nothing(preview.counts) && (
        <>
          <p className="set-muted" aria-label="what would be removed">
            Would remove {words.join(', ')}
            {preview.counts.bodiesFreed > 0
              ? `; ${plural(preview.counts.bodiesFreed, 'body', 'bodies')} would be free again`
              : ''}
            . The database is {sizeOf(preview.bytes)} now.
          </p>
          {preview.running.length > 0 && (
            <div role="note" className="set-note">
              Still running, so the history cannot be cleared yet:
              <ul className="set-backups" aria-label="still running">
                {preview.running.map((b) => (
                  <li key={b.id}>{b.label}</li>
                ))}
              </ul>
            </div>
          )}
          {!confirming ? (
            <div className="set-actions">
              <button
                type="button"
                className="set-secondary"
                disabled={busy || preview.running.length > 0}
                onClick={() => {
                  setConfirming(true);
                  setResult(undefined);
                  setFailure(undefined);
                }}
              >
                Clear history…
              </button>
            </div>
          ) : (
            <div className="set-actions" role="group" aria-label="confirm clearing the history">
              <span>
                Delete {words.slice(0, 2).join(' and ')} and everything under them for good?
              </span>
              <button type="button" disabled={busy} onClick={() => void clear(preview.selection)}>
                {busy ? 'Clearing…' : 'Delete for good'}
              </button>
              <button
                type="button"
                className="set-secondary"
                disabled={busy}
                onClick={() => setConfirming(false)}
              >
                Cancel
              </button>
            </div>
          )}
        </>
      )}
      {result && (
        <p className="set-muted" role="status">
          {nothing(result.counts)
            ? 'Nothing was cleared.'
            : `Cleared ${countsInWords(result.counts).join(', ')}. The database went from ` +
              `${sizeOf(result.bytesBefore)} to ${sizeOf(result.bytesAfter)}` +
              (result.backup ? `; the copy from before is backups/${result.backup}.` : '.')}
        </p>
      )}
      {failure && (
        <div className="set-error" role="alert">
          Not cleared: {failure.message}
          {failure.running.length > 0 && (
            <ul className="set-backups">
              {failure.running.map((b) => (
                <li key={b.id}>{b.label}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
