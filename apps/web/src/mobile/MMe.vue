<script setup lang="ts">
/**
 * 我的（移动端）。
 *
 * 手机上不摆一屏设置项：连接、同步、主题三件事各自只有一两个开关，
 * 其余（网盘地址、根目录、代理……）留给桌面端，避免把手机做成「设置项荒漠」。
 */
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useThemeStore } from '@/stores/theme';
import { useWebdavStore } from '@/stores/webdav';
import { useSyncStore } from '@/stores/sync';

const router = useRouter();
const theme = useThemeStore();
const webdav = useWebdavStore();
const sync = useSyncStore();

const syncing = ref(false);
/** 模板里不能直接引用全局常量，先取到脚本里 */
const version = __APP_VERSION__;

const modeText = computed(() =>
  webdav.mode === 'webdav' ? '坚果云（WebDAV）' : webdav.mode === 'local' ? '本地目录' : '未连接',
);

const account = computed(() => (webdav.mode === 'webdav' ? webdav.account || '已连接' : ''));

async function syncNow(): Promise<void> {
  if (syncing.value) return;
  syncing.value = true;
  try {
    await sync.syncNow();
  } finally {
    syncing.value = false;
  }
}

onMounted(() => {
  if (!theme.theme) void theme.init();
});
</script>

<template>
  <div class="m-me">
    <header class="m-bar">
      <h1>我的</h1>
    </header>

    <div class="m-body">
      <section class="card">
        <div class="row">
          <span class="k">存储</span>
          <span class="v">{{ modeText }}</span>
        </div>
        <div v-if="account" class="row">
          <span class="k">账号</span>
          <span class="v">{{ account }}</span>
        </div>
        <div class="row">
          <span class="k">同步</span>
          <span class="v">{{ sync.label }}</span>
        </div>
        <p v-if="sync.forked.length" class="fork">
          {{ sync.forked.length }} 篇在别处也被改过，本地这一版已另存为冲突副本：{{
            sync.forked.join('、')
          }}。两篇打开对比，合并后删掉副本即可。
        </p>
        <button v-if="sync.usable" type="button" class="wide" :disabled="syncing" @click="syncNow">
          {{ syncing ? '同步中…' : '立即同步' }}
        </button>
      </section>

      <section class="card">
        <button type="button" class="row tap" @click="theme.toggle()">
          <span class="k">外观</span>
          <span class="v">{{ theme.theme === 'dark' ? '深色' : '浅色' }} ›</span>
        </button>
        <button type="button" class="row tap" @click="router.push('/m/trash')">
          <span class="k">回收站</span>
          <span class="v">›</span>
        </button>
      </section>

      <p class="ver">DoNote {{ version }} · 移动版</p>
    </div>
  </div>
</template>

<style scoped>
.m-me {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

/* 冲突副本提示：不是错误，别用红色，和强调色同族即可 */
.fork {
  margin: 0 0 12px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--accent-soft);
  font-size: 13px;
  line-height: 1.55;
  color: var(--text-2);
}

.card {
  margin: 12px var(--m-pad);
  padding: 4px 14px;
  border-radius: var(--m-radius);
  background: var(--surface);
  border: 1px solid color-mix(in srgb, var(--surface-border) 60%, transparent);
}

.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  min-height: 50px;
  font-size: 16px;
  border-bottom: 1px solid color-mix(in srgb, var(--surface-border) 40%, transparent);
}

.row:last-of-type {
  border-bottom: 0;
}

.k {
  color: var(--text-2);
}

.v {
  max-width: 62%;
  text-align: right;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wide {
  width: 100%;
  height: 46px;
  margin: 6px 0 10px;
  border-radius: 12px;
  font-size: 16px;
  font-weight: 600;
  color: var(--on-accent, #fff);
  background: var(--accent);
}

.ver {
  margin-top: 22px;
  text-align: center;
  font-size: 12.5px;
  color: var(--text-2);
  opacity: 0.8;
}
</style>
