/** Active workspace tab identifier persisted per browser tab. */
export type WorkspaceTab = 'organizer' | 'verifier';

/** UI presentation state for the persistent error notification toast. */
export interface ErrorToastState {
  readonly visible: boolean;
  readonly count: number;
  readonly latestMessage: string;
}
