<script setup lang="ts">
defineProps<{
  src: string;
  caption?: string;
  poster?: string;
  compact?: boolean;
}>();
</script>

<template>
  <figure class="kb-video-frame" :class="{ 'kb-video-compact': compact }">
    <video
      :src="src"
      :poster="poster"
      controls
      playsinline
      muted
      loop
      preload="metadata"
    />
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
  max-width: 360px;
  margin-left: auto;
  margin-right: auto;
}

.kb-video-frame video {
  display: block;
  width: 100%;
  height: auto;
  background: #080c14;
}

.kb-video-frame figcaption {
  padding: 0.65rem 1rem;
  font-size: 0.85rem;
  color: var(--vp-c-text-2);
  border-top: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}
</style>
