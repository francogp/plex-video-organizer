<script setup lang="ts">
const props = withDefaults(
  defineProps<{
    readonly clockText: string;
    readonly totalDurationText: string;
    readonly totalDurationSeconds: number;
    readonly sliderValueSeconds: number;
    readonly isBuffering: boolean;
    readonly bufferingStatusLabel: string;
    readonly isPlaying: boolean;
    readonly quickSeekSteps: readonly number[];
    readonly hasSubtitles?: boolean;
    readonly subtitlesEnabled: boolean;
    readonly isMuted: boolean;
    readonly fastMode: boolean;
  }>(),
  {
    hasSubtitles: true
  }
);

const emit = defineEmits<{
  'scrubber-input': [event: Event];
  'scrubber-change': [event: Event];
  'toggle-play-pause': [];
  'relative-seek': [step: number];
  'toggle-subtitles': [];
  'toggle-mute': [];
  'toggle-fast-mode': [];
  'toggle-fullscreen': [];
}>();
</script>

<template>
  <div class="vo-preview-timeline">
    <div class="vo-preview-timeline__row">
      <span class="vo-mono vo-preview-timeline__clock">
        {{ props.clockText }} / {{ props.totalDurationText }}
      </span>
      <span v-if="props.isBuffering" class="vo-preview-timeline__status vo-mono">
        {{ props.bufferingStatusLabel }}
      </span>
    </div>
    <div v-if="props.totalDurationSeconds > 0" class="vo-preview-timeline__scrubber">
      <label for="vo-preview-seek" class="vo-sr-only">Seek preview timeline</label>
      <input
        id="vo-preview-seek"
        type="range"
        min="0"
        :max="props.totalDurationSeconds"
        :value="props.sliderValueSeconds"
        class="vo-preview-timeline__range"
        @input="emit('scrubber-input', $event)"
        @change="emit('scrubber-change', $event)"
      />
    </div>
    <div class="vo-preview-timeline__actions">
      <button
        id="subtitle-preview-play-btn"
        type="button"
        class="vo-btn vo-btn--primary"
        :aria-label="props.isPlaying ? 'Pause preview' : 'Play preview'"
        @click="emit('toggle-play-pause')"
      >
        <span aria-hidden="true">{{ props.isPlaying ? '⏸' : '▶' }}</span>
        {{ props.isPlaying ? 'Pause' : 'Play' }}
      </button>
      <button
        v-for="step in props.quickSeekSteps"
        :id="`subtitle-preview-seek-${String(step)}`"
        :key="step"
        type="button"
        class="vo-btn"
        @click="emit('relative-seek', step)"
      >
        <span aria-hidden="true">{{ step < 0 ? '⏪' : '⏩' }}</span>
        {{ step > 0 ? `+${step}s` : `${step}s` }}
      </button>
      <div class="vo-preview-timeline__spacer" />
      <button
        v-if="props.hasSubtitles"
        id="subtitle-preview-cc-btn"
        type="button"
        class="vo-btn"
        :aria-pressed="props.subtitlesEnabled"
        aria-label="Toggle subtitles"
        @click="emit('toggle-subtitles')"
      >
        <span aria-hidden="true">💬</span>
        {{ props.subtitlesEnabled ? 'CC On' : 'CC Off' }}
      </button>
      <button
        id="subtitle-preview-mute-btn"
        type="button"
        class="vo-btn"
        :aria-pressed="props.isMuted"
        aria-label="Toggle mute"
        @click="emit('toggle-mute')"
      >
        <span aria-hidden="true">{{ props.isMuted ? '🔇' : '🔊' }}</span>
        {{ props.isMuted ? 'Muted' : 'Audio' }}
      </button>
      <button
        id="subtitle-preview-fast-btn"
        type="button"
        class="vo-btn"
        :class="{ 'vo-btn--active': props.fastMode }"
        :aria-pressed="props.fastMode"
        aria-label="Toggle fast low-CPU preview mode"
        title="Skip non-reference frames (~8–12 fps) to halve NAS CPU usage"
        @click="emit('toggle-fast-mode')"
      >
        <span aria-hidden="true">⚡</span>
        Fast Mode
      </button>
      <button
        id="subtitle-preview-fullscreen-btn"
        type="button"
        class="vo-btn"
        aria-label="Toggle fullscreen"
        @click="emit('toggle-fullscreen')"
      >
        <span aria-hidden="true">⛶</span>
        Fullscreen
      </button>
    </div>
  </div>
</template>

<style scoped lang="scss">
.vo-preview-timeline {
  display: flex;
  flex-direction: column;
  gap: var(--vo-space-2);
}

.vo-preview-timeline__row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--vo-space-2);
}

.vo-preview-timeline__clock {
  font-size: var(--vo-text-sm);
  font-variant-numeric: tabular-nums;
}

.vo-preview-timeline__status {
  color: var(--vo-accent);
  font-size: var(--vo-text-xs);
}

.vo-preview-timeline__range {
  inline-size: 100%;
  accent-color: var(--vo-accent);
  cursor: pointer;
}

.vo-preview-timeline__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-2);

  @media (width <= 600px) {
    display: grid;
    gap: var(--vo-space-1);
    grid-template-columns: repeat(3, minmax(0, 1fr));

    .vo-btn {
      justify-content: center;
      padding: var(--vo-space-1) var(--vo-space-2);
      font-size: var(--vo-text-xs);
    }
  }
}

.vo-preview-timeline__spacer {
  flex: 1;

  @media (width <= 600px) {
    display: none;
  }
}
</style>
