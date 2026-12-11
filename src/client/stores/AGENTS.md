# Purpose

Pinia reactive stores managing queue state, REST mutations, and SSE live updates.

## Ownership

Frontend Maintainers.

## Local Contracts

- All mutating requests must include the `X-Client-Id` header and current `revision`.
- Revision-mutating actions (`patchItem`, `patchItemsBulk`, `runPreflight`, `startJob`) must execute through a FIFO queue (`enqueueMutation`), and `requestRevisionMutation` must perform one transparent retry on `409 STALE_REVISION` by hydrating `data.state` without surfacing transient `errorMessage` banners.
- **Verifier Lockout Gate & Live ETA Simulation Action**: `organizerStore.ts` gates `canProcessQueue` on `isVerifierActive` (`verifierState.scanning || verifierState.fixing`) alongside `isBusy` (also aborting `409 STALE_REVISION` auto-retries whenever `activeJob !== null` or busy), and exposes `fetchEtaSimulation()` backed by `GET /api/eta/simulation`.
- **Automatic Preflight Conflict Pruning**: `applyServerState` prunes `preflightConflicts` against active included `state.items` (and clears `preflightConflicts` / `preflightDiskSpace` when `phase === 'SCANNING'` or no included items remain) so resolved/moved items never leave stale conflict banners in the UI.
- **Monotonic Revision Guard & Unlock Conflict Reset**: SSE `onState` frames and mutation responses (`unlock`, `drainJob`, `patchItem`, `patchItemsBulk`, `setConflictResolutions`, `downloadItemSubtitle`) pass `{ allowRevisionRollback: false }` to `applyServerState` so out-of-order lower-revision SSE events never overwrite newer client state, while `fetchState()` keeps rollback enabled for authoritative server restarts; `unlock()` explicitly clears `preflightConflicts` and `preflightDiskSpace`.

## Key Files

- [organizerStore.ts](organizerStore.ts): Global state, REST actions, and SSE listener.

## Work Guidance

- Keep store actions thin and synchronize state from authoritative server payloads.

## Verification

- Run `npm run test:coverage` to verify `organizerStore.test.ts`.
