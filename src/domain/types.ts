import * as v from 'valibot';

import {
  AUDIO_LANGUAGE_CODES,
  AUTO_SUBTITLE_STATUSES,
  CONFLICT_DECISIONS,
  CONFLICT_KINDS,
  CONFLICT_MODAL_MODES,
  CONNECTION_STATUSES,
  EPISODE_ORDER_MODES,
  ETA_ACTIVE_STAGES,
  ETA_CHANNEL_PROFILES,
  ETA_RATE_SOURCES,
  ETA_SIMULATED_ITEM_STATUSES,
  ETA_SIMULATION_MODES,
  ETA_STATES,
  ETA_STEP_KINDS,
  ETA_WORK_TYPES,
  ETA_WORK_UNIT_KINDS,
  ISO_639_2_PRESETS,
  JOB_PHASES,
  JOB_RETRY_ATTEMPTS,
  JOB_STAGE_BADGE_KEYS,
  JOB_STAGE_KINDS,
  LOCK_ERROR_CODES,
  LOG_LEVELS,
  MEDIA_KINDS,
  METADATA_CANDIDATE_SOURCES,
  METADATA_LANGUAGE_CODES,
  OUTPUT_CATEGORIES,
  SERVER_INIT_STATUSES,
  VOCAL_BINARIZATION_MODES,
  SUBTITLE_COOLDOWN_KINDS,
  SUBTITLE_MERGE_MODES,
  SUBTITLE_PROVIDER_AUTH_MODES,
  SUBTITLE_PROVIDER_IDS,
  SUBTITLE_PROVIDER_SEARCH_OUTCOMES,
  SUBTITLE_PROVIDER_STATUSES,
  SUBTITLE_SYNC_BUSY_STATES,
  SUBTITLE_SYNC_CLASSIFICATIONS,
  SUBTITLE_SYNC_FACET_VALUES,
  SUBTITLE_SYNC_REFERENCE_SOURCES,
  SUBTITLE_SYNC_WINDOW_SLOTS,
  SUBTITLE_VARIANTS,
  TRACK_INSPECTOR_MODES,
  VERIFIER_ISSUE_CODES,
  type AudioNormalizationMode,
  type AudioOutputCodec,
  type AudioSuggestionKind
} from './constants.ts';

declare const brandSymbol: unique symbol;

/** Nominal branded string type to prevent mixing distinct identifier domains. */
export type Brand<T, B extends string> = T & { readonly [brandSymbol]: B };

export type JobId = Brand<string, 'JobId'>;
export type ItemId = Brand<string, 'ItemId'>;
export type EtaStepId = Brand<string, 'EtaStepId'>;
export type EtaStageId = Brand<string, 'EtaStageId'>;
export type EtaSimulationEntryId = ItemId | EtaStageId;
export type ImdbId = Brand<string, 'ImdbId'>;
export type TvdbId = Brand<string, 'TvdbId'>;
export type TmdbId = Brand<string, 'TmdbId'>;
export type ClientId = Brand<string, 'ClientId'>;

const MediaKindSchema = v.picklist(MEDIA_KINDS);
export type MediaKind = v.InferOutput<typeof MediaKindSchema>;

const OutputCategorySchema = v.picklist(OUTPUT_CATEGORIES);
export type OutputCategory = v.InferOutput<typeof OutputCategorySchema>;

const JobPhaseSchema = v.picklist(JOB_PHASES);
export type JobPhase = v.InferOutput<typeof JobPhaseSchema>;

const ConflictDecisionSchema = v.picklist(CONFLICT_DECISIONS);
export type ConflictDecision = v.InferOutput<typeof ConflictDecisionSchema>;

const ConflictModalModeSchema = v.picklist(CONFLICT_MODAL_MODES);
export type ConflictModalMode = v.InferOutput<typeof ConflictModalModeSchema>;

const SubtitleMergeModeSchema = v.picklist(SUBTITLE_MERGE_MODES);
export type SubtitleMergeMode = v.InferOutput<typeof SubtitleMergeModeSchema>;

const EpisodeOrderModeSchema = v.picklist(EPISODE_ORDER_MODES);
export type EpisodeOrderMode = v.InferOutput<typeof EpisodeOrderModeSchema>;

const Iso639_2PresetSchema = v.picklist(ISO_639_2_PRESETS);
export type Iso639_2Preset = v.InferOutput<typeof Iso639_2PresetSchema>;

export type Iso639_2Code = Brand<string, 'Iso639_2Code'>;

const LogLevelSchema = v.picklist(LOG_LEVELS);
export type LogLevel = v.InferOutput<typeof LogLevelSchema>;

const MetadataCandidateSourceSchema = v.picklist(METADATA_CANDIDATE_SOURCES);
export type MetadataCandidateSource = v.InferOutput<typeof MetadataCandidateSourceSchema>;

const ConflictKindSchema = v.picklist(CONFLICT_KINDS);
export type ConflictKind = v.InferOutput<typeof ConflictKindSchema>;

const LockErrorCodeSchema = v.picklist(LOCK_ERROR_CODES);
export type LockErrorCode = v.InferOutput<typeof LockErrorCodeSchema>;

function assertNonEmptyId(raw: string, label: string): string {
  if (raw.trim().length === 0) {
    throw new Error(`Invalid ${label}: "${raw}"`);
  }
  return raw;
}

function assertRegexId(raw: string, pattern: RegExp, label: string): string {
  if (!pattern.test(raw)) {
    throw new Error(`Invalid ${label}: "${raw}"`);
  }
  return raw;
}

export function asJobId(raw: string): JobId {
  return assertNonEmptyId(raw, 'JobId') as JobId;
}

export function asItemId(raw: string): ItemId {
  return assertNonEmptyId(raw, 'ItemId') as ItemId;
}

export function asEtaStepId(raw: string): EtaStepId {
  return assertNonEmptyId(raw, 'EtaStepId') as EtaStepId;
}

export function asEtaStageId(raw: string): EtaStageId {
  return assertNonEmptyId(raw, 'EtaStageId') as EtaStageId;
}

export function asImdbId(raw: string): ImdbId {
  return assertRegexId(raw, /^tt\d+$/, 'ImdbId') as ImdbId;
}

export function asTvdbId(raw: string): TvdbId {
  return assertRegexId(raw, /^\d+$/, 'TvdbId') as TvdbId;
}

export function asTmdbId(raw: string): TmdbId {
  return assertRegexId(raw, /^\d+$/, 'TmdbId') as TmdbId;
}

export function asClientId(raw: string): ClientId {
  return assertNonEmptyId(raw, 'ClientId') as ClientId;
}

export function asIso639_2Code(raw: string): Iso639_2Code {
  return assertRegexId(raw, /^[a-z]{3}$/, 'ISO 639-2 code') as Iso639_2Code;
}

export interface VideoStreamInfo {
  readonly index: number;
  readonly codecName: string;
  readonly profile?: string;
  readonly width: number;
  readonly height: number;
  readonly bitDepth?: number;
  readonly colorTransfer?: string;
  readonly hasDolbyVision?: boolean;
  readonly hasHdr10Plus?: boolean;
  readonly isDefault?: boolean;
}

export interface AudioStreamInfo {
  readonly index: number;
  readonly streamOrder: number;
  readonly codecName: string;
  readonly profile?: string;
  readonly language: Iso639_2Code;
  readonly title?: string;
  readonly channels: number;
  readonly channelLayout?: string;
  readonly bitrateBps?: number;
  readonly sampleRateHz?: number;
  readonly isDefault: boolean;
  readonly isCommentary?: boolean;
  readonly isAudioDescription?: boolean;
  readonly isHearingImpaired?: boolean;
  readonly isOriginal?: boolean;
  readonly isDub?: boolean;
}

export interface SubtitleStreamInfo {
  readonly index: number;
  readonly streamOrder: number;
  readonly codecName: string;
  readonly language: Iso639_2Code;
  readonly title?: string;
  readonly isForced: boolean;
  readonly isHearingImpaired: boolean;
}

export interface AudioTrackAnalysis {
  readonly streamOrder: number;
  readonly meanVolumeDb: number;
  readonly maxVolumeDb: number;
  readonly suggestion: AudioSuggestionKind;
  readonly recommendedGainDb: number;
}

export interface AudioNormalizationConfig {
  readonly mode: AudioNormalizationMode;
  readonly codec: AudioOutputCodec;
  readonly downmixStereo: boolean;
}

export interface MediaProbeSummary {
  readonly formatName: string;
  readonly durationSeconds: number;
  readonly sizeBytes: number;
  readonly bitrateBps: number;
  readonly videoStreams: readonly VideoStreamInfo[];
  readonly audioStreams: readonly AudioStreamInfo[];
  readonly subtitleStreams: readonly SubtitleStreamInfo[];
  readonly audioAnalysis?: readonly AudioTrackAnalysis[];
}

export interface ExternalSubtitleFile {
  readonly path: string;
  readonly relativePath: string;
  readonly extension: string;
  readonly language: Iso639_2Code;
  readonly isForced: boolean;
  readonly isHearingImpaired: boolean;
  readonly isLanguageAmbiguous: boolean;
  readonly idxPairPath?: string;
  readonly missingIdxWarning?: string;
  readonly downloadedFrom?: SubtitleProviderId;
  readonly downloadOrigin?: 'auto' | 'manual';
  readonly syncReport?: SubtitleSyncReport;
}

export interface SubtitleCue {
  readonly startSec: number;
  readonly endSec: number;
  readonly text: string;
}

const SubtitleSyncClassificationSchema = v.picklist(SUBTITLE_SYNC_CLASSIFICATIONS);
export type SubtitleSyncClassification = v.InferOutput<typeof SubtitleSyncClassificationSchema>;

const SubtitleSyncReferenceSourceSchema = v.picklist(SUBTITLE_SYNC_REFERENCE_SOURCES);
export type SubtitleSyncReferenceSource = v.InferOutput<typeof SubtitleSyncReferenceSourceSchema>;

const SubtitleSyncWindowSlotSchema = v.picklist(SUBTITLE_SYNC_WINDOW_SLOTS);
export type SubtitleSyncWindowSlot = v.InferOutput<typeof SubtitleSyncWindowSlotSchema>;

const SubtitleSyncFacetValueSchema = v.picklist(SUBTITLE_SYNC_FACET_VALUES);
export type SubtitleSyncFacetValue = v.InferOutput<typeof SubtitleSyncFacetValueSchema>;

const VocalBinarizationModeSchema = v.picklist(VOCAL_BINARIZATION_MODES);
export type VocalBinarizationMode = v.InferOutput<typeof VocalBinarizationModeSchema>;

const TrackInspectorModeSchema = v.picklist(TRACK_INSPECTOR_MODES);
export type TrackInspectorMode = v.InferOutput<typeof TrackInspectorModeSchema>;

const SubtitleSyncWindowSchema = v.object({
  slot: SubtitleSyncWindowSlotSchema,
  srcStartSec: v.number(),
  lagSec: v.number(),
  corr: v.number()
});
export type SubtitleSyncWindow = v.InferOutput<typeof SubtitleSyncWindowSchema>;

export const SubtitleSyncReportSchema = v.object({
  classification: SubtitleSyncClassificationSchema,
  confidencePercent: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(100)),
  meanCorr: v.number(),
  offsetSec: v.number(),
  scaleFactor: v.number(),
  maxMidResSec: v.number(),
  referenceSource: SubtitleSyncReferenceSourceSchema,
  firstVoiceRefSec: v.optional(v.number()),
  firstVoiceSubSec: v.optional(v.number()),
  lastVoiceRefSec: v.optional(v.number()),
  lastVoiceSubSec: v.optional(v.number()),
  windows: v.array(SubtitleSyncWindowSchema),
  repaired: v.boolean(),
  ignoredByUser: v.boolean(),
  manualVerified: v.optional(v.boolean()),
  reviewWarning: v.optional(v.string()),
  checkedAt: v.string()
});
export type SubtitleSyncReport = v.InferOutput<typeof SubtitleSyncReportSchema>;

export const SubtitleProviderIdSchema = v.picklist(SUBTITLE_PROVIDER_IDS);
const SubtitleVariantSchema = v.picklist(SUBTITLE_VARIANTS);
const AutoSubtitleStatusSchema = v.picklist(AUTO_SUBTITLE_STATUSES);
const SubtitleProviderStatusSchema = v.picklist(SUBTITLE_PROVIDER_STATUSES);
const SubtitleProviderAuthModeSchema = v.picklist(SUBTITLE_PROVIDER_AUTH_MODES);
const SubtitleCooldownKindSchema = v.picklist(SUBTITLE_COOLDOWN_KINDS);

export type SubtitleProviderId = v.InferOutput<typeof SubtitleProviderIdSchema>;
export type SubtitleProviderStatus = v.InferOutput<typeof SubtitleProviderStatusSchema>;
export type SubtitleProviderAuthMode = v.InferOutput<typeof SubtitleProviderAuthModeSchema>;
export type SubtitleCooldownKind = v.InferOutput<typeof SubtitleCooldownKindSchema>;

export interface SubtitleProviderQuotaInfo {
  readonly provider: SubtitleProviderId;
  readonly displayName: string;
  readonly shortCode: string;
  readonly authMode: SubtitleProviderAuthMode;
  readonly configured: boolean;
  readonly enabled: boolean;
  readonly status: SubtitleProviderStatus;
  readonly remainingDownloads: number | null;
  readonly allowedDownloads: number | null;
  readonly usedDownloadsToday: number;
  readonly resetAt: string | null;
  readonly cooldownKind: SubtitleCooldownKind | null;
  readonly lastError: string | null;
  readonly lastCheckedAt: string | null;
}

export interface SseSubtitleProvidersEvent {
  readonly providers: readonly SubtitleProviderQuotaInfo[];
}

export type SubtitleVariant = v.InferOutput<typeof SubtitleVariantSchema>;

export interface SubtitleCandidate {
  readonly id: string;
  readonly provider: SubtitleProviderId;
  readonly language: Iso639_2Code;
  readonly variant: SubtitleVariant;
  readonly releaseName: string;
  readonly downloadUrl: string;
  readonly remoteFileId?: number;
  readonly hashMatch: boolean;
  readonly downloadCount?: number;
  readonly isArchive?: boolean;
  readonly score: number;
}

const SubtitleProviderSearchOutcomeSchema = v.picklist(SUBTITLE_PROVIDER_SEARCH_OUTCOMES);
export type SubtitleProviderSearchOutcome = v.InferOutput<
  typeof SubtitleProviderSearchOutcomeSchema
>;

export interface SubtitleProviderSearchSummary {
  readonly provider: SubtitleProviderId;
  readonly count: number;
  readonly outcome: SubtitleProviderSearchOutcome;
  readonly detail?: string;
}

export interface SubtitleSearchResult {
  readonly candidates: readonly SubtitleCandidate[];
  readonly providerSummaries: readonly SubtitleProviderSearchSummary[];
}

export type AutoSubtitleStatus = v.InferOutput<typeof AutoSubtitleStatusSchema>;

export interface AutoSubtitleInfo {
  readonly status: AutoSubtitleStatus;
  readonly provider?: SubtitleProviderId;
  readonly variant?: SubtitleVariant;
  readonly message?: string;
}

export interface PlexTagContext {
  readonly trackSelection?: TrackSelection;
  readonly audioNormalization?: AudioNormalizationConfig;
}

const MetadataCandidateSchema = v.object({
  title: v.string(),
  year: v.optional(v.number()),
  imdbId: v.optional(v.custom<ImdbId>((val) => typeof val === 'string' && /^tt\d+$/i.test(val))),
  tvdbId: v.optional(v.custom<TvdbId>((val) => typeof val === 'string' && /^\d+$/.test(val))),
  tmdbId: v.optional(v.custom<TmdbId>((val) => typeof val === 'string' && /^\d+$/.test(val))),
  overview: v.optional(v.string()),
  isAnimated: v.optional(v.boolean()),
  presentInLibrary: v.optional(OutputCategorySchema),
  source: MetadataCandidateSourceSchema
});

export interface MetadataCandidate {
  readonly title: string;
  readonly year?: number;
  readonly imdbId?: ImdbId;
  readonly tvdbId?: TvdbId;
  readonly tmdbId?: TmdbId;
  readonly overview?: string;
  readonly isAnimated?: boolean;
  readonly presentInLibrary?: OutputCategory;
  readonly source: MetadataCandidateSource;
}

const UserItemOverridesSchema = v.object({
  mediaKind: v.optional(v.boolean()),
  category: v.optional(v.boolean()),
  selectedMetadata: v.optional(v.boolean())
});
export type UserItemOverrides = v.InferOutput<typeof UserItemOverridesSchema>;

export const ItemManualOverridePayloadSchema = v.object({
  mediaKind: v.optional(MediaKindSchema),
  category: v.optional(OutputCategorySchema),
  selectedMetadata: v.nullish(MetadataCandidateSchema),
  candidates: v.optional(v.array(MetadataCandidateSchema)),
  edition: v.nullish(v.string()),
  episodeOrder: v.optional(EpisodeOrderModeSchema),
  include: v.optional(v.boolean()),
  userOverrides: v.optional(UserItemOverridesSchema)
});
export type ItemManualOverridePayload = v.InferOutput<typeof ItemManualOverridePayloadSchema>;

export interface ItemPatch {
  readonly mediaKind?: MediaKind;
  readonly category?: OutputCategory;
  readonly edition?: string;
  readonly include?: boolean;
  readonly selectedMetadata?: MetadataCandidate;
  readonly candidates?: readonly MetadataCandidate[];
  readonly episodeOrder?: EpisodeOrderMode;
  readonly trackSelection?: TrackSelection;
  readonly trackSelectionTemplate?: TrackSelection;
  readonly audioNormalization?: AudioNormalizationConfig;
}

export interface EpisodeInfo {
  readonly seasonNumber: number;
  readonly episodeStart: number;
  readonly episodeEnd?: number;
  readonly airDate?: string;
  readonly episodeTitle?: string;
  readonly splitPart?: string;
}

export interface TrackSelection {
  readonly audioTracks: readonly {
    readonly streamOrder: number;
    readonly include: boolean;
    readonly language: Iso639_2Code;
    readonly isDefault: boolean;
  }[];
  readonly subtitleMergeMode: SubtitleMergeMode;
  readonly includedInternalSubtitles: readonly number[];
  readonly externalSubtitleOrder: readonly string[];
  readonly needsUserPrompt: boolean;
  readonly promptReason?: string;
  readonly audioNormalization?: AudioNormalizationConfig;
  readonly audioFilterCustomized?: boolean;
  readonly subtitlesCustomized?: boolean;
  readonly skipAutoSubtitles?: boolean;
}

export interface ScannedItem {
  readonly id: ItemId;
  readonly sourcePath: string;
  readonly relativePath: string;
  readonly fileName: string;
  readonly mediaKind: MediaKind;
  readonly category: OutputCategory;
  readonly include: boolean;
  readonly parsedTitle: string;
  readonly parsedYear?: number;
  readonly edition?: string;
  readonly tags: readonly string[];
  readonly splitPart?: string;
  readonly episode?: EpisodeInfo;
  readonly probe: MediaProbeSummary;
  readonly contentHash?: string;
  readonly externalSubtitles: readonly ExternalSubtitleFile[];
  readonly candidates: readonly MetadataCandidate[];
  readonly selectedMetadata?: MetadataCandidate;
  readonly episodeOrder: EpisodeOrderMode;
  readonly trackSelection: TrackSelection;
  readonly warnings: readonly string[];
  readonly projectedDestination?: string;
  readonly subtitleStatus?: AutoSubtitleInfo;
  readonly userOverrides?: UserItemOverrides;
}

export interface ConflictComparison<TId extends string = ItemId> {
  readonly itemId: TId;
  readonly sourceFileName?: string;
  readonly kind: ConflictKind;
  readonly destinationPath: string;
  readonly existingPath?: string;
  readonly displayPath?: string;
  readonly incoming: MediaProbeSummary;
  readonly existing?: MediaProbeSummary;
  readonly collidingItemIds?: readonly ItemId[];
  readonly decision?: ConflictDecision;
}

export interface DiskSpaceCheck {
  readonly category: OutputCategory;
  readonly targetRoot: string;
  readonly availableBytes: number;
  readonly requiredBytes: number;
  readonly sufficient: boolean;
}

export type JobStageKind = (typeof JOB_STAGE_KINDS)[number];

export interface ActiveParallelTask {
  readonly slot: number;
  readonly fileName: string;
  readonly itemId?: ItemId;
  readonly taskKey?: string;
  readonly canSkip?: boolean;
  readonly percent?: number;
  readonly stageLabel?: string;
}

export type JobStageBadgeKey = (typeof JOB_STAGE_BADGE_KEYS)[number];

export interface JobGroupProgress {
  readonly groupId: string;
  readonly badgeKey: JobStageBadgeKey;
  readonly badgeText: string;
  readonly label: string;
  readonly completedItems: number;
  readonly totalItems: number;
  readonly percent: number;
}

export interface SlotProgressSnapshot {
  readonly completed: number;
  readonly total: number;
  readonly completedUnits: number;
  readonly totalUnits: number;
  readonly overallFraction: number;
  readonly activeFraction: number;
  readonly activeTasks: readonly ActiveParallelTask[];
}

export interface ActiveJobProgress {
  readonly jobId: JobId;
  readonly totalItems: number;
  readonly completedItems: number;
  readonly activeTasks: readonly ActiveParallelTask[];
  readonly currentPercent: number;
  readonly stage?: JobStageKind;
  readonly stageLabel?: string;
  readonly etaSeconds?: number;
  readonly etaState?: EtaState;
  readonly drainRequested?: boolean;
  readonly audioAnalysisActive?: boolean;
  readonly subtitlesDownloadActive?: boolean;
  readonly subtitleSyncActive?: boolean;
  readonly activeGroups?: readonly JobGroupProgress[];
}

export interface BulkItemPatchRequest {
  readonly revision: number;
  readonly itemIds: readonly ItemId[];
  readonly patch: ItemPatch;
}

export type MountPathsMap = Readonly<Record<OutputCategory, string>> & {
  readonly configDir: string;
  readonly inputDir: string;
  readonly backupDir: string;
};

export type VerifierEntryId = Brand<string, 'VerifierEntryId'>;

export function asVerifierEntryId(value: string): VerifierEntryId {
  return value as VerifierEntryId;
}

export type VerifierIssueCode = (typeof VERIFIER_ISSUE_CODES)[number];

export type VerifierRenameKind =
  | 'move-to-input'
  | 'file'
  | 'season-dir'
  | 'root-dir'
  | 'delete-dir';

export interface VerifierRenameStep {
  readonly kind: VerifierRenameKind;
  readonly fromRelative: string;
  readonly toRelative: string;
}

export interface VerifierEntry {
  readonly id: VerifierEntryId;
  readonly category: OutputCategory;
  readonly mediaKind: MediaKind;
  readonly currentRootName: string;
  readonly expectedRootName: string;
  readonly issues: readonly VerifierIssueCode[];
  readonly steps: readonly VerifierRenameStep[];
  readonly collisionTarget?: string;
  readonly collisionComparison?: ConflictComparison<VerifierEntryId>;
  readonly providerTag?: string;
  readonly resolvedTitle?: string;
  readonly resolvedYear?: number;
}

export interface VerifierSummary {
  readonly librariesScanned: number;
  readonly totalRootsAnalyzed: number;
  readonly totalSeasonDirsAnalyzed: number;
  readonly totalFilesAnalyzed: number;
  readonly compliantRoots: number;
  readonly issueCount: number;
  readonly scannedAt: string;
}

export interface VerifierProgress {
  readonly completed: number;
  readonly total: number;
  readonly percent: number;
  readonly stageLabel: string;
  readonly activeTasks: readonly ActiveParallelTask[];
  readonly activeGroups?: readonly JobGroupProgress[];
  readonly etaSeconds?: number;
  readonly etaState?: EtaState;
}

export interface VerifierState {
  readonly scanning: boolean;
  readonly fixing: boolean;
  readonly progress?: VerifierProgress | null;
  readonly summary: VerifierSummary | null;
  readonly entries: readonly VerifierEntry[];
  readonly lastFixResult?: {
    readonly renamedFiles: number;
    readonly renamedDirs: number;
    readonly movedToInput?: number;
    readonly errors: readonly string[];
  } | null;
}

const ServerInitStatusSchema = v.picklist(SERVER_INIT_STATUSES);
export type ServerInitStatus = v.InferOutput<typeof ServerInitStatusSchema>;

const ConnectionStatusSchema = v.picklist(CONNECTION_STATUSES);
export type ConnectionStatus = v.InferOutput<typeof ConnectionStatusSchema>;

const JobRetryAttemptSchema = v.picklist(JOB_RETRY_ATTEMPTS);
export type JobRetryAttempt = v.InferOutput<typeof JobRetryAttemptSchema>;

export interface JobItemError {
  readonly itemId: ItemId;
  readonly fileName: string;
  readonly attempt: JobRetryAttempt;
  readonly message: string;
  readonly timestamp: string;
}

export interface OrganizerStatePayload {
  readonly phase: JobPhase;
  readonly initStatus?: ServerInitStatus;
  readonly ffmpegVersion?: string | null;
  readonly revision: number;
  readonly lockOwnerClientId: ClientId | null;
  readonly mountPaths: MountPathsMap;
  readonly items: readonly ScannedItem[];
  readonly activeJob: ActiveJobProgress | null;
  readonly lastError?: string | null;
  readonly lastJobErrors?: readonly JobItemError[];
  readonly logs?: readonly SseLogEvent[];
  readonly verifier?: VerifierState;
  readonly preferredLanguages?: readonly MetadataLanguageCode[];
  readonly audioPreferredLanguages?: readonly AudioLanguageCode[];
  readonly conflictResolutions?: Readonly<Partial<Record<ItemId, ConflictDecision>>>;
  readonly appTimeZone?: string;
  readonly subtitleProviders?: readonly SubtitleProviderQuotaInfo[];
}

export interface SseProgressEvent {
  readonly jobId: JobId;
  readonly activeTasks: readonly ActiveParallelTask[];
  readonly totalItems?: number;
  readonly completedItems?: number;
  readonly percent: number;
  readonly stage?: JobStageKind;
  readonly stageLabel?: string;
  readonly etaSeconds?: number;
  readonly etaState?: EtaState;
  readonly drainRequested?: boolean;
  readonly audioAnalysisActive?: boolean;
  readonly subtitlesDownloadActive?: boolean;
  readonly subtitleSyncActive?: boolean;
  readonly activeGroups?: readonly JobGroupProgress[];
}

export const EtaWorkTypeSchema = v.picklist(ETA_WORK_TYPES);
export type EtaWorkType = v.InferOutput<typeof EtaWorkTypeSchema>;

export const EtaChannelProfileSchema = v.picklist(ETA_CHANNEL_PROFILES);
export type EtaChannelProfile = v.InferOutput<typeof EtaChannelProfileSchema>;

const EtaWorkUnitKindSchema = v.picklist(ETA_WORK_UNIT_KINDS);
export type EtaWorkUnitKind = v.InferOutput<typeof EtaWorkUnitKindSchema>;

const EtaStateSchema = v.picklist(ETA_STATES);
export type EtaState = v.InferOutput<typeof EtaStateSchema>;

const EtaRateSourceSchema = v.picklist(ETA_RATE_SOURCES);
export type EtaRateSource = v.InferOutput<typeof EtaRateSourceSchema>;

const EtaSimulatedItemStatusSchema = v.picklist(ETA_SIMULATED_ITEM_STATUSES);
export type EtaSimulatedItemStatus = v.InferOutput<typeof EtaSimulatedItemStatusSchema>;

const EtaSimulationModeSchema = v.picklist(ETA_SIMULATION_MODES);
export type EtaSimulationMode = v.InferOutput<typeof EtaSimulationModeSchema>;

const EtaStepKindSchema = v.picklist(ETA_STEP_KINDS);
export type EtaStepKind = v.InferOutput<typeof EtaStepKindSchema>;

const EtaActiveStageSchema = v.picklist(ETA_ACTIVE_STAGES);
export type EtaActiveStage = v.InferOutput<typeof EtaActiveStageSchema>;

export interface EtaRateDiagnostic {
  readonly workType: EtaWorkType;
  readonly profile: EtaChannelProfile;
  readonly baselineRate?: number;
  readonly liveRate?: number;
  readonly effectiveRate: number;
  readonly source: EtaRateSource;
  readonly sampleCount: number;
}

export interface EtaSimulatedStep {
  readonly workType: EtaWorkType;
  readonly profile: EtaChannelProfile;
  readonly totalUnits: number;
  readonly completedUnits: number;
  readonly remainingUnits: number;
  readonly totalSeconds: number;
  readonly remainingSeconds: number;
  readonly rateUsed: number;
  readonly rateSource: EtaRateSource;
}

export interface EtaSimulatedSlotItem {
  readonly itemId: EtaSimulationEntryId;
  readonly fileName: string;
  readonly status: EtaSimulatedItemStatus;
  readonly totalSeconds: number;
  readonly remainingSeconds: number;
  readonly steps: readonly EtaSimulatedStep[];
}

export interface EtaSimulatedSlot {
  readonly slotIndex: number;
  readonly totalSeconds: number;
  readonly items: readonly EtaSimulatedSlotItem[];
}

export interface EtaSimulationSnapshot {
  readonly generatedAtMs: number;
  readonly hostKey: string;
  readonly mode: EtaSimulationMode;
  readonly workerCount: number;
  readonly etaSeconds?: number;
  readonly etaState: EtaState;
  readonly weightedFraction: number;
  readonly fallbackShare: number;
  readonly rates: readonly EtaRateDiagnostic[];
  readonly slots: readonly EtaSimulatedSlot[];
}

export interface SseLogEvent {
  readonly level: LogLevel;
  readonly message: string;
  readonly timestamp: string;
}

export const MetadataLanguageCodeSchema = v.picklist(METADATA_LANGUAGE_CODES);
export type MetadataLanguageCode = v.InferOutput<typeof MetadataLanguageCodeSchema>;

export const AudioLanguageCodeSchema = v.picklist(AUDIO_LANGUAGE_CODES);
export type AudioLanguageCode = v.InferOutput<typeof AudioLanguageCodeSchema>;

export type MetadataProviderId = 'imdb' | 'omdb' | 'tvdb' | 'tvmaze';

const SubtitleSyncBusyStateSchema = v.picklist(SUBTITLE_SYNC_BUSY_STATES);
export type SubtitleSyncBusyState = v.InferOutput<typeof SubtitleSyncBusyStateSchema>;

export type MetadataFailureKind =
  | 'provider_down'
  | 'rate_limited'
  | 'auth_failed'
  | 'schema_incompatible';

export interface MetadataDiagnostic {
  readonly provider: MetadataProviderId;
  readonly kind: MetadataFailureKind;
  readonly message: string;
  readonly statusCode?: number;
}

export interface MetadataLookupOptions {
  readonly onDiagnostic?: (diagnostic: MetadataDiagnostic) => void;
  readonly onLog?: (level: LogLevel, message: string) => void;
  readonly throwOnFailure?: boolean;
  readonly preferredLanguages?: readonly MetadataLanguageCode[];
}

export interface SubtitleSyncProgressEvent {
  readonly itemId: ItemId;
  readonly percent: number;
  readonly stageLabel?: string;
}

/** Filters an untrusted record into a typed map of valid `ConflictDecision` entries. */
export function sanitizeConflictResolutions(
  raw: Record<string, unknown>
): Partial<Record<ItemId, ConflictDecision>> {
  const result: Partial<Record<ItemId, ConflictDecision>> = {};
  for (const [id, decision] of Object.entries(raw)) {
    if (decision === 'overwrite' || decision === 'ignore') {
      result[asItemId(id)] = decision;
    }
  }
  return result;
}
