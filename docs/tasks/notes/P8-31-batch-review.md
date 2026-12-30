# P8-31–P8-34 batch review (2026-12-18)

Branch `p8-31-perf-clear-history`.

## Why the app was slow (measured before the fix)

Headless Chrome against the live server (list mode, 60 s): each live event blocked the page 50–120 ms; 87 messages cost 4.4 s of React rendering. The snapshot is 13.6 MB (all agents, tasks and questions, finished work included). Causes: every event produced a new `world` and 69 components subscribed to all of it (P8-31); each render re-parsed every chat line's Markdown (P8-32); `agentsFor` scanned all agents once per row (P8-33). The cost grew with the history, which P8-34 lets Cosmin clear.

## Before / after (same replayed stream)

The live system was idle, so both builds were served the same captured snapshot (13.6 MB) and the same last 300 real events at one every 400 ms, with the panel in list mode, for 135 s.

| | main (before) | batch (after) |
|---|---|---|
| Long tasks (> 50 ms) | 266 | 1 (the first render of the snapshot) |
| Main-thread time in long tasks | 16.7 s | 0.37 s |
| React rendering (inclusive) | 17.6 s | 1.8 s |
| Markdown parsing | 7.4 s | not in the profile |
| `agentsFor` | 4.5 s | not in the profile |
| JS heap at the end | 69 MB | 38 MB |

The 3D scene was not measured: headless Chrome draws it without a GPU.

## Gates

`pnpm build`, `typecheck`, `lint` and `format:check` all pass. Protocol, desktop and web tests all pass, and so does every server test except one: `src/brains/waykeeper/processes.test.ts` › "lists the leftover dev server…" (`ports: []`). It fails the same way on `main` (checked 2026-12-18), so it was not caused by this batch → P8-35.

## Review findings (independent reviewer, clear history)

1. The confirmed counts did not bind the clear: work that finished while the dialog was open, or during the pre-clear backup, was deleted without having been shown. Fixed: the POST carries the confirmed selection, and only its intersection with a fresh selection is deleted.
2. A fold failure before and after the clear was tolerated, which switched the replay check off. Fixed: any fold failure refuses the clear.
3. Foreign-key violations that existed before the clear blocked every clear. Fixed: only new violations count.
4. Lines for drift in standalone work that existed before the clear carried no values. Fixed.

Nothing on the normal path deletes data that should be kept. The reviewer checked the selection, the event attribution, commit and rollback, the log-id renewal, the reconnect and the busy check.

## Left for later

- About 50 smaller components still read the whole `world`, and the status views take a full `WorldState`. Not visible in the profile after the fix.
- Per-row scans in `nav-model.ts` (`stewardCount`, `projectItem`) and `status-model.ts` (`questionsOfAgents`). Not visible in the profile after the fix.
- Two questions carry `meta.grantConflictResolved` written without an event (log drift found on the real database) → P8-36.
- Kept Harmonizer events and questions still name removed ids; they fold to nothing. The Harmonizer is not told about a clear.
