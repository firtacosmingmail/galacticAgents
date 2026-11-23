# Small UI changes: markdown in chats, resizable side panels, app name from the phone

Short design, approved by Cosmin on 2026-11-20. Tasks P8-28, P8-29, P8-30.

## Intent

Cosmin's words (2026-11-20):

1. "the agents, stewards, waykeepers and the harmoniser often respond in markdown text. When it is
   displayed it looks weird. I want you to build a markdown interpreter on the chat windows so the
   responses are displayed nicelly"
2. "I want to be able to resize the side panels, inbox, agents and projects, when I drag them. keep
   a min width though"
3. "I want to be able to change the name of the application from the phone"
4. "I want to be able to change permission level for the waykeeper from the app as well" — he could
   not change it from the phone. Decision 160 (P13-19, 2026-11-15) already allows that; he will try
   it on the phone. No change unless it fails.

## Approaches

One sensible way for each; alternatives dropped:

- **Markdown:** reuse the deliverables reader's `react-markdown` + `remark-gfm` (P8-25), already a
  dependency. A hand-written renderer or another library would add code or a dependency for no gain.
- **Resize:** a drag handle per side panel, width in `localStorage` per device, the same pattern as
  the dock's height handle (`Dock.tsx`, mouse and arrow keys). A layout library would be heavier
  than the grid change it saves.
- **App name:** drop the Mac-only rule for `appName` on the settings route. No alternative: the rule
  is the only thing stopping it.

## Design

1. **Markdown in chats (P8-28).** Agent lines in every chat thread (Harmonizer, Waykeepers,
   Stewards) render as GitHub markdown: headings, bold/italic, lists, task lists, code (inline and
   blocks), tables, quotes, links. The user's own lines stay plain text. Raw HTML is never rendered
   (react-markdown's default). Links open in a new tab with `rel="noopener noreferrer"`. Code blocks
   and tables scroll sideways inside the bubble; the bubble never widens the thread. Typography is
   compact (chat sized, not the reader's page size).
2. **Resizable side panels (P8-29).** The Projects list (navigation), and the side column holding the
   Inbox and the managed agents, get a drag handle on their inner edge. Min width 220 px; max half
   the window. The handle is focusable (`role="separator"`, `aria-orientation="vertical"`) and moves
   with the arrow keys; double-click restores the default. The width is remembered per panel per
   device (`localStorage`, read and written in try/catch). Phone layout (full-screen views, the
   navigation sheet) is unchanged: no handles there.
3. **App name from the phone (P8-30).** `PATCH /api/settings` accepts `appName` from a remote
   client. The App name section's intro drops "Changed only on this Mac". SPEC decision 153 amended
   (new decision 167). Nothing else in settings changes its remote rules.

## Non-goals

- No markdown in the user's own lines, cards, or the inbox.
- No resizable dock width, no resize on the phone.
- No other setting becomes changeable from the phone.

## Left to the builder

Exact CSS sizes, how the grid column widths are applied (CSS variables on the grid are the
expected route), the default widths (today's widths).
