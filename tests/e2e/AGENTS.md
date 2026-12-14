# Purpose

Playwright end-to-end simulation and performance regression tests for the web UI.

## Ownership

QA Engineering Agents.

## Local Contracts

- All E2E specs mock `/api/state`, `/api/events` (SSE), `/api/lock`, and `/api/mounts` deterministically via `page.route` without touching real media files or external providers.
- Performance specs assert real browser budgets (`INP`/click-to-paint `<= 200ms`, `CLS <= 0.01`, no `longtask > 50ms`) and GSAP compositor-only properties (`transform`, `opacity`).

## Key Files

- [tabSwitchPerformance.e2e.ts](tabSwitchPerformance.e2e.ts): SSE simulation and tab-switch performance, scroll preservation, GSAP, and subtitle-sync progress bar tests.

## Work Guidance

- Run via `npm run test:e2e`.

## Verification

- Run `npm run test:e2e` and `npm run auditor:playwright-config`.
