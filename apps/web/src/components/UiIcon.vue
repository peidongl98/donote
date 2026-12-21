<script setup lang="ts">
/**
 * 桌面端统一线性图标（与移动端 MIcon 同一套 24 网格 / 圆头圆角 / 1.8 线宽基准）。
 * 只放形状，不带语义文案；aria-label 由按钮自己给。
 */
import { computed } from 'vue';

const props = withDefaults(
  defineProps<{
    name: string;
    size?: number;
    stroke?: number;
  }>(),
  { size: 18, stroke: 1.8 },
);

interface IconShape {
  paths: string[];
  dots?: ReadonlyArray<readonly [cx: number, cy: number, r: number]>;
}

const DOC =
  'M6.8 3.5h7.1l4.6 4.6v11.1c0 .7-.6 1.3-1.3 1.3H6.8c-.7 0-1.3-.6-1.3-1.3V4.8c0-.7.6-1.3 1.3-1.3Z';
const FOLDER =
  'M3.5 7.2c0-1 .8-1.8 1.8-1.8h3.7c.5 0 1 .2 1.3.6l1.5 1.6h7.4c1 0 1.8.8 1.8 1.8v8.4c0 1-.8 1.8-1.8 1.8H5.3c-1 0-1.8-.8-1.8-1.8z';
const TRASH = [
  'M4.5 7h15',
  'M9.5 7V5.2c0-.6.4-1 1-1h3c.6 0 1 .4 1 1V7',
  'M6.5 7l.8 11.6c.1.8.7 1.4 1.5 1.4h6.4c.8 0 1.4-.6 1.5-1.4L17.5 7',
  'M10.2 10.8v5.2M13.8 10.8v5.2',
];

const ICONS: Record<string, IconShape> = {
  home: { paths: ['M4.5 10.6 12 4.6l7.5 6V19a1.2 1.2 0 0 1-1.2 1.2H5.7A1.2 1.2 0 0 1 4.5 19z'] },
  folder: { paths: [FOLDER] },
  folderPlus: { paths: [FOLDER, 'M12 10.8v5M9.5 13.3h5'] },
  folderOpen: { paths: ['M4 10.5V7.2c0-1 .8-1.8 1.8-1.8h3.5l1.4 1.6h5.8c1 0 1.8.8 1.8 1.8v1.7', 'M4.8 10.5h15.4c.7 0 1.2.7 1 1.4l-1.6 6.5c-.2.8-.9 1.3-1.7 1.3H6c-.8 0-1.5-.6-1.6-1.4l-1-6.4c-.1-.7.4-1.4 1.4-1.4Z'] },
  note: { paths: [DOC, 'M13.8 3.6v4.5h4.5', 'M9 12.2h6M9 15.6h4.2'] },
  plus: { paths: ['M12 5.5v13M5.5 12h13'] },
  minus: { paths: ['M5.5 12h13'] },
  chevron: { paths: ['m9 6 6 6-6 6'] },
  search: { paths: ['M11 4.8a6.2 6.2 0 1 0 0 12.4 6.2 6.2 0 0 0 0-12.4Z', 'm15.8 15.8 4 4'] },
  more: { paths: [], dots: [[12, 5.5, 1.4], [12, 12, 1.4], [12, 18.5, 1.4]] },
  share: { paths: ['M12 15V4.2M8.2 8 12 4.2 15.8 8', 'M5 13v5.5c0 .8.6 1.5 1.5 1.5h11c.8 0 1.5-.6 1.5-1.5V13'] },
  edit: { paths: ['M5 19l1-4L16.8 4.2a2.1 2.1 0 0 1 3 3L9 18l-4 1Z', 'm14.5 6.5 3 3'] },
  delete: { paths: TRASH },
  trash: { paths: TRASH },
  check: { paths: ['m5 12.5 4.5 4.5L19 7.5'] },
  close: { paths: ['M6 6l12 12M18 6 6 18'] },
  download: { paths: ['M12 4.5v10.8M7.9 11.3 12 15.4l4.1-4.1', 'M5 19.5h14'] },
  upload: { paths: ['M12 15.5V4.7M7.9 8.8 12 4.7l4.1 4.1', 'M5 19.5h14'] },
  copy: {
    paths: [
      'M9 8.5h9.2c.7 0 1.3.6 1.3 1.3v9.4c0 .7-.6 1.3-1.3 1.3H9c-.7 0-1.3-.6-1.3-1.3V9.8c0-.7.6-1.3 1.3-1.3Z',
      'M15.7 8.5V6.2c0-.7-.6-1.2-1.2-1.2H5.2C4.6 5 4 5.6 4 6.2v9.4c0 .7.6 1.2 1.2 1.2h2.5',
    ],
  },
  restore: { paths: ['M4 12a8 8 0 1 0 2.35-5.66L4 8.7', 'M4 4v4.8h4.8'] },
  move: { paths: [FOLDER, 'M7.8 13.2h7.4M12.4 10.4l2.8 2.8-2.8 2.8'] },
  selectAll: {
    paths: ['m3.5 7.2 1.9 1.9L9 5.4', 'M12 7h8.5', 'm3.5 12.2 1.9 1.9L9 10.4', 'M12 12h8.5', 'm3.5 17.2 1.9 1.9L9 15.4', 'M12 17h8.5'],
  },
  list: { paths: ['M9.5 7h10M9.5 12h10M9.5 17h10'], dots: [[5, 7, 1.05], [5, 12, 1.05], [5, 17, 1.05]] },
  offline: { paths: ['M7.8 17h8.7a3.6 3.6 0 0 0 .9-7.1 5.3 5.3 0 0 0-10.2-1.4A4.3 4.3 0 0 0 7.8 17Z', 'M4.5 4.5l15 15'] },
  undo: { paths: ['M9 14 4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 0 11H11'] },
  redo: { paths: ['m15 14 5-5-5-5', 'M20 9H9.5a5.5 5.5 0 0 0 0 11H13'] },
  sidebar: { paths: ['M4.5 7h15M4.5 12h15M4.5 17h15'] },
  eye: { paths: ['M3 12s3.3-6.2 9-6.2S21 12 21 12s-3.3 6.2-9 6.2S3 12 3 12Z', 'M12 9.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6Z'] },
  code: { paths: ['m8.5 7.5-5 4.5 5 4.5M15.5 7.5l5 4.5-5 4.5M13.8 5.5l-3.6 13'] },
  quote: { paths: ['M5 10.5h5v5H5zM14 10.5h5v5h-5z', 'M5 10.5c0-2.6 1.3-4.1 4-4.5M14 10.5c0-2.6 1.3-4.1 4-4.5'] },
  bold: { paths: ['M8 5h4.2a3.2 3.2 0 0 1 0 6.4H8zM8 11.4h4.8a3.4 3.4 0 0 1 0 6.8H8z'] },
  italic: { paths: ['M14.5 5.5h-4M13.5 18.5h-4M13.8 5.5l-3.6 13'] },
  strike: { paths: ['M5.5 12h13', 'M8.6 8.3A3.6 3.6 0 0 1 12 6c2 0 3.5 1 3.9 2.5', 'M15.4 15.7c-.4 1.5-1.9 2.3-3.9 2.3s-3.6-1-3.9-2.5'] },
  bullet: { paths: ['M9 7h11M9 12h11M9 17h11'], dots: [[4.8, 7, 1.05], [4.8, 12, 1.05], [4.8, 17, 1.05]] },
  ordered: { paths: ['M10 7h10M10 12h10M10 17h10', 'M4 5.5h1v4', 'M3.4 14.9c.3-.5 1-.6 1.4-.2.4.4.3 1-.2 1.3l-1.4 1H6'] },
  mindmap: { paths: ['M3.8 12h5', 'M8.8 5.5v13', 'M8.8 5.5h4M8.8 12h4M8.8 18.5h4', 'M14.8 3.5h5v4h-5zM14.8 10h5v4h-5zM14.8 16.5h5v4h-5z'] },
  flowchart: { paths: ['M4 5.5h6v4H4z', 'M7 9.5v5', 'M4 14.5h12v4H4z', 'M13 7.5h5v11h-2', 'M16 16.5h2v-2'] },
  noteLink: {
    paths: [
      'M6.2 5.5h5.6v13H6.2z',
      'M14.4 9.4a2.6 2.6 0 1 1 3.6 3.6l-1.1 1.1',
      'M17.4 14.6a1.5 1.5 0 1 1-2.1 2.1',
    ],
  },
  fontMinus: { paths: ['M4.5 17.2 8 7.6l3.5 9.6', 'M5.9 13.8h4.2', 'M14.2 14.8h5.2'] },
  fontPlus: { paths: ['M4.5 17.2 8 7.6l3.5 9.6', 'M5.9 13.8h4.2', 'M14.2 14.8h5.2', 'M16.8 12.2v5.2'] },
  chevronDown: { paths: ['m7 10 5 5 5-5'] },
  arrowUp: { paths: ['M12 19V5M6.5 10.5 12 5l5.5 5.5'] },
  refresh: { paths: ['M19.5 12a7.5 7.5 0 1 1-2.2-5.3', 'M19.5 4.5v4.2h-4.2'] },
  command: { paths: ['M15 6.2v11.6a2.8 2.8 0 1 0 2.8-2.8H6.2a2.8 2.8 0 1 0 2.8 2.8V6.2a2.8 2.8 0 1 0-2.8 2.8h11.6a2.8 2.8 0 1 0-2.8-2.8'] },
  eyeOff: { paths: ['M3 12s3.3-6.2 9-6.2S21 12 21 12s-3.3 6.2-9 6.2S3 12 3 12Z', 'M12 9.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6Z', 'M4 20 20 4'] },
  arrowRight: { paths: ['M5 12h13M13 6.5 18.5 12 13 17.5'] },
  arrowUpRight: { paths: ['M8 16 16 8M9.5 8H16v6.5'] },
  contrast: { paths: ['M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16Z', 'M12 4v16'] },
  clearFormat: { paths: ['M7 7h7M10.5 7 8.5 17M12 17h4', 'm15.5 13.5 4 4M19.5 13.5l-4 4'] },
  grip: { paths: [], dots: [[8, 5, 1.25], [16, 5, 1.25], [8, 12, 1.25], [16, 12, 1.25], [8, 19, 1.25], [16, 19, 1.25]] },
  checklist: { paths: ['m4 7.5 1.5 1.5L8 6.2M11 7.5h9M4 13l1.5 1.5L8 11.7M11 13h9M4 18.5l1.5 1.5L8 17.2M11 18.5h9'] },
  link: { paths: ['M9.5 14.5 14.5 9.5', 'M8 11 6.2 12.8a3 3 0 0 0 4.2 4.2L12.2 15', 'M16 13l1.8-1.8a3 3 0 0 0-4.2-4.2L11.8 9'] },
  image: { paths: ['M4.5 6.5h15v11h-15z', 'm4.5 15 4.5-4 3.2 2.8 2.6-2.2 4.7 4.2', 'M9 9.8a1.2 1.2 0 1 0 0 .1'] },
  table: { paths: ['M4 6h16v12H4zM4 10h16M4 14h16M10 6v12'] },
  math: { paths: ['M5 7h6l-5 10h6', 'M15 9v6M12 12h6'] },
  hr: { paths: ['M4 12h16'] },
  keyboard: { paths: ['M3.5 7.5h17v9h-17z', 'M7 10.5h.1M10.3 10.5h.1M13.6 10.5h.1M16.9 10.5h.1M7 13.5h.1M10.3 13.5h6.6'] },
  sun: { paths: ['M12 8.2a3.8 3.8 0 1 0 0 7.6 3.8 3.8 0 0 0 0-7.6Z', 'M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M18.7 5.3l-1.4 1.4M6.7 17.3l-1.4 1.4'] },
  moon: { paths: ['M19.5 14.6A7.8 7.8 0 0 1 9.4 4.5a7.8 7.8 0 1 0 10.1 10.1Z'] },
  settings: { paths: ['M12 8.8a3.2 3.2 0 1 0 0 6.4 3.2 3.2 0 0 0 0-6.4Z', 'M12 3.5v2.2M12 18.3v2.2M20.5 12h-2.2M5.7 12H3.5M18 6l-1.6 1.6M7.6 16.4 6 18M18 18l-1.6-1.6M7.6 7.6 6 6'] },
  import: { paths: ['M12 4v10.5M8 10.5l4 4 4-4', 'M5 19.5h14'] },
  export: { paths: ['M12 15V4.5M8 8.5l4-4 4 4', 'M5 19.5h14'] },
  info: { paths: ['M12 3.8a8.2 8.2 0 1 0 0 16.4 8.2 8.2 0 0 0 0-16.4Z', 'M12 11v5M12 7.8h.1'] },
  offlineCloud: { paths: ['M7.8 17h8.7a3.6 3.6 0 0 0 .9-7.1 5.3 5.3 0 0 0-10.2-1.4A4.3 4.3 0 0 0 7.8 17Z'] },
};

const shape = computed<IconShape>(() => ICONS[props.name] ?? ICONS.note);
</script>

<template>
  <svg
    class="ui-icon"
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
.ui-icon {
  flex: none;
  display: block;
}
</style>
