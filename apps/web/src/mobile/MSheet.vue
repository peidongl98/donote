<script setup lang="ts">
/**
 * 底部抽屉。
 *
 * 移动端所有「选一下」的交互都走这里：导出格式、移动目标、删除确认。
 * 不用桌面那套居中 AppDialog —— 手上够不到屏幕正中，而且居中弹层在 ArkWeb 里
 * 挂载瞬间会把窗口顶掉（0.4.18 在鸿蒙上点「导出」直接退回桌面就是这个原因）。
 */
export interface SheetItem {
  key: string;
  label: string;
  danger?: boolean;
}

withDefaults(
  defineProps<{
    open: boolean;
    title?: string;
    items: SheetItem[];
  }>(),
  { title: '' },
);

const emit = defineEmits<{ pick: [key: string]; close: [] }>();
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="m-mask" @click.self="emit('close')">
      <div class="m-sheet" role="dialog" aria-modal="true">
        <div class="m-sheet-grip" />
        <h2 v-if="title">{{ title }}</h2>
        <button
          v-for="item in items"
          :key="item.key"
          type="button"
          class="m-sheet-item"
          :class="{ danger: item.danger }"
          @click="emit('pick', item.key)"
        >
          {{ item.label }}
        </button>
        <button type="button" class="m-sheet-item m-sheet-cancel" @click="emit('close')">取消</button>
      </div>
    </div>
  </Teleport>
</template>
