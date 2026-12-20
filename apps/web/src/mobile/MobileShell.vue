<script setup lang="ts">
/**
 * 移动端外壳：底部四个 Tab + 一层层推进的全屏页面。
 *
 * 与桌面端的根本区别不是「窄一点」，而是导航模型：
 * 桌面是「侧栏常驻 + 内容列」，手机是「Tab 之间平行切换、详情/编辑从右侧压进来」。
 * 所以这里没有侧栏、没有顶栏折叠，Tab 栏在详情页整条消失，把整块屏幕让给内容。
 *
 * 边缘侧滑返回也挂在这一层：Page 区域（.m-swipe-stage）跟着手指平移，Tab 栏留在 stage
 * 外面不动；手势松手后统一走 back.ts 的 runBack，与系统返回键 / 顶栏返回箭头同一条路。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { RouterView, useRoute, useRouter } from 'vue-router';
import { useUiStore } from '@/stores/ui';
import { useMobilePrefsStore } from '@/stores/mobile-prefs';
import { hasBackHandler, runBack, swipeBackArmed } from './back';
import { requestTabReselect } from './tab-reselect';
import { haptic } from './haptic';

const route = useRoute();
const router = useRouter();
const ui = useUiStore();
const prefs = useMobilePrefsStore();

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
  if (route.path === to) {
    // 再点当前 Tab：不回路由，通知页面回到顶部并刷新（列表 / 文件夹 / 搜索 / 我的各自处理）
    haptic(4);
    requestTabReselect();
    return;
  }
  void router.replace(to);
}

/* ------------------------------ 边缘侧滑返回 ------------------------------ */

/** 起手区宽度：屏幕左右边缘这么多像素内按下才算（比系统手势区略宽，系统区外也跟手） */
const EDGE = 40;
/** 水平位移超过这个值、且比竖向更明显，才算开始侧滑 */
const SLOP = 8;
/** 松手判定：露出超过屏宽 30%，或露出超过 48px 且速度够快 */
const TRIGGER_RATIO = 0.3;
const TRIGGER_MIN = 48;
const TRIGGER_VELOCITY = 0.45; // px/ms
/** 滑出 / 弹回时长 */
const OUT_MS = 170;
const SNAP_MS = 180;
/** 触发后等路由变化的兜底：页面不能一直停在屏幕外 */
const ROUTE_WAIT_MS = 500;
/** 手势结束后吞掉误触 click 的窗口 */
const SWALLOW_CLICK_MS = 350;

/** 惯用手：右手从左缘往右滑；左手镜像（右缘往左滑） */
const lefty = computed(() => prefs.lefty);
/** 露出方向：内容位移的符号（右手为 +，左手为 -） */
const dir = computed(() => (lefty.value ? -1 : 1));

type Phase = 'idle' | 'drag' | 'settle' | 'out';
const phase = ref<Phase>('idle');
/** 内容当前的带符号位移（px） */
const offset = ref(0);
/** 0 表示不做过渡（跟手 / 瞬时归位） */
const transitionMs = ref(0);
const stageWidth = ref(typeof window === 'undefined' ? 390 : window.innerWidth);

const stageStyle = computed<Record<string, string>>(() => {
  const style: Record<string, string> = {
    transform: `translate3d(${offset.value}px, 0, 0)`,
    transition:
      transitionMs.value > 0
        ? `transform ${transitionMs.value}ms cubic-bezier(0.22, 1, 0.36, 1)`
        : 'none',
  };
  if (phase.value !== 'idle') {
    // 露出侧投一点阴影，让「下面还有一页」的层次成立（颜色取主题文字色，深浅色都成立）
    style.boxShadow = lefty.value
      ? '14px 0 32px -10px color-mix(in srgb, var(--text) 26%, transparent)'
      : '-14px 0 32px -10px color-mix(in srgb, var(--text) 26%, transparent)';
  }
  return style;
});

const hintStyle = computed<Record<string, string>>(() => {
  const revealed = Math.max(0, offset.value * dir.value);
  const opacity =
    phase.value === 'idle' ? 0 : Math.min(1, revealed / Math.max(36, stageWidth.value * 0.18));
  return {
    opacity: String(opacity),
    transform: `translate3d(0, -50%, 0) scale(${(0.86 + opacity * 0.14).toFixed(3)})`,
    transition:
      phase.value === 'drag' || phase.value === 'idle'
        ? 'none'
        : 'opacity 150ms ease, transform 150ms ease',
  };
});

let pointerId: number | null = null;
let tracking = false;
let dragging = false;
let startX = 0;
let startY = 0;
/** 这次起手时页面不可返回（根 Tab 等）：只跟踪横向拖动、用来吞掉松手后的误触 click，不驱动位移 */
let suppressOnly = false;
let suppressClickPending = false;
/** 最近一段时间的移动采样，松手时用来估算速度 */
let samples: Array<{ t: number; x: number }> = [];

let outTimer: number | null = null;
let settleTimer: number | null = null;
let fallbackTimer: number | null = null;
let swallowClickUntil = 0;

function reducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function clearTimer(id: number | null): null {
  if (id !== null) window.clearTimeout(id);
  return null;
}

function stopTimers(): void {
  outTimer = clearTimer(outTimer);
  settleTimer = clearTimer(settleTimer);
  fallbackTimer = clearTimer(fallbackTimer);
}

/** 瞬时归位：新路由到了或超时兜底，不播放回弹动画 */
function resetInstant(): void {
  stopTimers();
  pointerId = null;
  tracking = false;
  dragging = false;
  suppressOnly = false;
  suppressClickPending = false;
  samples = [];
  transitionMs.value = 0;
  offset.value = 0;
  phase.value = 'idle';
}

function isIgnoredTarget(target: EventTarget | null): boolean {
  // 抽屉面板本体自己处理手势；抽屉外层遮罩不拦 —— 弹层开着时从边缘侧滑先关弹层。
  // 列表行（.m-swipe）也不拦：屏幕最外一圈起手交给边缘侧滑（MSwipeRow 在圈内起手时不接管），
  // 从行中部起手仍是行本身的左滑操作。
  return target instanceof Element && target.closest('.m-sheet, .m-share-sheet') !== null;
}

/**
 * 安卓壳注入的 JS 桥（见 MainActivity.kt）。
 *
 * 安卓上系统返回键与系统边缘返回手势都走 OnBackPressedCallback → __donoteCanBack / __donoteBack，
 * 与网页手势是两条并行的返回入口：起点落在系统手势区（约 20–24dp）时，一次滑动会被系统返回
 * 和网页侧滑各退一次（多退一层甚至退出应用）。所以检测到安卓壳时网页层边缘侧滑让位，
 * 只保留系统返回这一条路（鸿蒙 / 浏览器 / 其它壳照旧）。
 */
function hasAndroidShell(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean((window as unknown as { DoNoteAndroid?: unknown }).DoNoteAndroid);
}

function onPointerDown(e: PointerEvent): void {
  if (phase.value !== 'idle') return;
  if (hasAndroidShell()) return;
  if (pointerId !== null) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  if (e.isPrimary === false) return;
  if (isIgnoredTarget(e.target)) return;

  const w = window.innerWidth;
  const inZone = lefty.value ? e.clientX >= w - EDGE : e.clientX <= EDGE;
  if (!inZone) return;

  pointerId = e.pointerId;
  tracking = true;
  dragging = false;
  suppressOnly = !swipeBackArmed.value;
  suppressClickPending = false;
  startX = e.clientX;
  startY = e.clientY;
  stageWidth.value = w;
  samples = [{ t: performance.now(), x: e.clientX }];
}

function onPointerMove(e: PointerEvent): void {
  if (pointerId === null || e.pointerId !== pointerId) return;
  const dx = e.clientX - startX;
  const dy = e.clientY - startY;

  if (!dragging) {
    if (!tracking) return;
    if (Math.abs(dx) < SLOP && Math.abs(dy) < SLOP) return;
    // 竖向为主、或往屏幕里推（不是从边缘往外滑）→ 放弃，交还给滚动 / 行左滑
    if (Math.abs(dx) <= SLOP || Math.abs(dx) <= Math.abs(dy) || dx * dir.value <= 0) {
      pointerId = null;
      tracking = false;
      suppressOnly = false;
      suppressClickPending = false;
      samples = [];
      return;
    }
    if (suppressOnly) {
      // 页面现在不可返回：不跟手、不滑出；只记下这次横向拖动，松手时吞掉误触 click
      suppressClickPending = true;
      tracking = false;
      samples = [];
      return;
    }
    dragging = true;
    tracking = false;
    phase.value = 'drag';
    transitionMs.value = 0;
    stageWidth.value = window.innerWidth || stageWidth.value;
  }

  const pull = Math.max(0, Math.min(dx * dir.value, stageWidth.value));
  offset.value = dir.value * pull;

  const now = performance.now();
  samples.push({ t: now, x: e.clientX });
  while (samples.length > 2 && now - samples[0].t > 140) samples.shift();
}

function releaseVelocity(clientX: number, now: number): number {
  if (!samples.length) return 0;
  let ref = samples[samples.length - 1];
  for (const s of samples) {
    if (now - s.t <= 110) {
      ref = s;
      break;
    }
  }
  const dt = now - ref.t;
  if (dt <= 0) return 0;
  return ((clientX - ref.x) * dir.value) / dt;
}

function finishGesture(swallowClick: boolean): void {
  pointerId = null;
  tracking = false;
  dragging = false;
  suppressOnly = false;
  suppressClickPending = false;
  // 只有真正横向拖过的才算手势、才吞掉紧随其后的 click；
  // 边缘起手区内的普通点按（没进入拖动）必须照常触发按钮 / 返回箭头。
  if (swallowClick) swallowClickUntil = performance.now() + SWALLOW_CLICK_MS;
}

function snapBack(): void {
  const ms = reducedMotion() ? 0 : SNAP_MS;
  transitionMs.value = ms;
  offset.value = 0;
  if (ms === 0) {
    phase.value = 'idle';
    transitionMs.value = 0;
    return;
  }
  phase.value = 'settle';
  settleTimer = clearTimer(settleTimer);
  settleTimer = window.setTimeout(() => {
    settleTimer = null;
    if (phase.value === 'settle') {
      phase.value = 'idle';
      transitionMs.value = 0;
    }
  }, ms + 40);
}

function triggerBack(): void {
  const ms = reducedMotion() ? 0 : OUT_MS;
  const width = window.innerWidth || stageWidth.value || 390;
  stageWidth.value = width;
  phase.value = 'out';
  transitionMs.value = ms;
  offset.value = dir.value * width;

  const go = (): void => {
    outTimer = null;
    // 处理器是同步改内部状态的（嵌套文件夹回上一级 / 关抽屉）：马上归位，
    // 不让页面在屏幕外多停一截；编辑页这类异步落盘后走路由变化的，由 watch 归位，
    // 兜底定时器只负责「路由没变 / 返回失败」时把页面拉回来。
    const handled = hasBackHandler();
    runBack(router);
    fallbackTimer = window.setTimeout(
      () => {
        fallbackTimer = null;
        if (phase.value === 'out') resetInstant();
      },
      handled ? 110 : Math.max(0, ROUTE_WAIT_MS - ms),
    );
  };

  // 先滑出屏幕再真的返回，避免旧页停在屏幕中间被新页直接顶掉
  if (ms === 0) go();
  else outTimer = window.setTimeout(go, ms);
}

function onPointerUp(e: PointerEvent): void {
  if (pointerId === null || e.pointerId !== pointerId) return;
  const wasDragging = dragging;
  finishGesture(wasDragging || suppressClickPending);
  if (!wasDragging) {
    samples = [];
    return;
  }

  const now = performance.now();
  const revealed = Math.max(0, offset.value * dir.value);
  const width = stageWidth.value || window.innerWidth || 390;
  const velocity = releaseVelocity(e.clientX, now);
  samples = [];

  if (
    revealed > width * TRIGGER_RATIO ||
    (revealed > TRIGGER_MIN && velocity > TRIGGER_VELOCITY)
  ) {
    triggerBack();
  } else {
    snapBack();
  }
}

function onPointerCancel(e: PointerEvent): void {
  if (pointerId === null || e.pointerId !== pointerId) return;
  const wasDragging = dragging;
  finishGesture(wasDragging);
  samples = [];
  if (wasDragging) snapBack();
}

/** 已进入横向滑动后拦下 touchmove，防止页面滚动 / 浏览器手势把手势抢走 */
function onTouchMove(e: TouchEvent): void {
  if (dragging && e.cancelable) e.preventDefault();
}

function onClickCapture(e: MouseEvent): void {
  if (performance.now() < swallowClickUntil) {
    swallowClickUntil = 0;
    e.preventDefault();
    e.stopPropagation();
  }
}

onMounted(() => {
  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('pointermove', onPointerMove, true);
  window.addEventListener('pointerup', onPointerUp, true);
  window.addEventListener('pointercancel', onPointerCancel, true);
  window.addEventListener('touchmove', onTouchMove, { capture: true, passive: false });
  window.addEventListener('click', onClickCapture, true);
});

onBeforeUnmount(() => {
  window.removeEventListener('pointerdown', onPointerDown, true);
  window.removeEventListener('pointermove', onPointerMove, true);
  window.removeEventListener('pointerup', onPointerUp, true);
  window.removeEventListener('pointercancel', onPointerCancel, true);
  window.removeEventListener('touchmove', onTouchMove, true);
  window.removeEventListener('click', onClickCapture, true);
  stopTimers();
  swallowClickUntil = 0;
  pointerId = null;
  tracking = false;
  dragging = false;
  samples = [];
});

// 新路由到达：瞬时复位，不播放回弹动画
watch(
  () => route.fullPath,
  () => resetInstant(),
);
</script>

<template>
  <div class="m-app">
    <div class="m-swipe-stage" :class="{ 'is-dragging': phase === 'drag' }" :style="stageStyle">
      <RouterView v-slot="{ Component }">
        <component :is="Component" />
      </RouterView>
    </div>

    <div class="m-swipe-hint" :class="{ 'is-lefty': lefty }" :style="hintStyle" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none">
        <path
          d="M14.5 5.5 8 12l6.5 6.5"
          stroke="currentColor"
          stroke-width="2.1"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
    </div>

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
        <span class="m-tab-pill" aria-hidden="true" />
        <span class="m-tab-ico" aria-hidden="true">
          <svg v-if="item.key === 'notes'" viewBox="0 0 24 24" fill="none">
            <path d="M6 3.8h8.6L18.4 7.6v12.6H6z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" />
            <path d="M9.2 11h6.2M9.2 14.8h6.2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
          </svg>
          <svg v-else-if="item.key === 'folders'" viewBox="0 0 24 24" fill="none">
            <path d="M3.5 7.4c0-1 .8-1.8 1.8-1.8h3.3l1.8 2.1h8.3c1 0 1.8.8 1.8 1.8v8.7c0 1-.8 1.8-1.8 1.8H5.3c-1 0-1.8-.8-1.8-1.8z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" />
          </svg>
          <svg v-else-if="item.key === 'search'" viewBox="0 0 24 24" fill="none">
            <circle cx="11" cy="11" r="6.6" stroke="currentColor" stroke-width="1.7" />
            <path d="m16 16 4 4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
          </svg>
          <svg v-else viewBox="0 0 24 24" fill="none">
            <circle cx="12" cy="8.4" r="3.6" stroke="currentColor" stroke-width="1.7" />
            <path d="M5 20c.9-3.4 3.6-5.2 7-5.2s6.1 1.8 7 5.2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
          </svg>
        </span>
        <span>{{ item.label }}</span>
      </button>
    </nav>
  </div>
</template>

<style scoped>
.m-swipe-stage {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--bg, var(--surface));
  will-change: transform;
}

.m-swipe-hint {
  position: absolute;
  top: 50%;
  left: 10px;
  z-index: 5;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 52px;
  border-radius: var(--r-md, 16px);
  color: var(--text);
  background: color-mix(in srgb, var(--surface) 82%, transparent);
  border: 1px solid var(--surface-border);
  box-shadow: var(--shadow-2);
  backdrop-filter: blur(10px);
  pointer-events: none;
  opacity: 0;
  will-change: opacity, transform;
}

.m-swipe-hint.is-lefty {
  left: auto;
  right: 10px;
}

.m-swipe-hint svg {
  width: 22px;
  height: 22px;
}

.m-swipe-hint.is-lefty svg {
  transform: scaleX(-1);
}

@media (prefers-reduced-motion: reduce) {
  .m-swipe-hint {
    transition: none !important;
  }
}
</style>
