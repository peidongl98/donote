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
import {
  readSyncStatus,
  retrySyncNow,
  hasSyncStatusApi,
  type SyncStatus,
} from '@/services/sync-status';
import {
  exportVaultBackup,
  restoreVaultBackup,
  hasBackupApi,
  type RestoreMode,
} from '@/services/vault-backup';
import { deliverZip } from '@/services/export-save';
import { clearBackHandler, setBackHandler } from './back';
import { haptic } from './haptic';
import { scrollBodyToTop, useTabReselect } from './tab-reselect';
import {
  READER_FONT_OPTIONS,
  READER_LINE_OPTIONS,
  READER_SIZE_OPTIONS,
  readerPrefs,
  readerVars,
  reloadReaderPrefs,
  resetReaderPrefs,
  setReaderPrefs,
  type ReaderFontFamily,
  type ReaderFontSize,
  type ReaderLineHeight,
} from './reader-prefs';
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

/* ------------------------------ 阅读偏好（字号 / 行距 / 字体） ------------------------------ */

const readerSizeLabel = computed(
  () => READER_SIZE_OPTIONS.find((o) => o.key === readerPrefs.value.fontSize)?.label ?? '标准',
);
const readerLineLabel = computed(
  () => READER_LINE_OPTIONS.find((o) => o.key === readerPrefs.value.lineHeight)?.label ?? '标准',
);
const readerFamilyLabel = computed(
  () => READER_FONT_OPTIONS.find((o) => o.key === readerPrefs.value.fontFamily)?.label ?? '系统',
);

function pickReaderSize(key: ReaderFontSize): void {
  if (readerPrefs.value.fontSize === key) return;
  setReaderPrefs({ fontSize: key });
  haptic(4);
}

function pickReaderLine(key: ReaderLineHeight): void {
  if (readerPrefs.value.lineHeight === key) return;
  setReaderPrefs({ lineHeight: key });
  haptic(4);
}

function pickReaderFont(key: ReaderFontFamily): void {
  if (readerPrefs.value.fontFamily === key) return;
  setReaderPrefs({ fontFamily: key });
  haptic(4);
}

/** 一键恢复默认阅读偏好（标准 / 标准 / 系统），立即生效并持久化 */
function resetReader(): void {
  resetReaderPrefs();
  haptic(4);
  ui.toast('已恢复默认阅读设置', 1800);
}

/* ------------------------------ 同步状态（待补发 / 最近同步 / 手动重试） ------------------------------ */

const syncState = ref<SyncStatus | null>(null);
const retrying = ref(false);
const hasSyncApi = hasSyncStatusApi();

const offline = computed(() => /离线|断网|offline|不可用/i.test(sync.label || ''));

const syncSummary = computed(() => {
  if (offline.value) return '离线';
  const st = syncState.value;
  if (!st) return sync.label || '—';
  if (st.draining) return st.pending > 0 ? `同步中 · 待补发 ${st.pending} 条` : '同步中…';
  if (st.pending > 0) return `待补发 ${st.pending} 条`;
  return '已同步';
});

/** 待补发行：任何模式都显示（本地目录模式为 0 条），draining 时附带状态 */
const syncPendingText = computed(() => {
  const pending = Math.max(0, syncState.value?.pending ?? 0);
  return syncState.value?.draining ? `${pending} 条 · 同步中` : `${pending} 条`;
});

const lastSyncText = computed(() => {
  const at = syncState.value?.lastSyncedAt;
  if (!at) return '尚未同步';
  const d = new Date(at);
  const hm = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  const sameDay = new Date().toDateString() === d.toDateString();
  return sameDay ? `最近同步 ${hm}` : `最近同步 ${d.toLocaleDateString('zh-CN')} ${hm}`;
});

async function refreshSyncState(): Promise<void> {
  syncState.value = await readSyncStatus();
}

async function retryNow(): Promise<void> {
  if (retrying.value) return;
  if (webdav.isLocal) {
    // 本地目录模式不走云端队列：按钮仍可点，给出明确说明而不是假装重试
    await refreshSyncState();
    ui.toast('本地模式：笔记只保存在本机，无需同步重试', 2400);
    return;
  }
  retrying.value = true;
  try {
    const ok = await retrySyncNow();
    if (!ok) {
      ui.toast('当前版本暂不支持手动重试');
      return;
    }
    haptic(6);
    ui.toast('已开始重试同步', 1800);
    await refreshSyncState();
  } finally {
    retrying.value = false;
  }
}

/* ------------------------------ 备份与恢复 ------------------------------ */

type BackupBusy = '' | 'export' | 'restore';
type RestoreStage = '' | 'mode' | 'confirm';

const backupBusy = ref<BackupBusy>('');
const backupStatus = ref('');
const fileInput = ref<HTMLInputElement | null>(null);
const restoreStage = ref<RestoreStage>('');
const restoreMode = ref<RestoreMode>('merge');
const restoreFile = ref<File | null>(null);

const restoreModeItems: SheetItem[] = [
  { key: 'merge', label: '合并恢复', note: '不覆盖' },
  { key: 'overwrite', label: '覆盖恢复', danger: true, note: '同名替换' },
];
const restoreConfirmItems = computed<SheetItem[]>(() => [
  {
    key: 'confirm',
    label: restoreMode.value === 'overwrite' ? '确认覆盖恢复' : '确认合并恢复',
    danger: restoreMode.value === 'overwrite',
  },
]);
const restoreConfirmTitle = computed(() =>
  restoreMode.value === 'overwrite' ? '覆盖恢复：同名笔记用备份替换？' : '合并恢复：补齐备份里的笔记？',
);
const restoreModeNote = computed(() =>
  restoreMode.value === 'overwrite'
    ? '覆盖恢复只把备份里同名的笔记与文件夹替换成备份内容；备份里没有的现有笔记会原样保留，不会被删除。'
    : '合并恢复只补上本机缺少的笔记与文件夹；两边都有的笔记会跳过，不覆盖你现有的内容。',
);

async function onExportBackup(): Promise<void> {
  if (backupBusy.value) return;
  if (!hasBackupApi()) {
    ui.toast('当前版本还没有提供备份能力');
    return;
  }
  backupBusy.value = 'export';
  backupStatus.value = '正在打包整库备份…';
  try {
    const res = await exportVaultBackup();
    backupStatus.value = '正在交给系统保存…';
    const outcome = await deliverZip(res.filename || 'DoNote-备份.zip', res.blob);
    if (outcome === 'canceled') {
      ui.toast('已取消导出', 2000);
    } else {
      haptic(6);
      ui.toast(
        `备份已导出：${res.notes} 篇笔记 · ${res.folders} 个文件夹${res.assets ? ` · ${res.assets} 个附件` : ''}`,
        3000,
      );
    }
  } catch (err) {
    ui.toast(err instanceof Error && err.message ? err.message : '导出失败，请稍后重试', 3200);
  } finally {
    backupBusy.value = '';
    backupStatus.value = '';
  }
}

function pickRestoreFile(): void {
  if (backupBusy.value) return;
  if (!hasBackupApi()) {
    ui.toast('当前版本还没有提供备份能力');
    return;
  }
  const input = fileInput.value;
  if (!input) return;
  input.value = '';
  input.click();
}

function onRestorePicked(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0] ?? null;
  if (!file) return;
  if (!/\.zip$/i.test(file.name) && file.type !== 'application/zip' && file.type !== 'application/x-zip-compressed') {
    ui.toast('请选择 .zip 格式的备份文件');
    return;
  }
  restoreFile.value = file;
  restoreMode.value = 'merge';
  restoreStage.value = 'mode';
  haptic(4);
}

function onRestoreModePick(key: string): void {
  restoreMode.value = key === 'overwrite' ? 'overwrite' : 'merge';
  restoreStage.value = 'confirm';
  haptic(key === 'overwrite' ? 8 : 4);
}

/** 恢复备份共用一个抽屉：选方式 → 确认只原地换标题/说明/选项，不切换两个抽屉（避免退场/入场重叠吞掉首次点击） */
function onRestorePick(key: string): void {
  if (restoreStage.value === 'confirm') void onRestoreConfirmPick(key);
  else if (restoreStage.value === 'mode') onRestoreModePick(key);
}

function cancelRestore(): void {
  restoreStage.value = '';
  restoreFile.value = null;
}

async function onRestoreConfirmPick(key: string): Promise<void> {
  if (key !== 'confirm') return;
  const file = restoreFile.value;
  const mode = restoreMode.value;
  restoreStage.value = '';
  if (!file) return;
  backupBusy.value = 'restore';
  backupStatus.value = mode === 'overwrite' ? '正在覆盖恢复…' : '正在合并恢复…';
  try {
    const res = await restoreVaultBackup(file, mode);
    sync.bumpData();
    haptic(8);
    ui.toast(
      `恢复完成：新增 ${res.created} 篇、更新 ${res.updated} 篇、跳过 ${res.skipped} 篇${res.folders ? `、文件夹 ${res.folders}` : ''}${res.assets ? `、附件 ${res.assets}` : ''}`,
      4200,
    );
    await refreshSyncState();
  } catch (err) {
    ui.toast(err instanceof Error && err.message ? err.message : '恢复失败，请稍后重试', 3600);
  } finally {
    backupBusy.value = '';
    backupStatus.value = '';
    restoreFile.value = null;
  }
}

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

/** 系统返回：先退回上一级抽屉（确认 → 选方式 → 断开确认），不直接退出应用 */
function onSystemBack(): void {
  if (restoreStage.value === 'confirm') {
    restoreStage.value = 'mode';
    return;
  }
  if (restoreStage.value === 'mode') {
    restoreStage.value = '';
    restoreFile.value = null;
    return;
  }
  sheet.value = false;
}

watch([sheet, restoreStage], ([open, stage]) => {
  setBackHandler(open || stage !== '' ? onSystemBack : null);
});

// 再点当前「我的」Tab：回到顶部并刷新同步状态 / 请求额度
useTabReselect(() => {
  scrollBodyToTop(document.querySelector<HTMLElement>('.m-me .m-body'));
  budget.value = requestBudget();
  void refreshSyncState();
});

// 待补发 / 同步完成后自动刷新状态卡
watch(
  () => sync.dataVersion,
  () => {
    void refreshSyncState();
  },
);

onMounted(() => {
  reloadReaderPrefs();
  void refreshSyncState();
  budgetTimer = setInterval(() => {
    budget.value = requestBudget();
    void refreshSyncState();
  }, 5000);
});

onUnmounted(() => {
  if (budgetTimer) clearInterval(budgetTimer);
  budgetTimer = null;
  clearBackHandler(onSystemBack);
});
</script>

<template>
  <div class="m-me" :style="readerVars">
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
        <div class="row">
          <span class="k">同步状态</span>
          <span
            class="v sync-state"
            :class="{ 'is-warn': (syncState?.pending ?? 0) > 0 || syncState?.draining, 'is-off': offline }"
          >{{ syncSummary }}</span>
        </div>
        <div class="row">
          <span class="k">待补发</span>
          <span class="v mono sync-pending" :class="{ 'is-warn': (syncState?.pending ?? 0) > 0 }">{{ syncPendingText }}</span>
        </div>
        <div class="row">
          <span class="k">最近同步</span>
          <span class="v mono">{{ lastSyncText }}</span>
        </div>
        <p v-if="syncState?.draining || (syncState?.pending ?? 0) > 0" class="hint sync-progress">
          {{ syncState?.draining ? '正在把本地改动补发到网盘…' : `还有 ${syncState?.pending} 条改动等待补发，可点「立即重试」。` }}
        </p>
        <div v-if="sync.usable" class="row">
          <span class="k">最近 30 分钟请求</span>
          <span class="v mono">{{ budget.used }} / {{ budget.limit }}</span>
        </div>
        <p v-if="sync.forked.length" class="fork">
          {{ sync.forked.length }} 篇在别处也被改过，本地这一版已另存为冲突副本：{{
            sync.forked.join('、')
          }}。两篇打开对比，合并后删掉副本即可。
        </p>
        <div v-if="sync.usable || hasSyncApi" class="btn-row">
          <button v-if="sync.usable" type="button" class="wide" :disabled="syncing || retrying" @click="syncNow">
            {{ syncing ? '同步中…' : '立即同步' }}
          </button>
          <button
            v-if="sync.usable || hasSyncApi"
            type="button"
            class="wide ghost"
            :disabled="retrying || syncing"
            @click="retryNow"
          >
            {{ retrying ? '重试中…' : '立即重试' }}
          </button>
        </div>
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

      <p class="sec">阅读</p>
      <section class="card">
        <div class="row">
          <span class="k">字号</span>
          <span class="v">{{ readerSizeLabel }}</span>
        </div>
        <div class="seg" role="radiogroup" aria-label="阅读字号">
          <button
            v-for="opt in READER_SIZE_OPTIONS"
            :key="opt.key"
            type="button"
            role="radio"
            :aria-checked="readerPrefs.fontSize === opt.key"
            :class="{ on: readerPrefs.fontSize === opt.key }"
            @click="pickReaderSize(opt.key)"
          >
            {{ opt.label }}
          </button>
        </div>
        <div class="row">
          <span class="k">行距</span>
          <span class="v">{{ readerLineLabel }}</span>
        </div>
        <div class="seg" role="radiogroup" aria-label="阅读行距">
          <button
            v-for="opt in READER_LINE_OPTIONS"
            :key="opt.key"
            type="button"
            role="radio"
            :aria-checked="readerPrefs.lineHeight === opt.key"
            :class="{ on: readerPrefs.lineHeight === opt.key }"
            @click="pickReaderLine(opt.key)"
          >
            {{ opt.label }}
          </button>
        </div>
        <div class="row">
          <span class="k">正文字体</span>
          <span class="v">{{ readerFamilyLabel }}</span>
        </div>
        <div class="seg" role="radiogroup" aria-label="正文字体">
          <button
            v-for="opt in READER_FONT_OPTIONS"
            :key="opt.key"
            type="button"
            role="radio"
            :aria-checked="readerPrefs.fontFamily === opt.key"
            :class="{ on: readerPrefs.fontFamily === opt.key }"
            @click="pickReaderFont(opt.key)"
          >
            {{ opt.label }}
          </button>
        </div>
        <button type="button" class="wide ghost reader-reset" @click="resetReader">恢复默认</button>
        <p class="preview reader-preview">
          正文示例：季风与地形雨的形成，是这一节的重点。表格、引用与标题同步变化。
        </p>
        <p class="hint">
          阅读偏好与桌面端共用同一份设置：同时作用于阅读页与编辑页的标题、正文、表格与引用；代码块始终保持等宽字体。下次打开保持。
        </p>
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

      <p class="sec">备份与恢复</p>
      <section class="card">
        <div class="row">
          <span class="k">整库备份</span>
          <span class="v">Markdown + 附件 + 目录结构</span>
        </div>
        <p class="hint backup-hint">
          导出一个 .zip：包含全部笔记、文件夹层级与附件，可换机或换网盘后恢复。恢复只支持本应用导出的备份。
        </p>
        <div class="btn-row">
          <button type="button" class="wide" :disabled="backupBusy !== ''" @click="onExportBackup">
            {{ backupBusy === 'export' ? '正在导出…' : '导出整库备份' }}
          </button>
          <button type="button" class="wide ghost" :disabled="backupBusy !== ''" @click="pickRestoreFile">
            {{ backupBusy === 'restore' ? '正在恢复…' : '恢复备份' }}
          </button>
        </div>
        <p v-if="backupStatus" class="hint backup-progress" role="status">{{ backupStatus }}</p>
        <p v-else class="hint backup-explain">
          合并恢复只补缺失；覆盖恢复只替换备份里同名的笔记与文件夹。两种方式都不会删除备份里没有的现有笔记。
        </p>
        <input
          ref="fileInput"
          class="backup-file"
          type="file"
          accept=".zip,application/zip"
          tabindex="-1"
          aria-hidden="true"
          @change="onRestorePicked"
        />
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
    <MSheet
      :open="restoreStage !== ''"
      :title="restoreStage === 'confirm' ? restoreConfirmTitle : '恢复备份：选择方式'"
      :note="restoreStage === 'confirm' ? restoreModeNote : restoreFile ? `备份文件：${restoreFile.name}` : ''"
      :items="restoreStage === 'confirm' ? restoreConfirmItems : restoreModeItems"
      @pick="onRestorePick"
      @close="cancelRestore"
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

/*
 * 底部 Tab 栏浮在内容之上：给「我的」滚动区补足 Tab + 安全区 + 余量，
 * 末尾的备份/恢复/断开等按钮才能完整滚到 Tab 之上点按，不会被遮住下半。
 */
.m-me .m-body {
  padding-bottom: calc(var(--m-tabbar, 58px) + var(--safe-bottom, 0px) + 32px);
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
  border-radius: var(--r-sm, 12px);
  background: color-mix(in srgb, var(--surface-2, var(--surface)) 88%, transparent);
}

.seg button {
  flex: 1 1 0;
  min-height: 38px;
  border-radius: var(--r-xs, 8px);
  font-size: 15px;
  font-weight: 600;
  color: var(--text-2);
  transition:
    background-color var(--m-dur-1) var(--m-ease-out),
    color var(--m-dur-1) var(--m-ease-out),
    transform var(--m-dur-1) var(--m-ease-spring);
}

.seg button:active {
  transform: scale(0.97);
}

.seg button.on {
  color: var(--accent);
  background: var(--surface);
  box-shadow: var(--m-seg-shadow);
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
  border-radius: var(--r-sm, 12px);
  background: color-mix(in srgb, var(--surface-2, var(--surface)) 70%, transparent);
  line-height: 1.6;
  color: var(--text);
  transition: font-size 140ms ease;
}

.fork {
  margin: 10px 0 0;
  padding: 10px 12px;
  border-radius: var(--r-sm, 12px);
  background: var(--accent-soft);
  font-size: 13px;
  line-height: 1.55;
  color: var(--text-2);
}

.wide {
  width: 100%;
  height: 46px;
  margin: 12px 0 0;
  border-radius: var(--r-md, 16px);
  font-size: 16px;
  font-weight: 600;
  color: var(--on-accent, #fff);
  background: var(--accent);
  transition:
    background-color var(--m-dur-1) var(--m-ease-out),
    transform var(--m-dur-1) var(--m-ease-spring);
}
.wide:active:not(:disabled) {
  transform: scale(0.98);
}

.wide:disabled {
  opacity: 0.55;
}

.wide.ghost {
  color: var(--text);
  background: color-mix(in srgb, var(--text) 7%, transparent);
  border: 1px solid var(--m-card-line, var(--surface-border));
}

.btn-row {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 8px;
  margin-top: 12px;
}
.btn-row .wide {
  margin-top: 0;
}

.sync-state.is-warn {
  color: var(--accent);
  font-weight: 600;
}
.sync-state.is-off {
  color: var(--danger, #e5484d);
  font-weight: 600;
}
.sync-progress {
  margin-top: 4px;
}

.reader-reset {
  margin-top: 10px;
}

.reader-preview {
  font-size: calc(15px * var(--reader-font-scale, 1));
  line-height: var(--reader-line-height, 1.6);
  font-family: var(--reader-font-family, inherit);
}

.backup-hint {
  margin-top: 2px;
}
.backup-progress {
  margin-top: 10px;
  color: var(--accent);
  font-weight: 600;
}
.backup-explain {
  margin-top: 10px;
}
.backup-file {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
  opacity: 0;
  pointer-events: none;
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
  border-radius: var(--r-sm, 12px);
  font-size: 18px;
  line-height: 1;
  color: var(--accent);
  background: var(--accent-soft);
  transition: transform var(--m-dur-1) var(--m-ease-spring);
}
.stepper button:active:not(:disabled) {
  transform: scale(0.94);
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
  border-radius: var(--r-pill, 999px);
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
  border-radius: var(--r-pill, 999px);
  background: var(--m-knob-bg);
  box-shadow: var(--m-knob-shadow);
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
  border-radius: var(--r-md, 16px);
  font-size: 16px;
  font-weight: 600;
  color: var(--danger, #c0392b);
  background: var(--danger-soft, color-mix(in srgb, var(--danger, #c0392b) 12%, transparent));
  transition: transform var(--m-dur-1) var(--m-ease-spring);
}
.secondary:active {
  transform: scale(0.98);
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
