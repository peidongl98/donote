<script setup lang="ts">
import { computed, defineAsyncComponent, watch } from 'vue';
import { RouterView, useRoute } from 'vue-router';
import DropOverlay from '@/components/DropOverlay.vue';
import UpdatePrompt from '@/components/UpdatePrompt.vue';
import { runTrashAutoClean } from '@/services/trash-auto';
import { installAutoHideBars, resetBars } from '@/utils/auto-hide-bars';
import { useUiStore } from '@/stores/ui';
import { useMobileUi } from '@/router';
import MobileShell from '@/mobile/MobileShell.vue';
import '@/mobile/mobile.css';

/*
 * 桌面侧栏只在桌面端注册。
 * __MOBILE__ 是编译期常量 → 移动端构建里这个 import 整段被删掉，
 * 侧栏 1413 行不会进手机包。
 */
const AppSidebar = __MOBILE__ ? null : defineAsyncComponent(() => import('@/components/AppSidebar.vue'));

const route = useRoute();
const ui = useUiStore();

/** 这台设备走哪套壳：手机（鸿蒙/安卓）用 MobileShell，桌面用侧栏 + 内容列 */
const mobile = useMobileUi();

// 移动端阅读态的顶栏收放（桌面端是空操作，见 utils/auto-hide-bars）
if (!mobile) installAutoHideBars();

/** 换页时把顶栏放回来：新页面第一眼要看得见「这是哪儿」和抽屉按钮 */
watch(() => route.fullPath, () => {
  if (!mobile) resetBars();
});

/** 登录页没有导航；其余已连接页面都挂侧边栏 */
const showShell = computed(() => route.meta.requiresAuth === true && !mobile);

/**
 * 回收站自动清理的**启动检查**：连上并进入主界面时跑一次。
 * 用 watch 而不是 onMounted：启动瞬间还没连上，条件是false；
 * 连上之后才翻成 true，那一刻才是真正的「应用启动」。
 * 桌面看侧栏是否出现；移动端没有侧栏，看当前路由是不是需要登录的页面。
 * 另一个触发点在回收站页（打开回收站时），两边共用一个 60 秒节流。
 */
const shellReady = computed(() => (mobile ? route.meta.requiresAuth === true : showShell.value));
watch(
  shellReady,
  (on) => {
    if (on) void runTrashAutoClean();
  },
  { immediate: true },
);
</script>

<template>
  <!-- 手机：Tab + 全屏详情，自成一个导航体系 -->
  <MobileShell v-if="mobile" />

  <template v-else>
    <component :is="AppSidebar" v-if="showShell && AppSidebar" />

    <RouterView v-slot="{ Component }">
      <Transition name="page" mode="out-in">
        <component :is="Component" />
      </Transition>
    </RouterView>

    <!-- 拖放导入：连上以后整窗都是投放区 -->
    <DropOverlay v-if="showShell" />
  </template>

  <!-- 启动自检：发现新版本就弹一句（连不连服务器都要提，更新的是应用本体） -->
  <UpdatePrompt />

  <Transition name="toast">
    <div v-if="ui.message" class="toast glass">{{ ui.message }}</div>
  </Transition>
</template>

<style>
/* 页面转场：淡入 + 轻微上浮 */
.page-enter-active,
.page-leave-active {
  transition:
    opacity var(--dur) var(--ease-smooth),
    transform var(--dur) var(--ease-smooth);
}

.page-enter-from {
  opacity: 0;
  transform: translateY(8px);
}

.page-leave-to {
  opacity: 0;
  transform: translateY(-6px);
}
</style>
