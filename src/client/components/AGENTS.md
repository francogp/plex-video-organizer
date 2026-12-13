# Purpose

Vue 3 UI components and accessible modals for the organizer queue and track inspection.

## Ownership

Frontend Maintainers.

## Local Contracts

- Modals must resolve z-index CSS custom properties via `@francogp/auditor/modals`.
- Scoped styles must consume CSS custom properties from `src/client/styles/_tokens.scss`.
- Table headers (`<th>`) must use an opaque surface (`var(--vo-surface-elevated)`) with explicit cell borders, a single horizontal scrollbar on the table wrapper, and `min-width: 0; max-width: 100%;` on cells so content never overlaps adjacent columns.
- `table/VirtualDataTable.vue` owns shared conflict row highlighting (`tr.vo-row--has-conflict` and `tr.vo-row--has-conflict-resolved` using `--vo-danger` / `--vo-warning` tokens, never `--vo-warn`), while `QueueTable.vue` (via `.vo-cell-conflict`) and `VerifierView.vue` render `ConflictActionButton.vue` directly inside the row cell rather than an expanded `#row-after` panel.
- Use monochrome `<UiIcon>` SVG icons (or descriptive `<span aria-hidden="true">` indicators where appropriate) on action buttons, count badges on primary batch triggers, and keep the active progress banner structured into header metrics/cancel controls (`activeJobSummaryText` in `OrganizerWorkspace.vue` displays phase, `jobId`, ETA, and stage without duplicating `X/Y (Z%)`), one bounded `.vo-progress__file` card per slot in `ParallelTasksList.vue` (keyed by `task.taskKey ?? slot-${task.slot}`, grouping `.vo-progress__slot-badge`, `.vo-progress__stage-badge`, `.vo-progress__file-name`, `.vo-progress__file-pct`, `.vo-progress__skip`, and a determinate or indeterminate `<progress>` bar with `aria-label` inside the same card), and the shared `<OverallProgressBar>` bottom bar (`.vo-progress__overall-row` + `.vo-progress__bar-tag`) across both `OrganizerStatusBar.vue` and `VerifierStatusToolbar.vue`.
- Expose visible-row bulk selection exclusively via the `#vo-select-all-visible` header checkbox in `QueueTable.vue` (never duplicate a toolbar `Select Visible` button), and serve the standalone vector Chevron Stack icon from `public/favicon.svg` across `index.html` and the `src/client/App.vue` header.
- Modularize large table/view SFCs (`QueueTable.vue`, `VerifierView.vue`, `App.vue`) into dedicated header, toolbar, and cell sub-components, keeping shared cell layout and accessibility utilities (`.vo-audio-cell`, `.vo-audio-controls`, `.vo-sr-only`) in `src/client/styles/main.scss` rather than duplicating scoped CSS blocks.
- Match selected metadata candidates in `QueueMetadataCell.vue` by value (`provider`, `externalId`, `title`, `year`) rather than object reference (`===`) so selections survive API refreshes and page reloads.
- Parameterize `LanguageOrderBar.vue` with Vue 3 `generic="T extends string"`, support `lockedCodes` (e.g. `native`, `und`) that can be reordered but not removed, and propagate `props.disabled` to every chip action button (`Move earlier`, `Move later`, `Remove`) in addition to the searchable `+ Add` language picker.
- In `SubtitlePreviewModal.vue`, key `<track :key="vttSrc">` on seek to prevent stale cue accumulation in Chromium, explicitly release the `<video>` stream (`pause` + `removeAttribute('src')` + `load()`) on close/unmount/item change, and suppress benign `AbortError` rejections from `play()`.
- Render Spanish subtitle discovery in `SubtitlePickerModal.vue` sorted by `hashMatch` first and descending `score` rather than truncated inline lists inside `QueueTracksCell.vue`. `TrackInspectorSubtitlesSection.vue` / `TrackInspectorModal.vue` expose `#sub-skip-auto-download` (`skipAutoSubtitles`, propagated across individual, series, and bulk saves) and per-item external subtitle inclusion checkboxes via `externalSubtitleOrder` (rendering unchecked entries dimmed at the bottom with `—`, `External: X/Y` badge, bounds-guarded reordering, and bulk-mode disabling), and `QueueTracksPanel.vue` displays a neutral `Subs off` badge when `skipAutoSubtitles` is active without conflicts.
- Reuse `ProviderLinks.vue` (via `extractCandidateLinks` from `src/client/utils/formatters.ts`) inside both `QueueMetadataCell.vue` and `MetadataSearchModal.vue`, persist discovered candidates via `ItemPatch.candidates`, highlight the active selection (`✓ Selected` vs `Select`), and expose `Stop After Current` (`drain`) in `OrganizerStatusBar.vue` during `PROCESSING`.
- Use `BaseModalShell.vue` for all application modals (`grid-template-rows: auto minmax(0, 1fr) auto auto` with an optional `.vo-operator-modal__progress` `<OverallProgressBar>` row when `trackBulkMutations` is enabled, `min-block-size: 0; align-content: start; grid-auto-rows: max-content; overscroll-behavior: contain; scrollbar-gutter: stable` on `.vo-operator-modal__body`, auto-focus on open, and `@keydown.esc.stop`), and share `.vo-operator-list` / `.vo-operator-row` (`border-inline-start: 2px solid transparent`) / `.vo-operator-row--active` from `src/client/styles/main.scss` with fixed action columns (`6.25rem`/`7.25rem minmax(0, 1fr)`) so active rows never shift horizontally.
- Keep `.vo-vtable-shell` in `table/VirtualDataTable.vue` on `overflow: clip` (never `overflow: hidden`) so programmatic scroll-into-view or focus events cannot scroll the outer shell and expose blank vertical gaps below the horizontal scrollbar.
- Follow `modern-web-guidance` baseline patterns across client components: prefer `.toSorted()` over `[...arr].sort()` on arrays, keep the native `switch` attribute paired with `.vo-switch` fallback styling on binary queue switches, declare `<meta name="color-scheme" content="dark light">` in `index.html`, and isolate legacy `*::-webkit-scrollbar*` rules inside `@supports not (scrollbar-color: auto)` with `scrollbar-width: auto`.
- **Cross-Tab Mutual Exclusion & Optional Fast-Mode Preview**: `AppHeader.vue` (`controlsDisabled`), `OrganizerWorkspace.vue` (`tablesDisabled`), and `VerifierView.vue` (`controlsDisabled`) mirror backend `409 JOB_IN_PROGRESS` mutual exclusion by disabling Organizer mutations/triggers while Verifier scans or fixes and disabling Verifier controls while `isBusy` is true; `SubtitlePreviewModal.vue` exposes an optional `Fast Mode` (`?fast=1`) toggle that reloads from `absoluteCurrentSeconds` with synchronized WebVTT cues.
- **Mobile Responsive Contracts (`<= 640px`)**: Keep initial selection/action columns (`select`, `Run`) `sticky: true` in `table/VirtualDataTable.vue` with opaque conflict row surfaces (`color-mix(..., var(--vo-surface))`) and `compactWidthPx`; keep the modal close `✕` button pinned in the top-right title row of `BaseModalShell.vue`; allow full-bar dropdown width (`alignEnd`) in `LanguageOrderBar.vue` at `<= 600px`; constrain `SubtitlePreviewModal.vue` `<video>` to `36dvh` with a `3x3` controls grid; and render `ParallelTasksList.vue` as `<div role="list">` with `role="listitem"` rows to satisfy HTML5 `element-permitted-parent`.
- **Server Logs Auto-Scroll, Error Filter & Tab Synchronization**: `ServerLogsPanel.vue` defaults `Auto-scroll` to `true` (persisted via `getLogsAutoScrollPreference`/`saveLogsAutoScrollPreference` under `vo_logs_auto_scroll_v1` in `storage.ts`), exposes `All` (`#server-logs-filter-all-btn`) and `Errors` (`#server-logs-filter-errors-btn`, with live error count badge) filter toggles next to the `Server Logs` heading derived from a shared `errorLogs` computed (rendering `No error logs.` when filtering with zero errors), derives deterministic content-and-occurrence keys (`timestamp|level|message#count`, paired with `logsMatch()` in `organizerStore.ts`) in `<TransitionGroup tag="div" role="list">` so SSE `state` snapshots never destroy or re-animate retained log DOM nodes, staggers recent entries from the bottom (`animateStaggerList(..., true)`), and is animated in lockstep with `Organizer`/`Verifier` tab switches from `OrganizerWorkspace.vue` (`onTabEnter`/`onTabLeave`). Only trigger `animateEntrance('.vo-queue-row')` in `App.vue` on empty-to-populated transitions (`prevLen === 0 && nextLen > 0`) so removing a processed item never re-animates the remaining queue rows. When `Auto-scroll` is enabled, `ServerLogsPanel.vue` MUST jump immediately (`smoothScrollToBottom(..., true)`) both in `onMounted` and inside `onLogsContainerEnter` (when `<Transition mode="out-in">` mounts `.vo-logs__list` after initial empty state) and smoothly scroll on `[props.logs, props.logs.length, props.logs.at(-1)]` with `{ flush: 'post' }`.
- **Tab Transition Clipping & Crisp Text Compositing**: Keep `overflow-x: clip` (never `overflow-x: hidden`) on `.vo-shell` (`App.vue`) and `html`/`body` (`styles/main.scss`) so horizontal `animateTabViewEnter`/`Leave` (`translateX`) transitions do not trigger transient document scrollbars or break `position: sticky` table columns; never leave permanent `will-change: transform` on text-bearing containers (such as `.vo-header` in `AppHeader.vue`), relying on GSAP `clearProps: 'transform,opacity'` to release GPU layers after entrance tweens so fonts remain crisp on 2K/fractional-DPR displays.
- **Unique Interactive Element IDs & Explicit Scoped Class Bindings**: Every interactive control (`<button>`, `<input>`, `<select>`, `<video>`, resizers, and modal triggers) must declare a unique `id` (static for singletons, `useId()` or item-scoped `:id` for reusable/repeated controls) to satisfy `validate_template_ids`; avoid opaque template-literal class interpolations in `:class` (use explicit class arrays/objects) so `validate_dead_css` statically tracks active scoped selectors.
- **Progress Slot-Card Layout Stability**: In `ParallelTasksList.vue` and `OverallProgressBar.vue`, active task containers retain a monotonic `min-height` (`minHeightPx`) during an active run so removing slots never shrinks surrounding layout (and reset `minHeightPx` to `0` when empty), individual slot cards keep a fixed single-line vertical footprint (no multi-line wrapping), and progress values use `tabular-nums` without animating layout-coupled width/number transitions.
- **Native `<dialog>`, Popover Anchoring, and GSAP Performance Contracts**:
  - `BaseModalShell.vue` renders a native `<dialog>` (`showModal()`/`close()` with `overscroll-behavior: contain` on `:modal` and `::backdrop`, no redundant `role="dialog"`/`aria-modal`, safe `pointerdown`+`pointerup` light-dismiss outside the card, and `useModalVars` stack offsets).
  - `LanguageOrderBar.vue` uses `popover="auto"` + CSS Anchor Positioning (`@supports (anchor-name: --vo-anchor)`) with automatic feature-detected fallback (`getBoundingClientRect` + outside `pointerdown`) for legacy engines.
  - All CSS `transition:` rules (`main.scss`, `QueueTable.vue`, `ConflictComparisonCard.vue`, `ProviderLinks.vue`, `SubtitlesPanel.vue`, `SubtitleProviderLogo.vue`, `SubtitleProviderDock.vue`) MUST include a `@media (prefers-reduced-motion: reduce)` reset.
  - In `useGsapMotion.ts`, `animateShellTimeline()` and `animateEntrance()` use scoped `gsap.matchMedia()` directly (never nested inside `gsap.context()`), `animateEntrance()` caps staggered targets at `MAX_STAGGER_ELEMENTS`, `gsap.utils.toArray()` replaces manual DOM `querySelectorAll` array copies, leave transitions apply `autoAlpha: 0` with `defaults` on `animateModalLeave`, `runEnterTween`/`runLeaveTween`/`animateStaggerList`/`animateGanttSegments`/`animateModalEnter`/`animateModalLeave`/`smoothScrollToElement`/`smoothScrollToBottom` call `gsap.killTweensOf(...)` before starting, and delegated hover/focus micro-interactions reuse `gsap.quickTo()` controllers.
  - `AppHeader.vue` + `OrganizerWorkspace.vue` implement full WAI-ARIA `tablist`/`tab`/`tabpanel` semantics (`id`, `aria-controls`, `aria-labelledby`, roving `tabindex`, and `ArrowLeft`/`ArrowRight`/`Home`/`End` keyboard navigation) plus `aria-expanded`/`aria-controls` on the mounts disclosure button; `VirtualDataTable.vue` `.vo-vtable-scroll` sets `overscroll-behavior: contain`; `ErrorToast.vue` uses `role="alert"` without redundant `aria-live` and a `>= 2.375rem` close target.

## Key Files

- [AppHeader.vue](AppHeader.vue): Top navigation header, workspace tab switcher, mounts drawer, and title/audio language order bars for `App.vue`.
- [BaseModalShell.vue](BaseModalShell.vue): Shared Operator Rail modal shell (backdrop, Escape/outside-click close, compact header, scrollable body, and footer slot) used by all 6 modals.
- [ErrorToast.vue](ErrorToast.vue): Persistent top-right error notification toast (manual dismiss only) with scroll-to-logs trigger for `OrganizerWorkspace.vue`.
- [EtaSimulationModal.vue](EtaSimulationModal.vue): Live Operator Rail ETA simulation modal (KPIs, proportional slot Gantt, queue item/step breakdown, and collapsible calibrator rates with on-demand refresh) triggered from `OrganizerStatusBar.vue`.
- [LanguageOrderBar.vue](LanguageOrderBar.vue): Reusable ordered language-preference chip bar shared by title and audio language preferences.
- [MountBadge.vue](MountBadge.vue): Shared disk-presence badge (`💾`) with mount category tooltip for `QueueMetadataCell.vue` and `MetadataSearchModal.vue`.
- [QueueTable.vue](QueueTable.vue): Dense media queue table.
- [QueueToolbar.vue](QueueToolbar.vue): Filter toolbar, bulk action bar, and output conflict summary banner for `QueueTable.vue`.
- [QueueSourceCell.vue](QueueSourceCell.vue): Source/output path chain, edition input, and inline conflict alert cell for `QueueTable.vue`.
- [QueueMetadataCell.vue](QueueMetadataCell.vue): Metadata match panel, candidate selector, and search button cell for `QueueTable.vue`.
- [QueueAudioCell.vue](QueueAudioCell.vue): Audio volumedetect comparison panel and normalization/codec controls cell for `QueueTable.vue`.
- [QueueTracksCell.vue](QueueTracksCell.vue): Track summary, track inspector trigger, Spanish subtitle modal trigger, and preview trigger cell for `QueueTable.vue`.
- [QueueConflictAlert.vue](QueueConflictAlert.vue): Per-row destination conflict badge and action trigger for `QueueTable.vue`.
- [QueueTracksPanel.vue](QueueTracksPanel.vue): Audio/subtitle count overview and subtitle status panel for `QueueTable.vue`.
- [ParallelTasksList.vue](ParallelTasksList.vue): Shared multi-row parallel slot progress list for `OrganizerStatusBar.vue` and `VerifierView.vue`.
- [ProviderLinks.vue](ProviderLinks.vue): Shared clickable external provider badge links (`IMDb`, `TVDB`, `TMDB`) for `QueueTable.vue` and `VerifierView.vue`.
- [OrganizerStatusBar.vue](OrganizerStatusBar.vue): Organizer active job progress, error, and idle status bar for `App.vue`.
- [OrganizerWorkspace.vue](OrganizerWorkspace.vue): Tabbed workspace container (`OrganizerStatusBar`, `QueueTable`, `VerifierView`, `ServerLogsPanel`, `OrganizerModals`) for `App.vue`.
- [OrganizerModals.vue](OrganizerModals.vue): Grouped modal host (`MetadataSearchModal`, `TrackInspectorModal`, `SubtitlePreviewModal`, `SubtitlePickerModal`, `ConflictResolutionModal`, `EtaSimulationModal`) for `App.vue`.
- [ServerLogsPanel.vue](ServerLogsPanel.vue): Server log viewer panel with clear action for `App.vue`.
- [MetadataSearchModal.vue](MetadataSearchModal.vue): Interactive provider search and manual IMDb/TVDB ID override modal.
- [MetadataResultsList.vue](MetadataResultsList.vue): Candidate results list with provider links and mount badges for `MetadataSearchModal.vue`.
- [TrackInspectorModal.vue](TrackInspectorModal.vue): Audio/subtitle track inspector and series batch apply.
- [TrackInspectorAudioSection.vue](TrackInspectorAudioSection.vue): Audio stream language, default, and skip controls for `TrackInspectorModal.vue`.
- [TrackInspectorSubtitlesSection.vue](TrackInspectorSubtitlesSection.vue): Subtitle merge strategy, conflict banner, and stream reordering for `TrackInspectorModal.vue`.
- [SubtitlePickerModal.vue](SubtitlePickerModal.vue): Searchable Spanish subtitle candidate picker modal sorted by best match.
- [SubtitlePreviewModal.vue](SubtitlePreviewModal.vue): In-browser HTML5 video + WebVTT subtitle sync preview modal.
- [SubtitlePreviewTimeline.vue](SubtitlePreviewTimeline.vue): Timeline scrubber and playback/caption/fast-mode controls for `SubtitlePreviewModal.vue`.
- [ConflictResolutionModal.vue](ConflictResolutionModal.vue): Blocking pre-flight conflict comparator.
- [ConflictComparisonCard.vue](ConflictComparisonCard.vue): Side-by-side incoming vs existing comparison and resolution card for `ConflictResolutionModal.vue`.
- [EtaSimulationModal.vue](EtaSimulationModal.vue): Live ETA makespan and queue step simulation modal.
- [EtaSlotScheduleSection.vue](EtaSlotScheduleSection.vue): Gantt slot schedule bars and legend for `EtaSimulationModal.vue`.
- [EtaRatesSection.vue](EtaRatesSection.vue): Collapsible calibrator throughput diagnostics for `EtaSimulationModal.vue`.
- [ConflictActionButton.vue](ConflictActionButton.vue): Shared conflict action button (`Resolve conflict` / `Overwrite` / `Ignore`) for `QueueTable.vue` and `VerifierView.vue`.
- [VerifierView.vue](VerifierView.vue): Plex library naming compliance verifier and bottom-up rename view.
- [VerifierStatusToolbar.vue](VerifierStatusToolbar.vue): Library audit progress bar, summary stats, and filter toolbar for `VerifierView.vue`.
- [OverallProgressBar.vue](OverallProgressBar.vue): Shared labeled global progress bar reused by `OrganizerStatusBar.vue` and `VerifierStatusToolbar.vue`.
- [VerifierRenamePlanCell.vue](VerifierRenamePlanCell.vue): Grouped bottom-up file and directory rename plan cell for `VerifierView.vue`.
- [SubtitleProviderDock.vue](SubtitleProviderDock.vue): Shared compact subtitle provider chip strip (`SubtitleProviderDockItem`) reused by `AppHeader.vue` (live quota dock) and `SubtitlePickerModal.vue` (per-provider search result counts and interactive filtering).
- [SubtitleProviderLogo.vue](SubtitleProviderLogo.vue): Official PNG brand logos (`public/logos/*.png`) with explicit dimensions and live status/burst-pulse indicators for the 6 subtitle providers.
- [SubtitlesPanel.vue](SubtitlesPanel.vue): Live reorderable `<`/`>` failover priority pipeline, 6-provider quota/cooldown cards, local timezone countdowns, and persisted provider toggles.
- [UiIcon.vue](UiIcon.vue): Shared monochrome inline SVG icon component (`UiIconName`) inheriting `currentColor` for crisp button contrast.

## Work Guidance

- Keep UI components declarative and emit typed events to `App.vue`.

## Verification

- Run `npm run test:coverage` and `npm run auditor:stylelint` after changes.

## Child DOX Index

- [table/AGENTS.md](table/AGENTS.md): Modular virtualized table engine (`VirtualDataTable.vue`, `FenwickHeightTree`, Web Worker query/sort, and column drag/resize persistence).
