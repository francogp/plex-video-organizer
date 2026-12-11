# Purpose

Browser storage helpers for client session IDs and theme persistence.

## Ownership

Frontend Maintainers.

## Local Contracts

- Wrap all `localStorage` and `sessionStorage` calls in `try/catch` for restricted browser contexts.
- Per-task stage precedence (`progressDisplay.ts`): `parseTaskDisplay(task, fallbackStageLabel)` MUST prioritize `task.stageLabel` (stripped of any trailing `(completed/total)` count) over both an inline ` · ` filename suffix and the job-level `fallbackStageLabel`, so concurrent lanes (e.g. `Analyzing audio` alongside `Fetching Spanish subtitles`) never display the wrong stage badge on individual slot cards.

## Key Files

- [etaFormatters.ts](etaFormatters.ts): Shared ETA work-type short labels and throughput rate formatters for ETA modal components.
- [formatters.ts](formatters.ts): Shared UI byte/size, Buenos Aires timestamp, ETA (`formatEta`), clickable candidate links (`extractCandidateLinks`, `formatMetadataIds`), and Plex filename preview helpers.
- [organizerApi.ts](organizerApi.ts): Typed HTTP JSON client, SSE event source factory, and track-selection merge helper for `organizerStore.ts`.
- [progressDisplay.ts](progressDisplay.ts): Pure task-card (`parseTaskDisplay`) and global progress bar (`formatOverallBarLabel`) formatters shared across Organizer and Verifier status panels.
- [storage.ts](storage.ts): Safe `localStorage`/`sessionStorage` helpers for client IDs, theme, table layout, language orders, and server logs auto-scroll (`vo_logs_auto_scroll_v1`).

## Work Guidance

- Never expose raw storage keys outside [storage.ts](storage.ts).

## Verification

- Run `npm run test:coverage` after changes.
