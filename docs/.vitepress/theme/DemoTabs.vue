<script setup lang="ts">
import { ref } from "vue";
import DemoVideo from "./DemoVideo.vue";

export interface DemoTabItem {
  id: string;
  label: string;
  src: string;
  poster: string;
  duration: string;
  caption: string;
  compact?: boolean;
}

const props = defineProps<{
  items: DemoTabItem[];
}>();

const activeId = ref(props.items[0]?.id ?? "");
</script>

<template>
  <div class="kb-demo-tabs">
    <div class="kb-demo-tabbar" role="tablist" aria-label="Kernbox Video Showcases">
      <button
        v-for="item in items"
        :key="item.id"
        type="button"
        role="tab"
        class="kb-demo-tab"
        :class="{ active: activeId === item.id }"
        :aria-selected="activeId === item.id"
        @click="activeId = item.id"
      >
        {{ item.label }}
        <span class="kb-demo-tab-dur">{{ item.duration }}</span>
      </button>
    </div>
    <template v-for="item in items" :key="item.id">
      <div v-if="activeId === item.id" class="kb-demo-panel" role="tabpanel">
        <DemoVideo
          :src="item.src"
          :poster="item.poster"
          :duration="item.duration"
          :caption="item.caption"
          :compact="item.compact"
        />
      </div>
    </template>
  </div>
</template>

<style scoped>
.kb-demo-tabs {
  margin: 1.5rem 0 2rem;
}

.kb-demo-tabbar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 0.75rem;
}

.kb-demo-tab {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  border-radius: 999px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-2);
  font-size: 0.88rem;
  font-weight: 500;
  cursor: pointer;
  transition: all 0.15s ease;
}

.kb-demo-tab:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-text-1);
}

.kb-demo-tab.active {
  background: var(--vp-c-brand-soft);
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
  font-weight: 600;
}

.kb-demo-tab-dur {
  font-size: 0.75rem;
  opacity: 0.78;
  font-variant-numeric: tabular-nums;
}

.kb-demo-panel :deep(.kb-video-frame) {
  margin-top: 0.5rem;
  margin-bottom: 0;
}
</style>
