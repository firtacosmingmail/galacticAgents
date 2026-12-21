# GalacticAgents — Task board

Local, file-based task management. One file per phase; each phase file lists its purpose, references, design notes, an execution order (waves that can run in parallel) and the tasks with status, dependencies and acceptance criteria. The ticket flow is in `/CLAUDE.md`.

## Phase overview

| Phase | File | Status | Tasks | Current task |
|---|---|---|---|---|
| 0 — Foundations | `PHASE_0_FOUNDATIONS.md` | done (2026-09-30) | 18/18 | — |
| 1 — Agent runtime and adapters | `PHASE_1_AGENT_RUNTIME.md` | done (2026-10-01) | 38/38 | — |
| 2 — Hierarchy | `PHASE_2_HIERARCHY.md` | done (2026-10-02) | 22/22 | — |
| 2.5 — Minimal side panel | `PHASE_2.5_MINIMAL_PANEL.md` | done (2026-10-03) | 10/10 | — |
| 3 — Solar system scene | `PHASE_3_SOLAR_SYSTEM_SCENE.md` | done (2026-10-03) | 12/12 | — |
| 4 — Living overlays | `PHASE_4_LIVING_OVERLAYS.md` | done (2026-10-04) | 14/14 | — |
| 5 — Panel polish and scene integration | `PHASE_5_PANEL_POLISH.md` | done (2026-10-04) | 7/7 | — |
| 6 — Planet zoom and structure | `PHASE_6_PLANET_ZOOM.md` | done (2026-10-05) | 7/7 | — |
| 7 — Remote and mobile access | `PHASE_7_REMOTE_MOBILE.md` | done (2026-10-12) | 7/7 | — |
| 8 — Hardening (ongoing) | `PHASE_8_HARDENING.md` | in progress (branch `phase-8`, merged into `main` 2026-10-07) | 34/36 | P8-35 (P8-31–P8-34 done on `p8-31-perf-clear-history`, awaiting merge) |
| 9 — Deliverables | `PHASE_9_DELIVERABLES.md` | done (2026-10-12) | 17/17 | — |
| 10 — Long-term projects, area moons and recurring jobs | `PHASE_10_LONG_TERM_PROJECTS.md` | done (2026-10-27; merged into `phase-10`, then into `phase-11`, merged into `main` 2026-11-04) | 8/8 | — |
| 11 — More AI providers (Codex, Antigravity) | `PHASE_11_AI_PROVIDERS.md` | done (2026-11-04; `p11-1-ai-providers` and `p11-2-fixes` merged into `phase-11`, merged into `main` 2026-11-04) | 15/15 | — |
| 12 — Steward launch flags (`--chrome`) | `PHASE_12_LAUNCH_FLAGS.md` | done (2026-11-06; branch `agent-launch-flags`) | 10/10 | — |
| 13 — Waykeeper approvals | `PHASE_13_WAYKEEPER_APPROVALS.md` | feature done (2026-11-11); follow-up P13-09–P13-12 done (2026-11-14); auto mode P13-13–P13-18 done (2026-11-14); switch from the phone P13-19 and git pushes in Auto P13-20 done (2026-11-15); a push or a PR is not publishing P13-21 and outward steps last P13-22 done (2026-11-16); Auto approves everything, sends and spends need a grant P13-23–P13-31 (P13-23–P13-28 done 2026-11-18, P13-29–P13-31 done 2026-11-19); a job approved to publish publishes in Auto P13-32 done (2026-11-19); a chat line taken as a send-card answer is not task words P13-33 done (2026-11-19); a conflicting grant is reconciled with Cosmin P13-34 done (2026-11-19) | 34/34 | — |
| 14 — "Allow similar" per reason | `PHASE_14_ALLOW_SIMILAR.md` | feature done (2026-11-09; branch `agent-allow-similar-reasons`); follow-up todo | 10/11 | P14-09 |
| 15 — Project dashboard | `PHASE_15_DASHBOARD.md` | done (2026-11-14) | 11/11 | — |

Phases run in order 0 → 1 → 2 → 2.5 → 3 → 4 → 5 → 6 → 7 → 9 → 10 → 11 → 12 → 13 → 14 → 15; Phase 8 tasks are picked whenever their dependencies are met. Phase 7 depends on Phase 5, not on Phase 6. Phase 9 (deliverables) needs Phase 5 and the Phase 8 tasks P8-02, P8-03, P8-06 and P8-11; it does not wait for P7-06.

Keep this table in sync with the header lines of each phase file whenever a task changes status.

## Task IDs

`P<phase>-<nn>` (Phase 2.5 uses `P25-nn`). IDs are stable; never renumber. New tasks discovered during implementation are appended to the phase file with the next free number and a "(added <date>)" note.

## Task statuses

`todo` → `in progress` → `done (<date>)`, plus `blocked (<reason>)` and `dropped (<reason>)`.

## Notes

Run logs, spike findings and checklists referenced by tasks live in `docs/tasks/notes/<task-id>-<slug>.md`.
