<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, watch } from 'vue';
import { RouterView, useRoute, useRouter } from 'vue-router';
import DropOverlay from '@/components/DropOverlay.vue';
import UpdatePrompt from '@/components/UpdatePrompt.vue';
import CommandPalette from '@/components/CommandPalette.vue';
import { paletteState } from '@/utils/overlay-state';
import { notesApi } from '@/storage/notes';
import { runTrashAutoClean } from '@/services/trash-auto';
import { pasteNotesToFolder, pasteSummary, readNotesClipboard } from '@/services/note-clipboard';
import { installAutoHideBars, resetBars } from '@/utils/auto-hide-bars';
import { useSelectionStore } from '@/stores/selection';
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
const router = useRouter();
const ui = useUiStore();
const sel = useSelectionStore();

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

/* ------------------------------ 桌面端全局快捷键 ------------------------------ */

function isTypingTarget(event: KeyboardEvent): boolean {
  const active = event.target instanceof HTMLElement ? event.target : (document.activeElement as HTMLElement | null);
  if (!active) return false;
  return Boolean(active.closest('input, textarea, select, [contenteditable="true"], .ProseMirror'));
}

function modalOpen(): boolean {
  return Boolean(document.querySelector('.mask, .sheet-mask, [role="dialog"]'));
}

/** Ctrl/⌘+F：列表页聚焦页内搜索；其它页面退回侧栏搜索。找不到输入框就不拦（交回浏览器查找） */
function focusSearchInput(): boolean {
  const main =
    route.name === 'home'
      ? document.querySelector<HTMLInputElement>('input[aria-label="搜索笔记"]')
      : null;
  const sidebar = Array.from(
    document.querySelectorAll<HTMLInputElement>('input[aria-label="在侧边栏搜索笔记"]'),
  ).find((input) => input.offsetParent !== null);
  const input = main ?? sidebar ?? null;
  if (!input) return false;
  input.focus();
  input.select();
  return true;
}

let quickCreating = false;
async function createNoteByShortcut(): Promise<void> {
  if (quickCreating) return;
  quickCreating = true;
  try {
    const res = await notesApi.create({ title: '', content: '' });
    await router.push(`/notes/${res.note.id}?new=1`);
  } catch {
    ui.toast('新建失败，请稍后重试');
  } finally {
    quickCreating = false;
  }
}

async function pasteClipboardToCurrentFolder(): Promise<void> {
  const payload = readNotesClipboard();
  if (!payload) return;
  const folderId = route.name === 'folder' ? String(route.params.id ?? '') : null;
  const result = await pasteNotesToFolder(folderId || null);
  const message = pasteSummary(result);
  if (message) ui.toast(message, 2600);
  else if (result.mode) ui.toast(result.mode === 'cut' ? '移动失败' : '粘贴失败', 2600);
  if (result.mode === 'cut' && result.ok > 0 && sel.selecting) sel.exitSelecting();
}

function onGlobalKey(event: KeyboardEvent): void {
  if (mobile || event.defaultPrevented || event.isComposing) return;
  const mod = event.ctrlKey || event.metaKey;
  // Alt+←/→：应用内后退 / 前进（输入框与编辑器里让给原生按词移动）
  if (event.altKey && !mod && !event.shiftKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    if (isTypingTarget(event) || modalOpen()) return;
    event.preventDefault();
    if (event.key === 'ArrowLeft') router.back();
    else router.forward();
    return;
  }
  if (!mod || event.altKey) return;
  const key = event.key.toLowerCase();
  if (key === 'f') {
    if (event.shiftKey) return;
    if (focusSearchInput()) event.preventDefault();
    return;
  }
  // Ctrl+K / Ctrl+P：命令面板（输入框 / 编辑器内不抢；面板开着时可再按一次关闭）
  if (key === 'k' || key === 'p') {
    if (event.shiftKey) return;
    if (isTypingTarget(event) && !paletteState.open) return;
    if (!paletteState.open && modalOpen()) return;
    event.preventDefault();
    paletteState.open = !paletteState.open;
    return;
  }
  if (paletteState.open) return;
  // 输入框 / 编辑器聚焦时其余全局键一律不抢（复制粘贴撤销都归文本控件自己）
  if (isTypingTarget(event) || modalOpen()) return;
  if (key === 'n' && !event.shiftKey) {
    event.preventDefault();
    void createNoteByShortcut();
    return;
  }
  if (key === 'v' && !event.shiftKey && ['home', 'folder', 'folders'].includes(String(route.name))) {
    if (!readNotesClipboard()) return;
    event.preventDefault();
    void pasteClipboardToCurrentFolder();
  }
}

/** 鼠标侧键（button 3=后退，4=前进）走应用内历史；不影响编辑器撤销重做 */
function onMouseNav(event: MouseEvent): void {
  if (mobile || (event.button !== 3 && event.button !== 4)) return;
  event.preventDefault();
  event.stopPropagation();
  if (paletteState.open) return;
  if (event.button === 3) router.back();
  else router.forward();
}

onMounted(() => {
  if (!mobile) {
    window.addEventListener('keydown', onGlobalKey);
    window.addEventListener('mouseup', onMouseNav, true);
    window.addEventListener('auxclick', onMouseNav, true);
  }
});

onBeforeUnmount(() => {
  if (!mobile) {
    window.removeEventListener('keydown', onGlobalKey);
    window.removeEventListener('mouseup', onMouseNav, true);
    window.removeEventListener('auxclick', onMouseNav, true);
  }
});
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
    <CommandPalette :open="paletteState.open" @close="paletteState.open = false" />
  </template>

  <!-- 启动自检：发现新版本就弹一句（连不连服务器都要提，更新的是应用本体） -->
  <UpdatePrompt />

  <Transition name="toast">
    <div v-if="ui.message" class="toast glass" role="status" aria-live="polite">
      <span class="toast-msg">{{ ui.message }}</span>
      <button v-if="ui.actionLabel" type="button" class="toast-act" @click="ui.runToastAction()">
        {{ ui.actionLabel }}
      </button>
    </div>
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
