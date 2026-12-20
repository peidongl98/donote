<script setup lang="ts">
/**
 * 我的（移动端设置页）。
 *
 * 桌面「设置」里能在手机上落地的项都收在这里：主题（跟随系统 / 浅色 / 深色）、
 * 正文字号、惯用手（鸿蒙自动识别 + 手动固定）、触感反馈、回收站自动清理、
 * 同步状态 / 请求额度 / 断开连接。手机上够不到的东西（缓存目录、打开配置说明、
 * 应用内更新、侧栏宽度）不硬搬。
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useThemeStore } from '@/stores/theme';
import { useWebdavStore } from '@/stores/webdav';
import { useSyncStore } from '@/stores/sync';
import { useUiStore } from '@/stores/ui';
import { useMobilePrefsStore, type HandPref } from '@/stores/mobile-prefs';
import { isHarmonyRuntime } from '@/storage/harmony';
import { requestBudget } from '@/storage/gate';
import { TRASH_DAYS_MAX, TRASH_DAYS_MIN, readTrashAuto, writeTrashAuto } from '@/services/trash-auto';
import {
  canGrowFont,
  canShrinkFont,
  docFontSize,
  growDocFont,
  shrinkDocFont,
} from '@/components/editor/doc-font';
import { clearBackHandler, setBackHandler } from './back';
import { haptic } from './haptic';
import MSheet, { type SheetItem } from './MSheet.vue';

const router = useRouter();
const theme = useThemeStore();
const webdav = useWebdavStore();
const sync = useSyncStore();
const ui = useUiStore();
const prefs = useMobilePrefsStore();

/** 模板里不能直接引用全局常量，先取到脚本里 */
const version = __APP_VERSION__;

const syncing = ref(false);
const sheet = ref(false);
const logoutItems: SheetItem[] = [{ key: 'logout', label: '确认断开', danger: true }];

/* ------------------------------ 账户与同步 ------------------------------ */

const modeText = computed(() =>
  webdav.mode === 'webdav' ? '坚果云（WebDAV）' : webdav.mode === 'local' ? '本地目录' : '未连接',
);
const account = computed(() => (webdav.mode === 'webdav' ? webdav.account || '已连接' : ''));

/**
 * 请求预算：最近 30 分钟发出去了多少次同步请求（与桌面设置页同一口径）。
 * 坚果云免费版 600 次 / 30 分钟，超了 503；计数在内存里，每 5 秒刷新即可。
 */
const budget = ref(requestBudget());
let budgetTimer: ReturnType<typeof setInterval> | null = null;

async function syncNow(): Promise<void> {
  if (syncing.value) return;
  syncing.value = true;
  try {
    await sync.syncNow();
    ui.toast('同步完成');
  } catch (err) {
    ui.toast(err instanceof Error ? err.message : '同步失败');
  } finally {
    syncing.value = false;
  }
}

async function onDisconnect(): Promise<void> {
  sheet.value = false;
  const wasLocal = webdav.isLocal;
  try {
    await webdav.disconnect();
    ui.toast(wasLocal ? '已退出本地模式' : '已断开连接');
    await router.replace({ name: 'login' });
  } catch (err) {
    ui.toast(err instanceof Error ? err.message : '断开失败');
  }
}

/* ------------------------------ 外观 ------------------------------ */

type ThemeChoice = 'auto' | 'light' | 'dark';
const themeOptions: { key: ThemeChoice; label: string }[] = [
  { key: 'auto', label: '自动' },
  { key: 'light', label: '浅色' },
  { key: 'dark', label: '深色' },
];
const themeChoice = computed<ThemeChoice>(() => (theme.follow ? 'auto' : theme.theme));

function pickTheme(next: ThemeChoice): void {
  if (next === 'auto') theme.setFollow(true);
  else theme.set(next);
}

/* ------------------------------ 阅读与写作 ------------------------------ */

// docFontSize / 步进函数直接来自编辑器共用的字号偏好，移动端阅读页与编辑页读取同一个值

/* ------------------------------ 手势与反馈 ------------------------------ */

const harmony = isHarmonyRuntime();
/** 鸿蒙才有系统级左右手识别；其它端不展示「自动」，避免选了个永远不生效的档 */
const handOptions = computed<{ key: HandPref; label: string }[]>(() => {
  const list: { key: HandPref; label: string }[] = [];
  if (harmony) list.push({ key: 'auto', label: '自动' });
  list.push({ key: 'right', label: '右手' });
  list.push({ key: 'left', label: '左手' });
  return list;
});

/** 非鸿蒙端如果历史存过「自动」，界面按实际生效的右手展示 */
const handDisplay = computed<HandPref>(() =>
  !harmony && prefs.handedness === 'auto' ? 'right' : prefs.handedness,
);

const handState = computed(() => {
  if (harmony && prefs.handedness === 'auto') {
    if (prefs.detected === 'left') return '自动 · 左手';
    if (prefs.detected === 'right') return '自动 · 右手';
    return '自动 · 待识别';
  }
  return prefs.lefty ? '左手' : '右手';
});

const handHint = computed(() => {
  if (!harmony) {
    return '这台设备没有系统级左右手识别，按这里的选择固定。左手模式下新建按钮移到左下角，列表行改为向右滑动、从左侧露出操作。';
  }
  if (prefs.handedness === 'auto') {
    return prefs.detected === 'unknown'
      ? '等待鸿蒙系统识别握持手与操作手：连续操作一会儿后生效，识别出来前按右手处理。'
      : '已由系统识别，左手时新建按钮移到左下角，列表行改为向右滑动、从左侧露出操作；也可以手动固定。';
  }
  return '已手动固定，不跟随系统识别。左手模式下新建按钮移到左下角，列表行改为向右滑动、从左侧露出操作。';
});

function pickHand(next: HandPref): void {
  prefs.setHandedness(next);
  haptic(6);
}

function toggleHaptic(): void {
  const next = !prefs.haptic;
  prefs.setHaptic(next);
  if (next) haptic(8);
}

/* ------------------------------ 回收站 ------------------------------ */

const trashAuto = ref(readTrashAuto());

function toggleTrashAuto(): void {
  trashAuto.value = writeTrashAuto({ enabled: !trashAuto.value.enabled });
}

function bumpDays(delta: number): void {
  const days = trashAuto.value.days + delta;
  if (days < TRASH_DAYS_MIN || days > TRASH_DAYS_MAX) return;
  trashAuto.value = writeTrashAuto({ days });
}

/** 系统返回先关断开确认抽屉，不直接退出应用 */
function onSystemBack(): void {
  sheet.value = false;
}

watch(sheet, (open) => {
  setBackHandler(open ? onSystemBack : null);
});

onMounted(() => {
  budgetTimer = setInterval(() => (budget.value = requestBudget()), 5000);
});

onUnmounted(() => {
  if (budgetTimer) clearInterval(budgetTimer);
  budgetTimer = null;
  clearBackHandler(onSystemBack);
});
</script>

<template>
  <div class="m-me">
    <header class="m-bar">
      <h1>我的</h1>
    </header>

    <div class="m-body">
      <p class="sec">账户与同步</p>
      <section class="card">
        <div class="row">
          <span class="k">存储</span>
          <span class="v">{{ modeText }}</span>
        </div>
        <div v-if="account" class="row">
          <span class="k">账号</span>
          <span class="v">{{ account }}</span>
        </div>
        <div v-if="webdav.mode === 'webdav'" class="row">
          <span class="k">同步目录</span>
          <span class="v mono" :title="webdav.root">{{ webdav.root || '—' }}</span>
        </div>
        <div v-if="webdav.isLocal && webdav.localInfo?.dir" class="row">
          <span class="k">本地位置</span>
          <span class="v mono" :title="webdav.localInfo.dir">{{ webdav.localInfo.dir }}</span>
        </div>
        <div class="row">
          <span class="k">同步</span>
          <span class="v">{{ sync.label }}</span>
        </div>
        <div v-if="sync.usable" class="row">
          <span class="k">最近 30 分钟请求</span>
          <span class="v mono">{{ budget.used }} / {{ budget.limit }}</span>
        </div>
        <p v-if="sync.forked.length" class="fork">
          {{ sync.forked.length }} 篇在别处也被改过，本地这一版已另存为冲突副本：{{
            sync.forked.join('、')
          }}。两篇打开对比，合并后删掉副本即可。
        </p>
        <button v-if="sync.usable" type="button" class="wide" :disabled="syncing" @click="syncNow">
          {{ syncing ? '同步中…' : '立即同步' }}
        </button>
        <p v-if="sync.usable" class="hint">
          请求数是最近 30 分钟发出的同步请求。坚果云免费版每 30 分钟 600 次，超了会被临时限流。
        </p>
      </section>

      <p class="sec">外观</p>
      <section class="card">
        <div class="row">
          <span class="k">主题</span>
          <span class="v">{{ themeChoice === 'auto' ? '跟随系统' : theme.theme === 'dark' ? '深色' : '浅色' }}</span>
        </div>
        <div class="seg" role="radiogroup" aria-label="主题">
          <button
            v-for="opt in themeOptions"
            :key="opt.key"
            type="button"
            role="radio"
            :aria-checked="themeChoice === opt.key"
            :class="{ on: themeChoice === opt.key }"
            @click="pickTheme(opt.key)"
          >
            {{ opt.label }}
          </button>
        </div>
        <p class="hint">自动：跟随系统的深色 / 浅色设置，系统切换时立即跟着变；选浅色或深色后不再跟随。</p>
      </section>

      <p class="sec">阅读与写作</p>
      <section class="card">
        <div class="row">
          <span class="k">正文字号</span>
          <span class="stepper">
            <button type="button" aria-label="减小字号" :disabled="!canShrinkFont" @click="shrinkDocFont">−</button>
            <span class="num mono">{{ docFontSize }} px</span>
            <button type="button" aria-label="增大字号" :disabled="!canGrowFont" @click="growDocFont">+</button>
          </span>
        </div>
        <p class="preview" :style="{ fontSize: `${docFontSize}px` }">
          正文示例：季风与地形雨的形成，是这一节的重点。
        </p>
        <p class="hint">同时作用于阅读页与编辑页正文，不影响列表和按钮字号。</p>
      </section>

      <p class="sec">手势与反馈</p>
      <section class="card">
        <div class="row">
          <span class="k">惯用手</span>
          <span class="v">{{ handState }}</span>
        </div>
        <div class="seg" role="radiogroup" aria-label="惯用手">
          <button
            v-for="opt in handOptions"
            :key="opt.key"
            type="button"
            role="radio"
            :aria-checked="handDisplay === opt.key"
            :class="{ on: handDisplay === opt.key }"
            @click="pickHand(opt.key)"
          >
            {{ opt.label }}
          </button>
        </div>
        <p class="hint">{{ handHint }}</p>
        <div class="row split">
          <span class="k">触感反馈</span>
          <button
            type="button"
            class="switch"
            role="switch"
            :aria-checked="prefs.haptic"
            aria-label="触感反馈"
            @click="toggleHaptic"
          >
            <span class="knob" />
          </button>
        </div>
        <p class="hint">长按、进入选择、删除时轻震一下；关掉后所有轻震都不触发。</p>
      </section>

      <p class="sec">回收站</p>
      <section class="card">
        <button type="button" class="row tap" @click="router.push('/m/trash')">
          <span class="k">打开回收站</span>
          <span class="v">›</span>
        </button>
        <div class="row split">
          <span class="k">自动清理</span>
          <button
            type="button"
            class="switch"
            role="switch"
            :aria-checked="trashAuto.enabled"
            aria-label="回收站自动清理"
            @click="toggleTrashAuto"
          >
            <span class="knob" />
          </button>
        </div>
        <div class="row">
          <span class="k">保留天数</span>
          <span class="stepper">
            <button
              type="button"
              aria-label="减少一天"
              :disabled="!trashAuto.enabled || trashAuto.days <= TRASH_DAYS_MIN"
              @click="bumpDays(-1)"
            >
              −
            </button>
            <span class="num mono">{{ trashAuto.enabled ? trashAuto.days : '—' }}</span>
            <button
              type="button"
              aria-label="增加一天"
              :disabled="!trashAuto.enabled || trashAuto.days >= TRASH_DAYS_MAX"
              @click="bumpDays(1)"
            >
              +
            </button>
          </span>
        </div>
        <p class="hint">
          到期按整条删除（删文件夹时整棵子树算一条），不会留下半截；网盘被限流时这次跳过，下次触发接着清。
        </p>
      </section>

      <div class="foot">
        <button type="button" class="secondary" @click="sheet = true">
          {{ webdav.isLocal ? '退出本地模式' : '断开连接' }}
        </button>
      </div>
      <p class="ver">DoNote {{ version }} · 移动版</p>
    </div>

    <MSheet
      :open="sheet"
      :title="webdav.isLocal ? '退出本地模式？' : '断开当前连接？'"
      :items="logoutItems"
      @pick="onDisconnect"
      @close="sheet = false"
    />
  </div>
</template>

<style scoped>
.m-me {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.sec {
  margin: 18px var(--m-pad) 8px;
  font-size: var(--m-fs-meta);
  font-weight: 600;
  color: var(--text-2);
}

.sec:first-child {
  margin-top: 14px;
}

.card {
  margin: 0 var(--m-pad);
  padding: 2px 14px 12px;
  border-radius: var(--m-radius);
  background: var(--surface);
  border: 1px solid color-mix(in srgb, var(--surface-border) 60%, transparent);
}

.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  min-height: 50px;
  font-size: 16px;
}

/* 相邻行之间画分隔线：行后面接说明文字 / 分段控件时不留线 */
.row + .row {
  border-top: 1px solid color-mix(in srgb, var(--surface-border) 40%, transparent);
}

.row.tap:active {
  opacity: 0.72;
}

.k {
  flex: none;
  color: var(--text-2);
}

.v {
  min-width: 0;
  max-width: 66%;
  text-align: right;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mono {
  font-variant-numeric: tabular-nums;
  font-family: var(--font-mono);
  font-size: 13px;
}

.seg {
  display: flex;
  gap: 4px;
  padding: 4px;
  margin: 8px 0 4px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--surface-2, var(--surface)) 88%, transparent);
}

.seg button {
  flex: 1 1 0;
  min-height: 38px;
  border-radius: 9px;
  font-size: 15px;
  font-weight: 600;
  color: var(--text-2);
  transition:
    background-color 140ms ease,
    color 140ms ease,
    transform 120ms ease;
}

.seg button:active {
  transform: scale(0.97);
}

.seg button.on {
  color: var(--accent);
  background: var(--surface);
  box-shadow: 0 1px 3px rgb(0 0 0 / 10%);
}

.hint {
  margin: 8px 0 0;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--text-2);
}

.preview {
  margin: 10px 0 0;
  padding: 10px 12px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--surface-2, var(--surface)) 70%, transparent);
  line-height: 1.6;
  color: var(--text);
  transition: font-size 140ms ease;
}

.fork {
  margin: 10px 0 0;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--accent-soft);
  font-size: 13px;
  line-height: 1.55;
  color: var(--text-2);
}

.wide {
  width: 100%;
  height: 46px;
  margin: 12px 0 0;
  border-radius: 12px;
  font-size: 16px;
  font-weight: 600;
  color: var(--on-accent, #fff);
  background: var(--accent);
}

.wide:disabled {
  opacity: 0.55;
}

.stepper {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.stepper button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 40px;
  border-radius: 10px;
  font-size: 18px;
  line-height: 1;
  color: var(--accent);
  background: var(--accent-soft);
}

.stepper button:disabled {
  opacity: 0.35;
}

.num {
  min-width: 48px;
  text-align: center;
  font-size: 14px;
}

.switch {
  position: relative;
  width: 46px;
  height: 28px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--text-2) 40%, transparent);
  flex: none;
  transition: background-color 160ms ease;
}

.switch[aria-checked='true'] {
  background: var(--accent);
}

.knob {
  position: absolute;
  top: 3px;
  left: 3px;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 2px rgb(0 0 0 / 24%);
  transition: transform 200ms cubic-bezier(0.34, 1.32, 0.64, 1);
}

.switch[aria-checked='true'] .knob {
  transform: translateX(18px);
}

.foot {
  margin: 20px var(--m-pad) 0;
}

.secondary {
  width: 100%;
  height: 48px;
  border-radius: 14px;
  font-size: 16px;
  font-weight: 600;
  color: var(--danger, #c0392b);
  background: var(--danger-soft, color-mix(in srgb, var(--danger, #c0392b) 12%, transparent));
}

.ver {
  margin: 18px 0 8px;
  text-align: center;
  font-size: 12.5px;
  color: var(--text-2);
  opacity: 0.8;
}

@media (prefers-reduced-motion: reduce) {
  .seg button,
  .preview,
  .switch,
  .knob {
    transition: none;
  }
}
</style>
