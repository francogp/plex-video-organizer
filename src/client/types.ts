import type { InjectionKey, Ref } from 'vue';

/** Ordered workspace tabs persisted per browser tab. */
export const WORKSPACE_TABS = ['organizer', 'verifier', 'subtitles'] as const;

/** Active workspace tab identifier persisted per browser tab. */
export type WorkspaceTab = (typeof WORKSPACE_TABS)[number];

export const WORKSPACE_TAB_INDEX: Readonly<Record<WorkspaceTab, number>> = {
  organizer: 0,
  verifier: 1,
  subtitles: 2
};

/** UI presentation state for the persistent error notification toast. */
export interface ErrorToastState {
  readonly visible: boolean;
  readonly count: number;
  readonly latestMessage: string;
}

/** Injection key propagated from BaseModalShell to descendant AsyncActionButton / footer controls. */
export const MODAL_BUSY_KEY: InjectionKey<Ref<boolean>> = Symbol('vo-modal-busy');

/** Tracked in-flight HTTP request awaiting a server response. */
export interface PendingServerAction {
  readonly id: string;
  readonly key: string;
  readonly label: string;
  readonly startedAtMs: number;
}
