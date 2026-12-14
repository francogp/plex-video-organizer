<script setup lang="ts">
import { ISO_639_2_LABELS, ISO_639_2_PRESETS } from '../../domain/constants.ts';
import type { AudioTrackDecision, MediaProbeSummary } from '../../domain/types.ts';

const props = defineProps<{
  readonly audioStreams: MediaProbeSummary['audioStreams'];
  readonly audioTracks: readonly AudioTrackDecision[];
  readonly includedAudioCount: number;
}>();

const emit = defineEmits<{
  'update-lang': [idx: number, raw: string];
  'set-default': [idx: number];
  'toggle-include': [idx: number];
}>();

function formatAudioSummary(stream: MediaProbeSummary['audioStreams'][number] | undefined): string {
  if (!stream) {
    return 'audio';
  }
  const parts: string[] = [stream.codecName];
  if (stream.profile && stream.profile.toLowerCase() !== stream.codecName.toLowerCase()) {
    parts.push(stream.profile);
  }
  if (stream.channelLayout) {
    parts.push(stream.channelLayout);
  } else if (stream.channels) {
    parts.push(`${String(stream.channels)}ch`);
  }
  if (stream.bitrateBps && stream.bitrateBps > 0) {
    parts.push(`${String(Math.round(stream.bitrateBps / 1000))} kbps`);
  }
  if (stream.sampleRateHz && stream.sampleRateHz > 0) {
    parts.push(`${String(Number((stream.sampleRateHz / 1000).toFixed(1)))} kHz`);
  }
  return parts.join(' · ');
}

function getAudioDispositions(
  stream: MediaProbeSummary['audioStreams'][number] | undefined
): readonly { readonly label: string; readonly title: string }[] {
  if (!stream) {
    return [];
  }
  const flags: {
    readonly flag: boolean | undefined;
    readonly label: string;
    readonly title: string;
  }[] = [
    { flag: stream.isAudioDescription, label: 'AD', title: 'Audio Description (Visual Impaired)' },
    { flag: stream.isCommentary, label: 'Commentary', title: 'Director / Cast Commentary' },
    { flag: stream.isHearingImpaired, label: 'HI', title: 'Hearing Impaired' },
    { flag: stream.isOriginal, label: 'Original', title: 'Original Audio' },
    { flag: stream.isDub, label: 'Dub', title: 'Dubbed Audio' }
  ];
  return flags.filter((entry) => Boolean(entry.flag)).map(({ label, title }) => ({ label, title }));
}
function isTrackUndetermined(track: AudioTrackDecision): boolean {
  return track.include && track.language.trim().toLowerCase() === 'und';
}

function onCustomCodeChange(idx: number, track: AudioTrackDecision, event: Event): void {
  const input = event.target as HTMLInputElement;
  const clean = input.value.trim().toLowerCase();
  if (!/^[a-z]{3}$/.test(clean) || clean === 'und') {
    input.value = track.language;
    return;
  }
  emit('update-lang', idx, clean);
}
</script>

<template>
  <section class="vo-section">
    <div class="vo-section-head">
      <h3>Audio Tracks</h3>
      <span class="vo-hint">
        {{ props.includedAudioCount }}/{{ props.audioTracks.length }} included
      </span>
    </div>

    <div class="vo-operator-list vo-track-list">
      <div
        v-for="(track, idx) in props.audioTracks"
        :key="track.streamOrder"
        class="vo-operator-row vo-track-card"
        :class="{
          'vo-track-card--skipped': !track.include,
          'vo-track-card--error': isTrackUndetermined(track),
          'vo-operator-row--active': track.isDefault && track.include && !isTrackUndetermined(track)
        }"
      >
        <div class="vo-track-main">
          <div class="vo-track-identity">
            <span class="vo-badge vo-mono">#{{ track.streamOrder }}</span>
            <span class="vo-mono vo-track-codec">
              {{ formatAudioSummary(props.audioStreams[idx]) }}
            </span>
            <span
              v-for="flag in getAudioDispositions(props.audioStreams[idx])"
              :key="flag.label"
              class="vo-badge"
              :title="flag.title"
            >
              {{ flag.label }}
            </span>
            <span v-if="!track.include" class="vo-badge vo-badge--danger">Skipped</span>
            <span v-else-if="isTrackUndetermined(track)" class="vo-badge vo-badge--danger">
              ⚠ Language required
            </span>
            <span v-if="props.audioStreams[idx]?.title" class="vo-hint">
              {{ props.audioStreams[idx]?.title }}
            </span>
          </div>

          <div class="vo-lang-inputs">
            <label :for="`aud-lang-${String(idx)}`" class="vo-control-label">Language</label>
            <select
              :id="`aud-lang-${String(idx)}`"
              class="vo-input"
              :disabled="!track.include"
              :value="
                ISO_639_2_PRESETS.includes(track.language as (typeof ISO_639_2_PRESETS)[number])
                  ? track.language
                  : ''
              "
              @change="emit('update-lang', idx, ($event.target as HTMLSelectElement).value)"
            >
              <option value="" disabled>Custom</option>
              <option
                v-for="code in ISO_639_2_PRESETS"
                :key="code"
                :value="code"
                :disabled="code === 'und'"
              >
                {{ code }} — {{ ISO_639_2_LABELS[code] }}
              </option>
            </select>
            <input
              :id="`aud-code-${String(idx)}`"
              type="text"
              maxlength="3"
              class="vo-input vo-code-input vo-mono"
              :disabled="!track.include"
              :value="track.language"
              :aria-label="`Custom ISO 639-2 code for stream ${String(track.streamOrder)}`"
              @change="onCustomCodeChange(idx, track, $event)"
            />
          </div>
        </div>

        <div class="vo-track-actions">
          <label :for="`aud-def-${String(idx)}`" class="vo-radio-pill">
            <input
              :id="`aud-def-${String(idx)}`"
              type="radio"
              name="defaultAudio"
              :checked="track.isDefault"
              :disabled="!track.include"
              @change="emit('set-default', idx)"
            />
            Default
          </label>
          <button
            :id="`aud-skip-${String(idx)}`"
            type="button"
            class="vo-btn vo-btn--xs"
            :class="{ 'vo-btn--danger': !track.include }"
            :disabled="track.include && props.includedAudioCount <= 1"
            :title="
              track.include && props.includedAudioCount <= 1
                ? 'At least one audio track must remain included'
                : track.include
                  ? 'Mark track as Skip to remove it from output'
                  : 'Include this audio track in output'
            "
            @click="emit('toggle-include', idx)"
          >
            <span aria-hidden="true">{{ track.include ? '⏭️' : '✅' }}</span>
            {{ track.include ? 'Skip' : 'Include' }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped lang="scss">
.vo-track-list {
  gap: 0;
}

.vo-track-card {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: var(--vo-space-3);
}

.vo-track-main {
  display: grid;
  gap: var(--vo-space-2);
  min-width: 0;
  flex: 1 1 260px;
}

.vo-track-card--skipped {
  background-color: color-mix(in oklch, var(--vo-danger) 10%, var(--vo-surface));
  opacity: 0.85;
}

.vo-track-card--error {
  background-color: color-mix(in oklch, var(--vo-danger) 12%, var(--vo-surface));
  border-color: var(--vo-danger);
}

.vo-track-actions {
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-3);
}

.vo-track-identity {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-2);
  min-width: 0;
}

.vo-track-codec {
  color: var(--vo-text);
  font-size: var(--vo-text-xs);
  font-variant-numeric: tabular-nums;
}

.vo-radio-pill {
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-2);
  font-size: var(--vo-text-sm);
  cursor: pointer;
}

.vo-lang-inputs {
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-2);
}

.vo-code-input {
  width: 4.5rem;
  text-align: center;
}
</style>
