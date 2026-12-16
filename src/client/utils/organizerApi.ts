import type {
  OrganizerStatePayload,
  SseLogEvent,
  SseProgressEvent,
  SseSubtitleProvidersEvent,
  SubtitleSyncProgressEvent,
  VerifierProgress
} from '../../domain/types.ts';

export interface ApiErrorEnvelope {
  readonly error?: string;
  readonly message?: string;
  readonly state?: OrganizerStatePayload;
}

export async function executeJsonFetch<T>(
  clientId: string,
  url: string,
  init: RequestInit = {}
): Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly data: T & ApiErrorEnvelope;
}> {
  const headers = new Headers(init.headers);
  headers.set('X-Client-Id', clientId);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const safeUrl = new URL(
    url,
    typeof globalThis.location !== 'undefined' ? globalThis.location.origin : 'http://localhost'
  ).toString();
  const res = await fetch(safeUrl, { ...init, headers });
  const data = (await res.json()) as T & ApiErrorEnvelope;
  return { ok: res.ok, status: res.status, data };
}

export interface OrganizerSseCallbacks {
  readonly onOpen: () => void;
  readonly onError: () => void;
  readonly onState: (payload: OrganizerStatePayload) => void;
  readonly onProgress: (progress: SseProgressEvent) => void;
  readonly onLog: (log: SseLogEvent) => void;
  readonly onSubtitleProviders?: (payload: SseSubtitleProvidersEvent) => void;
  readonly onVerifierProgress?: (progress: VerifierProgress) => void;
  readonly onSubtitleSyncProgress?: (progress: SubtitleSyncProgressEvent) => void;
}

export interface OrganizerSseConnection {
  close(): void;
}

export function createOrganizerSseSource(
  callbacks: OrganizerSseCallbacks
): OrganizerSseConnection | null {
  if (typeof EventSource === 'undefined') {
    return null;
  }
  const source = new EventSource('/api/events');
  const onOpen = (): void => {
    callbacks.onOpen();
  };
  const onError = (): void => {
    callbacks.onError();
  };
  const onState = (evt: Event): void => {
    const payload = JSON.parse((evt as MessageEvent<string>).data) as OrganizerStatePayload;
    callbacks.onState(payload);
  };
  const onProgress = (evt: Event): void => {
    const prog = JSON.parse((evt as MessageEvent<string>).data) as SseProgressEvent;
    callbacks.onProgress(prog);
  };
  const onLog = (evt: Event): void => {
    const log = JSON.parse((evt as MessageEvent<string>).data) as SseLogEvent;
    callbacks.onLog(log);
  };
  const onSubtitleProviders = (evt: Event): void => {
    const payload = JSON.parse((evt as MessageEvent<string>).data) as SseSubtitleProvidersEvent;
    callbacks.onSubtitleProviders?.(payload);
  };
  const onVerifierProgress = (evt: Event): void => {
    const progress = JSON.parse((evt as MessageEvent<string>).data) as VerifierProgress;
    callbacks.onVerifierProgress?.(progress);
  };
  const onSubtitleSyncProgress = (evt: Event): void => {
    const progress = JSON.parse((evt as MessageEvent<string>).data) as SubtitleSyncProgressEvent;
    callbacks.onSubtitleSyncProgress?.(progress);
  };
  source.addEventListener('open', onOpen);
  source.addEventListener('error', onError);
  source.addEventListener('state', onState);
  source.addEventListener('progress', onProgress);
  source.addEventListener('log', onLog);
  source.addEventListener('subtitle-providers', onSubtitleProviders);
  source.addEventListener('verifier-progress', onVerifierProgress);
  source.addEventListener('subtitle-sync-progress', onSubtitleSyncProgress);
  return {
    close(): void {
      if (typeof source.removeEventListener === 'function') {
        source.removeEventListener('open', onOpen);
        source.removeEventListener('error', onError);
        source.removeEventListener('state', onState);
        source.removeEventListener('progress', onProgress);
        source.removeEventListener('log', onLog);
        source.removeEventListener('subtitle-providers', onSubtitleProviders);
        source.removeEventListener('verifier-progress', onVerifierProgress);
        source.removeEventListener('subtitle-sync-progress', onSubtitleSyncProgress);
      }
      source.close();
    }
  };
}
