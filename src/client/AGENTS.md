# Purpose

Vue 3 + Pinia + SCSS + GSAP frontend console for scanning, inspecting tracks, resolving pre-flight conflicts, and monitoring remux progress over SSE.

## Ownership

Frontend Maintainers.

## Local Contracts

- Uses `<script setup lang="ts">` and Pinia Composition API stores.
- Initialization readiness gate: `organizerStore` tracks `connectionStatus` and `serverInitStatus` via `bootstrapConnection()` and disables interactive UI controls with an initialization banner in [App.vue](App.vue) until both are `'ready'`.
- All `localStorage` and `sessionStorage` access goes through [utils/storage.ts](utils/storage.ts) with `try/catch`.
- Active workspace tab (`WorkspaceTab`) is persisted in `sessionStorage` (`vo_active_tab_v1`) via `getInitialActiveTab()` and `saveActiveTab()` in [utils/storage.ts](utils/storage.ts).
- GSAP transitions in [composables/useGsapMotion.ts](composables/useGsapMotion.ts) bypass/flush active `gsap.globalTimeline` animations when `document.hidden` or reduced-motion is active (`isMotionBypassed()`, `visibilitychange`), and [components/ParallelTasksList.vue](components/ParallelTasksList.vue) pins leaving items (`data-leaving="true"`, `position: absolute`) to prevent container height inflation.
- All SCSS follows Dart Sass `@use` syntax, semantic `oklch`/`color-mix` tokens, and max 3 nesting levels.

## Key Files

- [main.ts](main.ts): Vue + Pinia bootstrap.
- [App.vue](App.vue): Main dashboard shell, theme toggle, LAN lock banner, and modal orchestration.
- [types.ts](types.ts): Client UI presentation state types (`ErrorToastState`, `WorkspaceTab`).

## Work Guidance

- Keep components focused and delegate API/SSE state to [stores/AGENTS.md](stores/AGENTS.md).

## Verification

- Run `npm run test:coverage` and `npm run auditor:stylelint` after changes.

## Child DOX Index

- [components/AGENTS.md](components/AGENTS.md): Vue UI components and modals.
- [composables/AGENTS.md](composables/AGENTS.md): Vue composables (GSAP motion).
- [stores/AGENTS.md](stores/AGENTS.md): Pinia state stores.
- [styles/AGENTS.md](styles/AGENTS.md): SCSS design tokens and global base styles.
- [utils/AGENTS.md](utils/AGENTS.md): Safe browser storage utilities.
