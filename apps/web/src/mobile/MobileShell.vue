<script setup lang="ts">
/**
 * 移动端外壳：底部四个 Tab + 一层层推进的全屏页面。
 *
 * 与桌面端的根本区别不是「窄一点」，而是导航模型：
 * 桌面是「侧栏常驻 + 内容列」，手机是「Tab 之间平行切换、详情/编辑从右侧压进来」。
 * 所以这里没有侧栏、没有顶栏折叠，Tab 栏在详情页整条消失，把整块屏幕让给内容。
 */
import { computed } from 'vue';
import { RouterView, useRoute, useRouter } from 'vue-router';
import { useUiStore } from '@/stores/ui';

const route = useRoute();
const router = useRouter();
const ui = useUiStore();

/**
 * 原生侧滑在根页面时用这里弹提示（Index.ets 的 onBackPress 会调）。
 *
 * 不用系统的 promptAction：这个壳里调用不报错也不显示。
 * 挂 window 而不是导出一个函数，是因为原生只能 runJavaScript 进来。
 */
(window as unknown as { __donoteSay?: (text: string) => void }).__donoteSay = (text: string) => {
  ui.toast(text, 2000);
};

/** 详情 / 编辑 / 登录这类页面占满全屏，不显示 Tab */
const full = computed(() => route.meta.mFull === true);
const tab = computed(() => String(route.meta.mTab ?? 'notes'));

const TABS = [
  { key: 'notes', label: '笔记', to: '/m' },
  { key: 'folders', label: '文件夹', to: '/m/folders' },
  { key: 'search', label: '搜索', to: '/m/search' },
  { key: 'me', label: '我的', to: '/m/me' },
] as const;

function go(to: string): void {
  if (route.path !== to) void router.replace(to);
}
</script>

<template>
  <div class="m-app">
    <RouterView v-slot="{ Component }">
      <component :is="Component" />
    </RouterView>

    <nav v-if="!full" class="m-tabs" aria-label="主导航">
      <button
        v-for="item in TABS"
        :key="item.key"
        type="button"
        class="m-tab"
        :class="{ on: tab === item.key }"
        :aria-current="tab === item.key ? 'page' : undefined"
        @click="go(item.to)"
      >
        <svg v-if="item.key === 'notes'" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M6 3.8h8.6L18.4 7.6v12.6H6z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" />
          <path d="M9.2 11h6.2M9.2 14.8h6.2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
        </svg>
        <svg v-else-if="item.key === 'folders'" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M3.5 7.4c0-1 .8-1.8 1.8-1.8h3.3l1.8 2.1h8.3c1 0 1.8.8 1.8 1.8v8.7c0 1-.8 1.8-1.8 1.8H5.3c-1 0-1.8-.8-1.8-1.8z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" />
        </svg>
        <svg v-else-if="item.key === 'search'" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="11" cy="11" r="6.6" stroke="currentColor" stroke-width="1.7" />
          <path d="m16 16 4 4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
        </svg>
        <svg v-else viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="8.4" r="3.6" stroke="currentColor" stroke-width="1.7" />
          <path d="M5 20c.9-3.4 3.6-5.2 7-5.2s6.1 1.8 7 5.2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
        </svg>
        <span>{{ item.label }}</span>
      </button>
    </nav>
  </div>
</template>
