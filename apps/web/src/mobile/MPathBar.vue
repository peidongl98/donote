<script setup lang="ts">
/**
 * 文件夹路径条：胶囊轨道里的面包屑（全部 / 祖先层 / 当前层）。
 *
 * - 祖先层可点一步跳回；当前层高亮不可点。
 * - 整条路径放在一条胶囊轨道里：字号、行高、高度统一，基线/垂直居中一致，
 *   分隔符换成细线图标，暗/浅色主题都沿用现有令牌。
 * - 路径超过一屏时横向可滚，并自动滚到当前层。
 */
import { nextTick, ref, watch } from 'vue';

export interface PathCrumb {
  /** 空串 = 根目录（全部） */
  id: string;
  name: string;
}

const props = defineProps<{ items: PathCrumb[] }>();
const emit = defineEmits<{ pick: [id: string] }>();

const rail = ref<HTMLElement | null>(null);

/** 把当前层滚进可见区（靠右留出一点余量，让左边能看到上一层） */
function revealCurrent(): void {
  const el = rail.value;
  const cur = el?.querySelector<HTMLElement>('.m-path-chip.is-current');
  if (!el || !cur) return;
  const railRect = el.getBoundingClientRect();
  const curRect = cur.getBoundingClientRect();
  const edge = 16;
  const max = el.scrollWidth - el.clientWidth;
  if (curRect.right > railRect.right - edge) {
    const want = el.scrollLeft + curRect.right - (railRect.right - edge);
    // 当前层已在路径末端时直接滚到最右：不留下几像素可滚余量，右侧渐隐随之收起
    el.scrollLeft = want > max - edge ? max : want;
  } else if (curRect.left < railRect.left + edge) {
    el.scrollLeft = Math.max(0, el.scrollLeft - (railRect.left + edge - curRect.left));
  }
}

watch(
  () => props.items.map((item) => item.id).join('/'),
  async () => {
    await nextTick();
    requestAnimationFrame(revealCurrent);
  },
  { immediate: true },
);
</script>

<template>
  <div v-if="items.length > 1" ref="rail" class="m-pathbar" aria-label="文件夹路径">
    <div class="m-path-track">
      <template v-for="(item, i) in items" :key="item.id">
        <span v-if="i > 0" class="m-path-sep" aria-hidden="true">
          <svg viewBox="0 0 12 12" width="10" height="10">
            <path
              d="m4.5 2.5 3.5 3.5-3.5 3.5"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </span>
        <button
          v-if="i < items.length - 1"
          type="button"
          class="m-path-chip is-ancestor"
          @click="emit('pick', item.id)"
        >
          <span class="m-path-label">{{ item.name }}</span>
        </button>
        <span v-else class="m-path-chip is-current" aria-current="page">
          <span class="m-path-label">{{ item.name }}</span>
        </span>
      </template>
    </div>
  </div>
</template>

<style scoped>
.m-pathbar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior-x: contain;
  padding: 10px var(--m-pad) 2px;
  animation: m-path-in 200ms var(--m-ease-spring, cubic-bezier(0.34, 1.32, 0.64, 1));
}
.m-pathbar::-webkit-scrollbar {
  display: none;
}

.m-path-track {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 1px;
  height: 38px;
  padding: 0 6px;
  border-radius: var(--r-pill, 999px);
  background: var(--m-card, var(--surface));
  border: 1px solid var(--m-card-line);
  box-shadow: var(--m-chip-shadow);
}

.m-path-sep {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 30px;
  color: color-mix(in srgb, var(--text-2) 55%, transparent);
}

.m-path-chip {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 30px;
  padding: 0 10px;
  border-radius: var(--r-pill, 999px);
  font-size: 14px;
  font-weight: 550;
  line-height: 1;
  letter-spacing: 0;
  white-space: nowrap;
  color: var(--text-2);
  transition:
    background-color var(--m-dur-1, 140ms) var(--m-ease-out, ease),
    color var(--m-dur-1, 140ms) var(--m-ease-out, ease),
    transform var(--m-dur-1, 140ms) var(--m-ease-spring, ease);
}

.m-path-chip.is-ancestor:active {
  background: color-mix(in srgb, var(--text) 7%, transparent);
  color: var(--text);
  transform: scale(0.96);
}

.m-path-chip.is-current {
  color: var(--text);
  font-weight: 650;
  background: color-mix(in srgb, var(--accent) 13%, transparent);
}

.m-path-label {
  display: block;
  max-width: 148px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.m-path-chip.is-current .m-path-label {
  max-width: 200px;
}

@keyframes m-path-in {
  from {
    opacity: 0;
    transform: translateY(-8px);
  }
}

@media (prefers-reduced-motion: reduce) {
  .m-pathbar {
    animation: none;
  }
  .m-path-chip {
    transition: none;
  }
}
</style>
