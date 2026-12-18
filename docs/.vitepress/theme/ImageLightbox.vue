<script setup lang="ts">
import { onMounted, onUnmounted, ref } from "vue";

const activeSrc = ref<string | null>(null);
const activeAlt = ref("");

function onDocClick(e: MouseEvent) {
  const target = e.target as HTMLElement | null;
  if (!target || target.tagName !== "IMG") return;
  if (!target.closest(".vp-doc")) return;
  const img = target as HTMLImageElement;
  if (!img.src || img.naturalWidth < 200) return;
  activeSrc.value = img.currentSrc || img.src;
  activeAlt.value = img.alt || "";
}

function onKeyDown(e: KeyboardEvent) {
  if (e.key === "Escape" && activeSrc.value) {
    activeSrc.value = null;
  }
}

onMounted(() => {
  document.addEventListener("click", onDocClick);
  window.addEventListener("keydown", onKeyDown);
});

onUnmounted(() => {
  document.removeEventListener("click", onDocClick);
  window.removeEventListener("keydown", onKeyDown);
});
</script>

<template>
  <Teleport to="body">
    <div
      v-if="activeSrc"
      class="kb-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label="Zoomed screenshot"
      @click="activeSrc = null"
    >
      <button type="button" class="kb-lightbox-close" aria-label="Close zoom" @click.stop="activeSrc = null">✕</button>
      <img :src="activeSrc" :alt="activeAlt" class="kb-lightbox-img" @click.stop />
      <p v-if="activeAlt" class="kb-lightbox-caption">{{ activeAlt }}</p>
    </div>
  </Teleport>
</template>

<style scoped>
.kb-lightbox {
  position: fixed;
  inset: 0;
  z-index: 9999;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 24px;
  background: rgba(5, 8, 15, 0.88);
  backdrop-filter: blur(6px);
  cursor: zoom-out;
}

.kb-lightbox-img {
  max-width: 94vw;
  max-height: 86vh;
  border-radius: 10px;
  border: 1px solid rgba(148, 163, 184, 0.28);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.65);
  cursor: default;
}

.kb-lightbox-caption {
  margin: 0;
  color: #cbd5e1;
  font-size: 0.88rem;
  text-align: center;
  max-width: 780px;
}

.kb-lightbox-close {
  position: fixed;
  top: 18px;
  right: 22px;
  width: 38px;
  height: 38px;
  border-radius: 999px;
  border: 1px solid rgba(148, 163, 184, 0.35);
  background: rgba(15, 23, 42, 0.85);
  color: #f8fafc;
  font-size: 16px;
  cursor: pointer;
}

.kb-lightbox-close:hover {
  background: rgba(56, 189, 248, 0.25);
  border-color: #38bdf8;
}
</style>
