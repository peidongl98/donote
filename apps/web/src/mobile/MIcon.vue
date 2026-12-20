<script setup lang="ts">
/**
 * 移动端线性图标（24 网格、圆头圆角、默认线宽 1.8；与桌面端共用同一语义与形状）。
 * 参考 Lucide / SF Symbols 的克制画法：每个图标尽量少的线条，统一占 16–20 网格，
 * 删除类统一垃圾桶、复制用双页、分享用方框上箭头、更多用三个圆点。
 * 不引图标库；路径直接写在表里，渲染就是一个 <svg> + 若干 <path>/<circle>。
 */
import { computed } from 'vue';

const props = withDefaults(
  defineProps<{
    name: string;
    size?: number;
    stroke?: number;
  }>(),
  { size: 22, stroke: 1.8 },
);

interface IconShape {
  paths: string[];
  /** 实心圆点 [cx, cy, r]：更多 / 列表圆点用独立圆画，避免 round cap 把极短线画成怪点 */
  dots?: ReadonlyArray<readonly [cx: number, cy: number, r: number]>;
}

/** 统一文档外框：左上到右下占 13×17，折角与正文行共用同一基线 */
const DOC = 'M6.8 3.5h7.1l4.6 4.6v11.1c0 .7-.6 1.3-1.3 1.3H6.8c-.7 0-1.3-.6-1.3-1.3V4.8c0-.7.6-1.3 1.3-1.3Z';
const FOLDER =
  'M3.5 7.2c0-1 .8-1.8 1.8-1.8h3.7c.5 0 1 .2 1.3.6l1.5 1.6h7.4c1 0 1.8.8 1.8 1.8v8.4c0 1-.8 1.8-1.8 1.8H5.3c-1 0-1.8-.8-1.8-1.8z';
/** 垃圾桶：盖 + 提手 + 桶身 + 两条内竖线；delete / trash 共用同一形状 */
const TRASH = [
  'M4.5 7h15',
  'M9.5 7V5.2c0-.6.4-1 1-1h3c.6 0 1 .4 1 1V7',
  'M6.5 7l.8 11.6c.1.8.7 1.4 1.5 1.4h6.4c.8 0 1.4-.6 1.5-1.4L17.5 7',
  'M10.2 10.8v5.2M13.8 10.8v5.2',
];

const ICONS: Record<string, IconShape> = {
  folder: { paths: [FOLDER] },
  folderPlus: { paths: [FOLDER, 'M12 10.8v5M9.5 13.3h5'] },
  note: { paths: [DOC, 'M13.8 3.6v4.5h4.5', 'M9 12.2h6M9 15.6h4.2'] },
  pagePlus: { paths: [DOC, 'M13.8 3.6v4.5h4.5', 'M12 11.8v5.2M9.4 14.4h5.2'] },
  cloud: {
    paths: ['M7.5 18h9a3.8 3.8 0 0 0 .6-7.55A5.4 5.4 0 0 0 6.7 9.2 4.4 4.4 0 0 0 7.5 18Z'],
  },
  offline: {
    paths: [
      'M7.8 17h8.7a3.6 3.6 0 0 0 .9-7.1 5.3 5.3 0 0 0-10.2-1.4A4.3 4.3 0 0 0 7.8 17Z',
      'M4.5 4.5l15 15',
    ],
  },
  plus: { paths: ['M12 5.5v13M5.5 12h13'] },
  chevron: { paths: ['m9 6 6 6-6 6'] },
  search: {
    paths: ['M11 4.8a6.2 6.2 0 1 0 0 12.4 6.2 6.2 0 0 0 0-12.4Z', 'm15.8 15.8 4 4'],
  },
  more: {
    paths: [],
    dots: [
      [5, 12, 1.4],
      [12, 12, 1.4],
      [19, 12, 1.4],
    ],
  },
  share: {
    paths: [
      'M12 15V4.2M8.2 8 12 4.2 15.8 8',
      'M5 13v5.5c0 .8.6 1.5 1.5 1.5h11c.8 0 1.5-.6 1.5-1.5V13',
    ],
  },
  edit: { paths: ['M5 19l1-4L16.8 4.2a2.1 2.1 0 0 1 3 3L9 18l-4 1Z', 'm14.5 6.5 3 3'] },
  delete: { paths: TRASH },
  trash: { paths: TRASH },
  check: { paths: ['m5 12.5 4.5 4.5L19 7.5'] },
  close: { paths: ['M6 6l12 12M18 6 6 18'] },
  download: {
    paths: ['M12 4.5v10.8M7.9 11.3 12 15.4l4.1-4.1', 'M5 19.5h14'],
  },
  copy: {
    paths: [
      'M9 8.5h9.2c.7 0 1.3.6 1.3 1.3v9.4c0 .7-.6 1.3-1.3 1.3H9c-.7 0-1.3-.6-1.3-1.3V9.8c0-.7.6-1.3 1.3-1.3Z',
      'M15.7 8.5V6.2c0-.7-.6-1.2-1.2-1.2H5.2C4.6 5 4 5.6 4 6.2v9.4c0 .7.6 1.2 1.2 1.2h2.5',
    ],
  },
  restore: { paths: ['M4 12a8 8 0 1 0 2.35-5.66L4 8.7', 'M4 4v4.8h4.8'] },
  move: { paths: [FOLDER, 'M7.8 13.2h7.4M12.4 10.4l2.8 2.8-2.8 2.8'] },
  list: {
    paths: ['M9.5 7h10M9.5 12h10M9.5 17h10'],
    dots: [
      [5, 7, 1.05],
      [5, 12, 1.05],
      [5, 17, 1.05],
    ],
  },
  selectAll: {
    paths: [
      'm3.5 7.2 1.9 1.9L9 5.4',
      'M12 7h8.5',
      'm3.5 12.2 1.9 1.9L9 10.4',
      'M12 12h8.5',
      'm3.5 17.2 1.9 1.9L9 15.4',
      'M12 17h8.5',
    ],
  },
};

const shape = computed<IconShape>(() => ICONS[props.name] ?? ICONS.note);
</script>

<template>
  <svg
    class="m-icon"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    :stroke-width="stroke"
    aria-hidden="true"
  >
    <path
      v-for="(d, i) in shape.paths"
      :key="i"
      :d="d"
      stroke="currentColor"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
    <circle
      v-for="(dot, i) in shape.dots ?? []"
      :key="`dot-${i}`"
      :cx="dot[0]"
      :cy="dot[1]"
      :r="dot[2]"
      fill="currentColor"
      stroke="none"
    />
  </svg>
</template>

<style scoped>
.m-icon {
  flex: none;
  display: block;
}
</style>
