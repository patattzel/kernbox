<script setup lang="ts">
import { ref } from "vue";

defineProps<{
  src: string;
  poster?: string;
  caption?: string;
  duration?: string;
  compact?: boolean;
}>();

const videoEl = ref<HTMLVideoElement | null>(null);
const playing = ref(false);

function togglePlay() {
  const v = videoEl.value;
  if (!v) return;
  if (v.paused) {
    v.play().catch(() => {});
  } else {
    v.pause();
  }
}
</script>

<template>
  <figure class="kb-video-frame" :class="{ 'kb-video-compact': compact }">
    <div class="kb-video-stage">
      <video
        ref="videoEl"
        :src="src"
        :poster="poster"
        controls
        playsinline
        muted
        loop
        preload="metadata"
        @play="playing = true"
        @pause="playing = false"
        @ended="playing = false"
      />
      <button
        v-if="!playing"
        type="button"
        class="kb-video-play-overlay"
        aria-label="Play demo video"
        @click="togglePlay"
      >
        <span class="kb-play-pill">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <polygon points="6 4 20 12 6 20 6 4" />
          </svg>
          <span>Watch demo{{ duration ? ` · ${duration}` : "" }}</span>
        </span>
      </button>
    </div>
    <figcaption v-if="caption">{{ caption }}</figcaption>
  </figure>
</template>

<style scoped>
.kb-video-frame {
  margin: 1.5rem 0;
  border-radius: 12px;
  overflow: hidden;
  border: 1px solid var(--vp-c-divider);
  background: #080c14;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.24);
}

.kb-video-frame.kb-video-compact {
  max-width: 340px;
  margin-left: auto;
  margin-right: auto;
}

.kb-video-stage {
  position: relative;
  background: #080c14;
}

.kb-video-frame video {
  display: block;
  width: 100%;
  height: auto;
  background: #080c14;
}

.kb-video-play-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(180deg, rgba(8, 12, 20, 0.14) 0%, rgba(8, 12, 20, 0.42) 100%);
  border: none;
  cursor: pointer;
  transition: background 0.2s ease;
}

.kb-video-play-overlay:hover {
  background: linear-gradient(180deg, rgba(8, 12, 20, 0.08) 0%, rgba(8, 12, 20, 0.3) 100%);
}

.kb-play-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 10px 18px;
  border-radius: 999px;
  background: rgba(14, 165, 233, 0.94);
  color: #ffffff;
  font-weight: 600;
  font-size: 0.92rem;
  letter-spacing: 0.01em;
  box-shadow: 0 8px 24px rgba(2, 132, 199, 0.45);
  transition: transform 0.15s ease, background 0.15s ease;
}

.kb-video-play-overlay:hover .kb-play-pill {
  transform: scale(1.04);
  background: #0ea5e9;
}

.kb-video-frame figcaption {
  padding: 0.65rem 1rem;
  font-size: 0.85rem;
  color: var(--vp-c-text-2);
  border-top: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}
</style>
