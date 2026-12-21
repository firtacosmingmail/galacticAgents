# Phase 8 — Hardening, cost and polish (ongoing)

**Current task:** P8-35 (next in the backlog) · **Task status:** P8-31–P8-34 done (branch `p8-31-perf-clear-history`, awaiting merge); P8-35, P8-36 todo
**Phase status:** in progress (34/36 done) — on branch `phase-8`, cut from `phase-7`; merged into `main` on 2026-10-07; open as the ongoing backlog — P8-18 to P8-21 merged into `main` on 2026-10-18, P8-22 on branch `p8-22-count-sets-once`

> Keep the two lines above current. The ticket flow is described in `/CLAUDE.md` and `docs/tasks/README.md`.

## Purpose

An ongoing backlog rather than a sequential phase: dollar budgets, retention/compaction, backups, crash drills, scene smoke tests, the optional desktop shell, and the deferred adapters (ACP for a second runtime, PTY for arbitrary CLIs). Tasks here can be picked any time after their dependencies are met; most can run in parallel with each other.

## Entry criteria

- Per task (see dependencies). Nothing here blocks Phases 3–7.

## References

- `IMPLEMENTATION_PLAN.md` → Phase 8; corner cases 3, 5, 8, 22, 33, 34.
- `TECHNOLOGY.md` §2.3 (Tauri), §3.2 (ACP adapter requirements), §3.3 (PTY adapter), §5.4 (caps → budgets), §6.2 (streams and retention).
- `SPEC.md` decision 5 (future runtimes), 17 (billing), 18 (budgets later).

## Design notes for implementation

- Budgets need reliable cost reporting (P1-08 finding); if cost is unavailable for subscription sessions, budgets apply to API-billed agents only and the UI says so.
- Compaction applies to `transcript_chunks` only; the `events` stream stays intact for resume and replay.
- The ACP adapter must advertise `elicitation.form`, map `request_permission` to permission-kind questions, not advertise `fs/*` or `terminal/*` unless implemented, and pass the same conformance suite.
- The PTY adapter cannot resume; status is heuristic; questions are best-effort.

## Execution order

All tasks are independent of each other; suggested priority order: P8-04 → P8-02 → P8-01 → P8-05 → P8-03 → P8-07 → P8-08 → P8-06. Added from the P8-04 drills (2026-10-05): P8-10 (brains stopped by the wall-clock cap) first, then P8-09, then P8-11.

## Tasks

### P8-01 — Dollar budgets per project/task
- **Status:** done (2026-10-05) · **Depends on:** P2-17, P1-08 · **Parallel with:** all
- Budget fields on projects/tasks; cost aggregation from `agent.finished(cost)`; Harmonizer warns at a threshold and refuses spawns beyond the budget (tool error + user message); budget editing in settings/cards.
- **Acceptance:** tests with fake costs; the refusal is visible in the Harmonizer chat.

### P8-02 — Transcript retention and compaction
- **Status:** done (2026-10-05) · **Depends on:** P1-06, P2-13 · **Parallel with:** all
- Retention policy for `transcript_chunks` (by age and by archived project); scheduled compaction; `events` untouched; VACUUM strategy.
- **Acceptance:** compaction runs on a fixture DB; resume from `lastEventId` and the scrubber still work afterwards.

### P8-03 — Backups, export and import of the map
- **Status:** done (2026-10-06) · **Depends on:** P2-13 · **Parallel with:** all
- Scheduled SQLite backups (online backup API); export/import of projects, tasks, bodies and history as JSON; restore procedure documented.
- **Acceptance:** export → wipe → import reproduces the map and history.

### P8-04 — Crash recovery drills
- **Status:** done (2026-10-05) · **Depends on:** P2-16 · **Parallel with:** all
- Scripted drills: `kill -9` mid-project, reboot the machine, unplug the network during a Steward run, disk full on write; record outcomes and fix findings; add the reproducible ones to CI.
- **Acceptance:** drill log in `docs/tasks/notes/P8-04-drills.md`; no data loss or duplicate spawns in any drill.

### P8-05 — Playwright scene and panel smoke tests
- **Status:** done (2026-10-06) · **Depends on:** P5-05 · **Parallel with:** all
- Headless Chromium smoke tests: app loads, snapshot renders, a fake-adapter project shows bodies and satellites, inbox answer flow works; screenshot diffs for the scene at a fixed seed.
- **Acceptance:** suite in CI using the fake adapter.

### P8-06 — Tauri 2 desktop shell
- **Status:** done (2026-10-06) · **Depends on:** P7-01 · **Parallel with:** all
- Wrap the web UI in Tauri 2: tray icon with status, auto-start option, server lifecycle managed by the shell, notifications via the OS.
- **Acceptance:** `.app` bundle runs the same UI against the local server.

### P8-07 — ACP adapter (Codex / Gemini CLI / claude-agent-acp)
- **Status:** done (2026-10-07; conformance 22/22 against claude-agent-acp 0.86.0, isolated settings by default; codex-acp and Gemini not checked) · **Depends on:** P1-13, P1-04 · **Parallel with:** all
- Official TypeScript ACP SDK client; `initialize` capability set documented (advertise `elicitation.form`; no `fs/*`/`terminal/*` unless implemented); `session/new|prompt|update|cancel|load`; `request_permission` → permission-kind; `elicitation/create` → clarification-kind; fake ACP agent script for the conformance suite; runtime selection in spawn options and settings.
- **Acceptance:** conformance suite green against the fake ACP agent in CI and against one real ACP runtime locally.

### P8-08 — PTY adapter for arbitrary CLIs
- **Status:** done (2026-10-06) · **Depends on:** P1-13, P1-04 · **Parallel with:** all
- `node-pty` spawn, xterm.js view in the Steward panel, heuristic status (activity, exit code, prompt detection), best-effort question detection, no resume (shown `interrupted` with restart).
- **Acceptance:** conformance suite green for the subset the interface marks optional; a shell-script "agent" runs end to end.

### P8-09 — Storage health in the panel (added 2026-10-05)
- **Status:** done (2026-10-06) · **Depends on:** P8-04 · **Parallel with:** all
- From the P8-04 disk-full drill (`notes/P8-04-drills.md`, finding F2): the server now holds the agent events it cannot write and writes them when space returns, but the user only sees refused actions as generic 500 errors. Add a storage state to the status stream (writes failing since, agent events waiting), a "disk full — N agent events waiting" banner in the panel, and `507 storage_full` ("the disk is full") for REST and WebSocket actions the storage refuses. SPEC decision 99. The push notification first planned here is deferred (SPEC decision 104): whether a full disk should also send a push / desktop notification is the 2026-10-06 open question in SPEC §8; meanwhile none.
- **Acceptance:** with the drill's full disk, the panel shows the banner within a second, a refused action says the disk is full, and the banner clears when the held events are written.

### P8-10 — Brains and the wall-clock cap (added 2026-10-05)
- **Status:** done (2026-10-06) · **Depends on:** P2-17 · **Parallel with:** all
- From the P8-04 network drill (finding F5): the per-agent wall-clock cap (default 2 h) also stops the Harmonizer and Waykeepers, idle time included — an idle Harmonizer fails with `failed(reason: cap)` once the cap has passed since its spawn and is replaced with a fresh session; a Waykeeper fails every two hours. Decided by Cosmin (2026-10-06): the wall-clock cap applies to Stewards only; brains are bounded by the hierarchy and their tool-call cap and fix in `CapsEnforcer` with a test.
- **Acceptance:** a brain idle past the wall-clock cap keeps running; Stewards are still stopped by it.

### P8-11 — A CLI forked just before a kill (added 2026-10-05)
- **Status:** done (2026-10-06) · **Depends on:** P8-04 · **Parallel with:** all
- From the P8-04 kill-at-any-moment drill (residual R3, seen once): a child the supervisor forked in the instant before the server was killed can run with no PID-table row, so `reconcile()` never takes it. Record a launch intent (agent, command, time) before the spawn, and at startup take a marked (`GALACTIC_AGENT_ID`) orphan of such an intent's agent started in that window, with the same safety rules as P4-14.
- **Acceptance:** a drill that kills the server between the fork and the row (fault injection) leaves no process of the killed run.

### P8-12 — Push bookkeeping on a full disk (added 2026-10-06)
- **Status:** done (2026-10-06) · **Depends on:** P7-04, P8-09 · **Parallel with:** all
- Found while building P8-09: `PushService.deliver` calls `markSent` inside the send's `try`, so on a full disk a delivered push fails `markSent`, is treated as a network error and is sent again (up to three attempts). Separate delivery from bookkeeping; a bookkeeping failure must never re-send.
- **Acceptance:** with SQLITE_FULL on the push bookkeeping, each push is delivered once; a test proves it.

### P8-13 — Slash-command autocomplete in the composer (added 2026-10-07)
- **Status:** done (2026-10-07) · **Depends on:** P5-06, P8-07 · **Parallel with:** P8-14, P8-15
- Cosmin's request: as in the Claude terminal, typing `/` at the start of a message opens a list of the slash commands the agent being talked to supports (its skills and plugin commands, as its runtime reports them — the Claude SDK's supported commands; ACP's available commands; none for terminal agents), filtered as the user types; arrows move, Tab/Enter inserts, Esc closes. Works in every composer (Harmonizer chat, Waykeeper chat, Steward clarification box where sending is allowed), keyboard and touch, accessible (combobox/listbox).
- **Acceptance:** with the fake adapter reporting commands, `/` lists them, typing filters, Enter inserts the command; a runtime with no commands shows nothing; axe clean.

### P8-14 — Message history with ↑ in an empty composer (added 2026-10-07)
- **Status:** done (2026-10-07) · **Depends on:** P5-02 · **Parallel with:** P8-13, P8-15
- Cosmin's request: pressing ↑ in an empty composer recalls the user's previous messages to that agent (newest first), ↓ walks forward and back to empty, as in a terminal; editing a recalled message and sending sends the edited text; a draft is never lost (↑ only when the composer is empty or showing a recalled entry).
- **Acceptance:** ↑/↓ walk the user's own sent messages for that conversation; non-empty drafts are untouched; tests.

### P8-15 — Hidable navigation sheet on phones (added 2026-10-07)
- **Status:** done (2026-10-07) · **Depends on:** P7-03, P4-10 · **Parallel with:** P8-13, P8-14
- Cosmin's request: on the phone, the left navigation (Harmonizer, projects, asteroids — the agents sheet) becomes a sheet that slides in from the left edge and hides again: a button in the top bar, an edge swipe, tap outside or Esc to close; it closes after a selection; desktop layout unchanged; reduced motion respected; focus trapped while open.
- **Acceptance:** on a phone-sized viewport the sheet is hidden by default, opens from the button and the edge swipe, closes on selection/outside tap/Esc; e2e or jsdom tests; axe clean.

### P8-16 — Shorter asteroid names in the scene (added 2026-10-12)
- **Status:** done (2026-10-12) · **Depends on:** P3-07 · **Parallel with:** —
- Cosmin's request: "make the names of the asteroids smaller, similar to the ones used for the planets and moons." The labels share one font size; an asteroid's label shows its task's title (up to 32 characters) where a planet or moon shows a project's usually short name. An asteroid's label title is cut at 16 characters with "…"; the tooltip keeps the whole title; planets and moons unchanged.
- **Acceptance:** an asteroid's label title is at most 16 characters; a planet's or moon's still up to 32; tests.
- **Done:** `ASTEROID_TITLE_MAX` in `scene/labels/label-model.ts`; tests in `label-model.test.ts` and `labels-ui.test.tsx`; `notes/P3-07-labels.md` updated.

### P8-17 — Reply to a message in the chat (added 2026-10-14)
- **Status:** done (2026-10-14) · **Depends on:** P25-01, P2-18, P9-14 · **Parallel with:** —
- Cosmin's request: "In the chat with the harmonizer, I want to be able to reply to questions or messages from the history. When replying, do not create a new subchat, but just mark in the UI that the message is a response to another message, by displaying a part of it above my message, similar to how WhatsApp manages this feature. When I click the replied message, it should scroll to the original message. When replying I want the message to carry the context of the message I replied to."
- Cosmin's answers (2026-10-14): a reply to an **open clarification question** answers it (the normal answer path, the asking agent gets it at once) and shows in the chat as his message quoting the question; a reply to a **permission request** is only a message to the Harmonizer quoting it — the card's buttons alone decide it (never an LLM, decision 7).
- Every line of the chat (the user's messages, the agent's replies, reports and notices, question and proposal cards) offers **Reply**; the composer shows the quoted line (who, an excerpt, ×; Esc cancels); the sent message shows the quote above it; clicking the quote scrolls to the original (paging back as needed) and highlights it, or says it is no longer in the history. No sub-thread. The server resolves what was quoted from the log (never trusts a client's text), stores it on `message.sent.replyTo`, and the brain's turn prompt carries the quoted context.
- **Acceptance:** reply to a message, to an agent's reply, to a clarification (answers it) and to a permission card (does not decide it); the quote shows above the sent message on the Mac and the phone; clicking it scrolls to the original; the Harmonizer's turn prompt carries the quoted text; a stale or foreign target is refused; tests (protocol, routes, wake prompt, jsdom + axe, e2e).
- **Done:** SPEC decision 139. Protocol `reply.ts` (`ReplyRef`, `ReplyQuote`, `REPLY_QUOTE_MAX`, the thread-card rules `threadShowsQuestion` / `threadShowsProposal` / `questionOwner`, now shared by the panel and the server); `SendBody.replyTo`, `message.sent.replyTo` (also on `ChatMessage`, `ConversationEntry`), `question.answered.repliedIn` — no migration. Server: `runtime/reply-target.ts` resolves the target for `POST /api/agents/:id/send` (400 `reply_target`, 409 `reply_target_gone`); an open clarification is answered first (409 `stale` → nothing sent), a permission never; `wake.ts` renders `the user said (replying to …: "…"): "…"` / `the user answered q-… (…) by replying: "…"` and skips the `question.answered` line for the chat's own brain (`repliedIn`). Web: `panel/chat/Reply.tsx` (Reply action, quote bar, quote block), `Conversation.tsx` (jump with paging back, highlight, "no longer in the history"). Tests: `protocol/src/reply.test.ts`, `events.test.ts`, `rest.test.ts`; `server/src/http/reply-routes.test.ts`, `brains/wake.test.ts`; `web/src/panel/chat/reply.test.tsx` (axe); `e2e/tests/10-chat-replies.spec.ts`. Review: `notes/P8-17-review.md` (answer only when the message can be sent, idempotent retry on `answerId`, the jump's paging bounded on failure and on unmount, a redelivered reply keeps its quote).

### P8-18 — One screen at a time on phones (added 2026-10-18)
- **Status:** done (2026-10-18) · **Depends on:** P8-15, P7-03, P4-10 · **Parallel with:** P8-19, P8-20, P8-21
- Cosmin's request: "I want the design on mobile to have only one screen on … either the chat box with the selected agent, harmoniser, or a way keeper, or the inbox." At phone width (≤760px) the chat fills the screen; an Inbox button with a dot and a Managed-agents button in the top bar open full-screen views closed with ✕ or Back; the composer draft survives; with the scene shown the docked chat stays as today; desktop and tablet unchanged.
- **Design / plan:** `docs/superpowers/specs/2026-10-18-question-sets-and-phone-single-screen-design.md` (Part 2), `docs/superpowers/plans/2026-10-18-phone-single-screen.md`.
- **Acceptance:** the plan's tests and e2e; SPEC decision 140; axe clean.
- **Done:** SPEC decision 140 (§4.2 line; amends 67, 71, 75, 94, 117); TECHNOLOGY paragraph after P8-15's. Web: `panel/phone-view.ts` (module store + own history entry, `usePhoneView`, `openPhoneView`, `openPhoneViewWhenReady`, `closePhoneViewThen`, `useCurrentPhoneView`), `panel/PhoneFullView.tsx` (modal dialog over `.pnl-body`), `Panel.tsx` (phone list mode: dock fills, not collapsible, no side column in the stack; `ManagedAgentsSection` / `InboxSection` split out of `SideColumn`; sheet and view exclude each other), `TopBar.tsx` (compact bar: Managed agents + Inbox with a count dot on every page; the menu's Show/Hide inbox and managed agents removed), `inbox-reveal.ts` and `notifications/focus.ts` open the inbox view on a phone, `Inbox` `withHead`, `SceneOffer` a landmark. Tests: `phone-view.test.tsx`, `phone-single-screen.test.tsx` (axe), `TopBar.test.tsx`, updates in `docked-chat`, `nav-sheet`, `inbox-closed`, `panel-tweaks`; e2e `e2e/tests/11-phone-single-screen.spec.ts`. Plan rulings in the branch's final message.

### P8-19 — Question sets: protocol, domain, routes, brain tools (added 2026-10-18)
- **Status:** done (2026-10-18) · **Depends on:** P2-03, P2-18, P7-05, P9-14, P8-17 · **Parallel with:** P8-18
- Cosmin's request: when a Waykeeper or the Harmonizer needs several answers at once (clarifications on a plan), they arrive as one set answered step by step — options, a write-in answer, skip, review, send all at once; drafts kept on the server. Supervisors answer what they can from context and pass the rest up (option B, 2026-10-18). Sets are question rows sharing `context.set`; no migration.
- **Design / plan:** spec Part 1, `docs/superpowers/plans/2026-10-18-question-sets.md` Tasks 1–4.
- **Acceptance:** the plan's tests; one wake per delivery; SPEC decision 141; TECHNOLOGY §5.3.
- **Done:** SPEC decision 141 and a §2.6 paragraph; TECHNOLOGY §5.3 (sets as grouped rows, drafts in `meta.draft`, why no migration, one transaction per send, supervisor partial answer + pass-up); IMPLEMENTATION_PLAN Phase 8. Protocol `question-set.ts` (`QUESTION_SET_LIMITS`, `QuestionSetRef`, `SetAnswer`, `SetQuestionInput`, `renderSetAnswer`, `checkSetAnswer`, `setOf`, `questionSetRows`, `draftOf`, `answerDetailOf`, `SKIPPED_ANSWER`), `QuestionContext.set` / `multiSelect`, `question.answered.detail`, `question.drafted`, the four command inputs and REST bodies — no migration. Server: `Commands.openQuestionSet`, `answerQuestionSet` (the user's send resolves every row they hold in one transaction; an agent answers what it holds and escalates the rest it holds one level up in the same transaction), `draftQuestion`, `dismissQuestionSet`; single-question paths refuse set rows; routes `POST /api/question-sets/:id/answer`, `/dismiss`, `POST /api/questions/:id/draft` (web client in `console/api.ts`); brain tools `ask_questions` and `answer_question_set` (`brains/common-tools.ts`, both brains), `answer_question` / `escalate` refusals naming `answer_question_set`, wake lines with "question i of n in set …", both prompts. Tests: `protocol/src/question-set.test.ts`, `events.test.ts`, `rest.test.ts`, `interfaces.test.ts`; `server/src/domain/question-sets.test.ts`, `http/question-set-routes.test.ts`, `http/reply-routes.test.ts`, `brains/common-tools.test.ts`, `brains/wake.test.ts`, `brains/runner.test.ts` (one turn per delivery).

### P8-20 — Steward multi-question asks as one set (added 2026-10-18)
- **Status:** done (2026-10-18) · **Depends on:** P8-19 · **Parallel with:** P8-21
- A Steward's `AskUserQuestion` (Agent SDK) or ACP form with several questions opens one set instead of separate questions asked one after another; multi-select is native; the Steward is held until every question is resolved.
- **Plan:** Task 5. **Acceptance:** adapter tests and conformance.
- **Done:** TECHNOLOGY §3.1 mapping and §3.2 clarifications paragraphs (one set, multi-select native, held until every question is resolved; a single question and an ask beyond the limits keep the old path); `adapters/README.md`. Adapters: `adapters/question-set.ts` (`AGENT_SET_TITLE` "Questions from the Steward", `fitsQuestionSet`, `setTitle`); `claude-sdk-adapter.ts` `askUserQuestion` opens every question at once with `question.set = {qs-<uuid>, index, total, title}` and `multiSelect`, waits for all (`Promise.all`), any dismissed row refuses the call, an interrupt returns interrupted; `acp-adapter.ts` `elicit` does the same for a form of several fields (title from `requestedSchema.title`), a skipped row left out of the content, a "choice — text" answer read by its choice, an unreadable one left out with a transcript line (never re-asked one by one); `mapping.ts` `FormField.multiSelect`; the fake adapter's `ask_set` step, several pending questions per session and the `asks-set` scenario (also in `fake-acp-agent.mjs`). Server: `openFromNeedsInput` validates the set ref (limits, clarification only; an invalid one opens a plain question) and joins an open sibling's holder, so a Steward's set keeps together with the normal routing (its Waykeeper first). Conformance: optional `askSet` prompt — "a multi-question ask is one question set, answered on one send" and "an interrupt while a question set is open cancels every row" (fake, ACP fake agent; a natural-language prompt for the local-only claude-sdk target). Tests: `claude-sdk-adapter.test.ts`, `acp-adapter.test.ts`, `mapping.test.ts`, `domain/question-service.test.ts`, the conformance suite.

### P8-21 — The question-set card (added 2026-10-18)
- **Status:** done (2026-10-18) · **Depends on:** P8-19 · **Parallel with:** P8-20
- The step-through card in the inbox and the asker's chat: progress, options (multi-select), write-in, Back / Skip / Next, review page, "Send N answers", drafts synced across devices, supervisor answers read-only, one inbox item per set, offline queue.
- **Plan:** Tasks 6–7. **Acceptance:** jsdom + axe tests, e2e at desktop and phone size.
- **Done:** SPEC decision 141 extended (the card's behaviour; the builder's choices — limits, the skipped text, the " — " format, the Steward held until every row resolves, the × confirmation, "via" inferred, Skip keeping typed text, offline drafts saved on reconnect, one card in the Steward view and consoles — moved under Claude's calls); TECHNOLOGY §5.3 "Question sets in the panel" and §8 (the harness's real brains); IMPLEMENTATION_PLAN Phase 8. Web: `panel/cards/question-set-model.ts` (`pagesOf`, `resumeIndex`, `canSend`, `toAnswers`, `viaAgentIds`, `groupBySet`, `forDraft`), `QuestionSetCard.tsx` + `question-set-parts.tsx` (pages, progress dots, review, "Send N answers", × with one confirmation, drafts debounced 600 ms / edited rows only / re-saved after an offline stretch, another device's draft taken unless the row is shown and edited, `StaleBanner` on a race); `inbox-model.ts` `questionSet` item (counted once) and `setsHeldBySupervisors`; `state/conversation.ts` one `questionSet` thread card per set (no Reply); `client/answer-queue.ts` set entries (`submitSetAnswer`, `api.answerSet`, same `answerId` on retry), `QueuedAnswer.tsx`; one card per set in `StewardPanelView` and the hierarchy console, read-only rows in `AgentsConsole`; `.qset-*` styles. Server (dev only): `runtime/harness-brains.ts`, `BrainRunner.callTool`, `POST /dev/harness/brains/waykeeper` and `/dev/harness/brains/:id/tool` (protocol `HarnessBrainWaykeeperBody`, `HarnessBrainToolBody`). Tests: `question-set-model.test.ts`, `question-set-card.test.tsx` (axe), `Inbox.test.tsx`, `conversation.test.ts`, `offline-answers.test.tsx`, `thread-inbox.test.tsx`, `StewardPanelView.test.tsx`, `HierarchyConsole.test.tsx`, `AgentsConsole.test.tsx`; `server/src/runtime/harness-brains.test.ts`; `e2e/tests/12-question-sets.spec.ts` (desktop and 390×844: a Waykeeper brain's three questions, one answered by the Harmonizer, two on one card, a reload mid-way, a skip, one turn with both answers). Review: `notes/P8-19-review.md` (P8-19–P8-21; follow-up P8-22).

### P8-22 — Count a question set once in the scene's beacons and the agent cards (added 2026-10-18)
- **Status:** done (2026-10-19) · **Depends on:** P8-21 · **Parallel with:** P8-18
- Found in the P8-21 review: the inbox, the top bar and the status counts take a set as one waiting item (`waitingForUserCount`), but the scene's question beacons and the managed-agents cards' "open questions" number still count each row of a set, so a three-question set lights as three questions there. Count a set once in both (a set's rows share `context.set.id`), with its "<n> questions" label where a count is shown.
- **Acceptance:** web unit tests for the beacon and agent-card models (a 3-row set counts once, a single question still counts once, a set split between the user and a supervisor counts once per holder side as the inbox does); the scene probe or a scene test shows one beacon for a set; SPEC decision 141 notes it.
- **Done:** SPEC decision 141 extended. Web: `panel/question-count.ts` (`questionItems` — a set once per holder side — and `openQuestionsLabel`), used by `AgentCards.tsx`'s badge; `scene/beacons/beacon-model.ts` collapses a set's user-held rows into one beacon (`setId`, `setSize` on `BeaconSpec`; the hover card's "Questions:" heading, the set's title and "N questions"); `inbox-reveal.ts` `inboxCard` finds a set's card by its rows' ids (`data-question-ids` on `QuestionSetCard`), so clicking the beacon opens it. Tests: `question-count.test.ts`, `beacon-model.test.ts`, `beacons-ui.test.tsx`, `Beacons.test.tsx`, `AgentCards.test.tsx`.

### P8-23 — Say so when macOS refuses the desktop app its project folder (added 2026-10-22)
- **Status:** done (2026-10-22) · **Depends on:** P8-06 · **Parallel with:** —
- Cosmin's report: "It asked me for storage access and I refused them. It crashed after that. Display an error if that is the problem." The repository lives under `~/Documents`, a folder macOS guards per app; refusing the prompt makes the app's Node side die reading the project's `package.json` ("operation not permitted"), and the window only said "The shell's helper stopped". The shell now checks it can read the project before starting its helper, and reads the helper's log when it stops: a refusal shows its own message — what happened, where to allow it (System Settings → Privacy & Security → Files and Folders → GalacticAgents → Documents Folder) and to open the app again — in the window and the menu bar.
- **Acceptance:** Rust unit tests for the message and the log check; the window and the menu show the message after a refusal; DESKTOP.md documents it.
- **Done:** `apps/desktop/src-tauri/src/access.rs` (`check_readable` before the helper starts — the read that also asks macOS the first time; `failure_from_log` when the helper stops; `refused_message`), wired in `main.rs` (`log_path`); shown with the existing `show_failure` (window, menu status line, "!" in the menu bar). Tests: 5 Rust unit tests in `access.rs`, added to `pnpm --filter @galactic/desktop test:rust`; checked by running the built shell against a folder it cannot read at all (review fix: the refusal check now runs before the "not built" check, which a refused folder also fails) and one whose `package.json` cannot be read; the helper's log must show the refusal and the project's path (as given or its real path) on one line. `docs/DESKTOP.md` lifecycle bullet (incl. `tccutil reset`).

### P8-24 — Rename projects and tasks from the side bar (added 2026-11-04)
- **Status:** done (2026-11-04) · **Depends on:** P4-12 · **Parallel with:** all
- Cosmin's request: "I want to be able to rename the projects and the tasks from in the side bar." A project's name was editable only from the controls strip and the console; a task had no name at all — the side bar showed its description, the Steward's whole brief (often 1–3 k characters). The row's "⋯" actions get **Rename**: an inline field, Enter saves, Escape cancels. A project renames its `name`; a task gets a display **title** (`meta.title`, no migration) shown wherever the task is named, its description untouched; an empty title goes back to the description. A task's title alone wakes no agent (a project's name still tells its Waykeeper, as before).
- **Acceptance:** protocol and domain tests for the task title (set, trim, clear, length, refusal on a project); the wake rule skips a title-only edit; web tests for the label and the rename field (save, cancel, clear); SPEC decision 150.
- **Done:** protocol `WORK_NAME_MAX`, `taskTitle`, `taskLabel` (`domain.ts`) and `title` on the control edit body (`rest.ts`, the project `name` now trimmed and capped); `domain/control.ts` merges the title into `meta`; `brains/wake.ts` skips a title-only edit; `RenameField` in `panel/nav-row-actions.tsx` (+ `.pnl-row-rename` in `panel.css`); every view that names a task uses `taskLabel` (navigation, cards, status, history, deliverables, scene labels and hover cards, consoles). Tests: `control.test.ts` (2), `wake.test.ts` (1), protocol `rest.test.ts` and `domain.test.ts` (1 each), `inbox-closed.test.tsx` (3). Gates: build, typecheck, lint, format green; `pnpm test` green except the git-backed server suites (worktrees, merges, copies, drills), which time out in this environment on unchanged `main` too and so does the web console's end-to-end `exit-run.test.tsx` (checked with the change stashed: `workspace/workspaces.test.ts` fails the same 10 of 23, `exit-run.test.tsx` its 1); the rest of the web suite passes (152 files, 1913 tests).

### P8-25 — A reader for Markdown, code, JSON, XML and HTML deliverables (added 2026-11-05)
- **Status:** done (2026-11-05) · **Depends on:** P9-09 · **Parallel with:** all
- Cosmin's request: "I want to be able to parse and display the markdown files beautifully. Same with files that contain code, or xml or json. For HTML files I want to be able to see them parsed like in a browser window or see their code." His choices (2026-11-05): HTML rendered as a **static page** (no scripts, nothing from the network) with a Rendered/Source switch; the panel preview plus an **Expand** button for a large reader; JSON and XML **pretty-printed** with a Formatted/Source switch and line numbers.
- Markdown with GitHub's extensions (tables, task lists, strikethrough, autolinks), its code blocks highlighted, and typography for headings, lists, tables, quotes and rules; code with line numbers; JSON re-indented without parsing its values (a big number stays as written), XML re-indented from an inert parse; invalid JSON or XML shows its source and says so. HTML in a sandboxed frame (no `allow-scripts`, no `allow-same-origin`) whose document carries a CSP that loads nothing from the network, its `meta refresh` removed, its links opening a new tab.
- **Acceptance:** unit tests for the JSON and XML formatters and the HTML frame document; viewer tests for each mode, the switches and the reader; SPEC decision 151 (amending 126); TECHNOLOGY §9.5/§9.6.
- **Done:** `apps/web/src/panel/deliverables/reader-model.ts` (`readerKindOf`, `readerViews`, `formatJson`, `formatXml`, `htmlFrameDocument`, `HTML_FRAME_CSP`, `HTML_FRAME_SANDBOX`); `DeliverableViewer.tsx` (the views and their switch, `TextView`, `HtmlFrame`, `ReaderDialog`, a line-number gutter in `CodeView`, `remark-gfm` and `MarkdownCode`); reading styles in `deliverables.css`; dependency `remark-gfm@4.0.1`. Tests: `reader-model.test.ts` (9), `deliverables.test.tsx` (the HTML test rewritten for decision 151, five new: JSON, invalid JSON, XML, GitHub Markdown, the reader). Gates: build, typecheck, lint, format, test all green (web 2051 tests).

### P8-26 — A configurable app name for the installed app (added 2026-11-07)
- **Status:** done (2026-11-07) · **Depends on:** P7-01 · **Parallel with:** all
- Cosmin's request: "I want the title of the web app to be configurable. In settings I want to be able to set a new title to the web app. This way, when I install the app on the phone it will have a different name." Most important: the label under the icon on the phone's home screen. His approval (2026-11-07) of the description: an **App name** field on the settings page, saved in `config.json`, empty = the default "Galactic"; the server fills it into the manifest (`name`, `short_name`) and the page (`<title>`, `apple-mobile-web-app-title`) when it serves them, so no rebuild is needed; the browser tab follows; the panel header and the menu bar stay; written from this Mac only (decision 51). An installed app keeps its old label until reinstalled (iPhone) or until Chrome refreshes it (Android).
- **Acceptance:** protocol `appName` in `Settings`/`SettingsPatch` (`null` clears); the settings service persists and applies it live; server tests for the page and the manifest with and without a name (escaped in HTML); a settings page test; SPEC decision 153; TECHNOLOGY note.
- **Done:** protocol `AppName`, `DEFAULT_APP_NAME`, `APP_NAME_MAX`, `Settings.appName`, `SettingsPatch.appName` (nullable), `SettingName` `appName`; `config.ts` reads it; `SettingsService` saves, applies (`config.appName`) and clears it, local only; `http/app-name.ts` (`pageWithAppName`, `manifestWithAppName`, `customAppName`) and routes for `/`, `/index.html`, the fallback and the manifest in `app.ts`; the **App name** section on the settings page (`sections.tsx` `APP_NAME`, `validateAppName`). Tests: `app-name.test.ts` (3), `app-static.test.ts` (2), `settings.test.ts` (1), web `settings.test.tsx` (1). SPEC decision 153 (+ §4.6), TECHNOLOGY §2.4 note. Gates: build, typecheck, lint, format, test all green (protocol 192, desktop 79, server 2424 / 13 skipped, web 2052). Not tried on a phone yet.

### P8-27 — Row actions float over the row (added 2026-11-09)
- **Status:** done (2026-11-09) · **Depends on:** P4-12 · **Parallel with:** all
- Cosmin's request: "The options for the asteroids and projects in the left side I want them to be opened on top of the name, not below." His choice (2026-11-09): **float** — the "⋯" actions open as a panel over the row, covering its name, instead of pushing the rows below down. The "⋯" stays visible and closes it; so do Escape and a click outside.
- **Acceptance:** the actions group is positioned over its row (CSS) and the rows below do not move; a click outside the row closes it, a click inside does not; tests for both.
- **Done:** `panel.css` (`.pnl-row` positioned, `.pnl-row-actions` absolute over the row, leaving the "⋯" uncovered, with a shadow); `Navigation.tsx` `NavRow` closes the actions on a `pointerdown` outside the row's line and its actions. Test: `inbox-closed.test.tsx` (1). Gates: build, typecheck, lint, format, test all green (web 2053). Not checked by eye yet.

### P8-28 — Markdown in the chat threads (added 2026-11-20)
- **Status:** done (2026-11-20) · **Depends on:** P8-25 · **Parallel with:** all
- Cosmin's request: "the agents, stewards, waykeepers and the harmoniser often respond in markdown text. When it is displayed it looks weird. I want you to build a markdown interpreter on the chat windows so the responses are displayed nicelly". Design: `docs/superpowers/specs/2026-11-20-ui-tweaks-design.md` §1.
- An agent's line in any chat thread renders as GitHub markdown (react-markdown + remark-gfm, as the deliverables reader); the user's own lines stay plain text; raw HTML never renders; links open in a new tab; code blocks and tables scroll inside the bubble.
- **Acceptance:** web tests: an agent line with `**bold**`, a list, a table and a code block renders `strong`, `li`, `table`, `pre`; a user line with the same text stays literal; `<script>`/HTML in a line is not rendered as an element; a link has `target="_blank"` and `rel="noopener noreferrer"`.
- **Done:** `apps/web/src/panel/markdown/ChatMarkdown.tsx`, `chat-markdown.css`, `safe-link.ts` (moved from `deliverables-model.ts`, re-exported there); `Conversation.tsx` (agent replies and reports), `steward/TranscriptLog.tsx` (text chunks); tests `markdown/ChatMarkdown.test.tsx`, `chat/Conversation.test.tsx`; TECHNOLOGY panel layout notes.

### P8-29 — Resizable side panels (added 2026-11-20)
- **Status:** done (2026-11-20) · **Depends on:** P8-15, P8-18 · **Parallel with:** all
- Cosmin's request: "I want to be able to resize the side panels, inbox, agents and projects, when I drag them. keep a min width though". Design §2.
- The Projects list and the side column (Inbox, managed agents) each get a drag handle on their inner edge: min 220 px, max half the window, arrow keys move it, double-click restores the default, the width is remembered per device. No handles on a phone.
- **Acceptance:** model tests for the clamp (min, max, default) and the stored width (bad or missing storage → default); web tests: dragging and the arrow keys change the width, never below 220 px; double-click resets; no handle in the phone layout.
- **Done:** `apps/web/src/panel/column-widths.ts`, `ColumnHandle.tsx`; `Panel.tsx` (the handles and the grid's variables); `panel.css` (the tracks read `--pnl-nav-col` / `--pnl-side-col`, the handle styles); tests `column-widths.test.tsx`, `Panel.test.tsx`, `docked-chat.test.tsx`; TECHNOLOGY panel layout notes.

### P8-30 — The app name from the phone (added 2026-11-20)
- **Status:** done (2026-11-20) · **Depends on:** P8-26 · **Parallel with:** all
- Cosmin's request: "I want to be able to change the name of the application from the phone". Design §3; SPEC decision 167 (amends 153).
- **Acceptance:** server test: `PATCH /api/settings` with `appName` from a remote client is saved and applied; other settings keep their remote rules; the settings section's text no longer says "Changed only on this Mac".
- **Done:** `apps/server/src/config/settings.ts` (`appName` in `REMOTE_WRITABLE`); `settings.test.ts`; the App name section's text; SPEC decision 167 (153 amended); `docs/REMOTE_ACCESS.md`.

### P8-31 — Events that change nothing keep the world; narrow store subscriptions (added 2026-12-18)
- **Status:** done (2026-12-18) · **Depends on:** — · **Parallel with:** P8-33, P8-34
- Cosmin: "For some time now the application runs very slowly." Measured 2026-12-18 (headless Chrome against the live server, list mode): every live event blocks the page 50–120 ms; 87 messages in 60 s cost 4.4 s of React rendering. Cause: `applyEvent` returns a new `world` for every event (`{ ...state, seq }`), even the ones that change no table (`agent.tool_call`, `agent.idle`, `message.sent`, `message.delivered`, … — the majority of the stream), and 69 components subscribe to the whole `s.world`, so the whole panel re-renders on every event.
- The client store keeps the `world` object (and every slice of it) unchanged by an event that changes no domain state; the last applied `seq` stays available to whatever needs it (resume `lastEventId`, replay, the console), so resume stays correct. Components that re-render for every world change but only need part of it (the chat `Line`/`Bubble`, `App`, `Navigation`, the top bar, the inbox, status views) subscribe to the slices or derived values they use (zustand selectors with `useShallow` or memoised derivations).
- **Acceptance:** protocol/web tests: folding `agent.tool_call`, `agent.idle`, `message.sent`, `message.delivered` leaves `world` (and `world.agents`, `world.tasks`, `world.questions`) referentially equal while the store's seq advances; resume after such events still sends the right `lastEventId`; the conformance test still passes; a render-count test shows a chat line does not re-render on an unrelated event.

### P8-32 — Chat lines and their Markdown render once (added 2026-12-18)
- **Status:** done (2026-12-18) · **Depends on:** — · **Parallel with:** P8-33, P8-34 (done together with P8-31: same files)
- Measured 2026-12-18: re-parsing every agent line's Markdown (react-markdown, P8-28) on every render was the largest single cost (1.9 s in 60 s); `toLocaleTimeString` per line per render another 0.3 s.
- Chat lines (`Line`, `Bubble`, report lines, transcript text chunks) are memoised and re-render only when their own entry changes; `ChatMarkdownView` is memoised on its text; times use one shared `Intl.DateTimeFormat`.
- **Acceptance:** web tests: a new message re-renders only the new line, not the older ones (render counter); the Markdown of an unchanged line is not parsed again; P8-28's tests still pass.

### P8-33 — Agents indexed by task and project (added 2026-12-18)
- **Status:** done (2026-12-18) · **Depends on:** — · **Parallel with:** P8-31, P8-32, P8-34
- Measured 2026-12-18: `agentsFor` (`console/hierarchy/shared.tsx`) filters and sorts every agent; `nav-model.ts` and `status-model.ts` call it once per project and task row, about 200 000 checks per render with 479 agents and 438 tasks.
- One index of agents by task and by project (each list sorted as `agentsFor` sorts it), built once per `world.agents` object (a `WeakMap` cache); `agentsFor` reads it; its results unchanged.
- **Acceptance:** tests: `agentsFor` returns the same lists as before for projects and tasks; the index is rebuilt only when `world.agents` changes (same object → same index); nav and status model tests pass.

### P8-34 — Clear history from Settings (added 2026-12-18)
- **Status:** done (2026-12-18) · **Depends on:** — · **Parallel with:** P8-31, P8-32, P8-33
- Cosmin: "I want the possibility, from the settings menu, to clear the history. A button that, when pressed, removes all the agents, tasks and questions that do not have a running project." SPEC decision 168.
- **What is removed:** every project in `completed` or `archived` with everything under it (its sub-projects, tasks, agents, questions, proposals, deliverables, spend, transcripts, chat messages, areas, jobs, panels) and the project row itself, its bodies freed; every standalone task in `completed`, `archived`, `failed` or `cancelled` with its Stewards, questions and deliverables; decided proposals that belong to nothing kept; the events of all of these. **Kept:** every other project and its whole history, live standalone tasks, the Harmonizer and its chat, settings and policy. Nothing on disk outside the database is touched (workspaces, worktrees, deliverable files).
- **How:** one server command (`POST /api/history/clear`, Mac only like the other destructive settings): refuses while any agent to be removed has a live process; takes a backup (`backups/…-pre-clear.sqlite`) first; deletes rows and events in one transaction; checks the remaining log rebuilds the remaining tables (the map import's replay check) before committing, and refuses (rolls back) otherwise; gives the log a new identity so every client takes a fresh snapshot; frees the pages (incremental vacuum, as P8-02). Settings gets a "Clear history" section: what will be removed (counts from a dry run, `GET /api/history/clear`), a confirmation, the result.
- **Review:** `notes/P8-31-batch-review.md` (four findings, fixed: the POST carries the confirmed selection; a fold failure or a new orphan refuses).
- **Acceptance:** server tests: a database with a running project, an archived project, a completed and an in-progress standalone task — after the clear only the running work, the in-progress task and the Harmonizer remain, with their events; the replay check passes; a backup exists; the log id changed; a live process blocks the clear; a remote client is refused. Web test: the section shows the counts, asks for confirmation, calls the endpoint. Docs: SPEC decision 168, TECHNOLOGY §6 note, `docs/BACKUP_RESTORE.md`.

### P8-35 — The leftover dev server test finds no port (added 2026-12-18)
- **Status:** todo · **Depends on:** — · **Parallel with:** all
- `apps/server/src/brains/waykeeper/processes.test.ts` › "lists the leftover dev server, stops it, merges and closes" fails on `main` as of 2026-12-18 (`ports: []` where the dev server's listening port is expected). Found during the P8-31 batch gates; see `notes/P8-31-batch-review.md`.
- **Acceptance:** the test passes reliably (10 runs in a row) on a quiet machine and under `pnpm -r test`, with the cause stated in the commit.

### P8-36 — A grant conflict's resolution is written without an event (added 2026-12-18)
- **Status:** todo · **Depends on:** — · **Parallel with:** all
- The clear-history replay check found two questions whose `meta.grantConflictResolved` exists in the table but in no event, so a rebuild from the log differs (P8-34, run on a copy of the real database). Some path (decision 166, `resolve_grant_conflict`) writes the row without its event.
- **Acceptance:** that write goes through an event the fold applies; a test rebuilds the table from the log after a resolved conflict and finds no difference.

## Exit criteria

None as a phase; each task has its own acceptance criteria.
