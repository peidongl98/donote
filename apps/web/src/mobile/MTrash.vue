<script setup lang="ts">
/**
 * 回收站（移动端）。
 *
 * 有删除就必须有回收站：手机上误删一次，桌面端不在手边就找不回来。
 */
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import type { NoteSummaryDTO } from '@donote/shared';
import { notesApi } from '@/storage/notes';
import { useUiStore } from '@/stores/ui';
import MSheet, { type SheetItem } from './MSheet.vue';
import { goBack } from './back';

const router = useRouter();
const ui = useUiStore();
const rows = ref<NoteSummaryDTO[]>([]);
const loading = ref(true);
const target = ref<NoteSummaryDTO | null>(null);
const confirmHard = ref(false);

const items: SheetItem[] = [
  { key: 'restore', label: '恢复这篇' },
  { key: 'hard', label: '彻底删除（不可恢复）', danger: true },
];

const hardItems: SheetItem[] = [{ key: 'hard', label: '确认彻底删除', danger: true }];

async function load(): Promise<void> {
  loading.value = true;
  try {
    const res = await notesApi.list({ trash: true });
    rows.value = res.items;
  } catch {
    ui.toast('回收站读取失败');
  } finally {
    loading.value = false;
  }
}

async function pick(key: string): Promise<void> {
  const note = target.value;
  if (!note) return;
  // 彻底删除要二次确认：第一次只是把抽屉换成确认项，第二次才真删
  if (key === 'hard' && !confirmHard.value) {
    confirmHard.value = true;
    return;
  }
  confirmHard.value = false;
  try {
    if (key === 'restore') {
      await notesApi.restore(note.id);
      ui.toast('已恢复', 2000);
    } else {
      await notesApi.remove(note.id, true);
      ui.toast('已彻底删除', 2000);
    }
    target.value = null;
    await load();
  } catch {
    ui.toast('操作失败');
  }
}

onMounted(load);
</script>

<template>
  <div class="m-trash">
    <header class="m-bar">
      <button type="button" class="m-back" aria-label="返回" @click="goBack(router)">
        <svg viewBox="0 0 24 24" width="24" height="24" fill="none">
          <path
            d="M14.5 5.5 8 12l6.5 6.5"
            stroke="currentColor"
            stroke-width="1.9"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </button>
      <h1>回收站</h1>
      <span class="hint">{{ rows.length }} 篇</span>
    </header>

    <div class="m-body is-flush">
      <div v-if="loading" class="m-empty">正在读取…</div>
      <div v-else-if="!rows.length" class="m-empty">
        <strong>回收站是空的</strong>
        删掉的笔记会先放到这里。
      </div>
      <button v-for="note in rows" v-else :key="note.id" type="button" class="m-row" @click="target = note">
        <span class="m-row-title">{{ note.title || '无标题笔记' }}</span>
        <span class="m-row-meta">
          {{ note.deleted_at ? new Date(note.deleted_at).toLocaleString('zh-CN') : '' }}
        </span>
      </button>
    </div>

    <MSheet
      :open="!!target"
      :title="confirmHard ? '这一步不可撤销' : target?.title || '这篇笔记'"
      :items="confirmHard ? hardItems : items"
      @pick="pick"
      @close="target = null"
    />
  </div>
</template>

<style scoped>
.m-trash {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.hint {
  font-size: 13px;
  color: var(--text-2);
}
</style>
