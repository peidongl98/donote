<script setup lang="ts">
/**
 * 移动端线性图标（stroke 1.8、圆头圆角），替代 emoji 与各页散落的内联 SVG。
 * 不引图标库；路径直接写在表里，渲染就是一个 <svg> + 若干 <path>。
 */
withDefaults(
  defineProps<{
    name: string;
    size?: number;
    stroke?: number;
  }>(),
  { size: 22, stroke: 1.8 },
);

const PATHS: Record<string, string[]> = {
  folder: [
    'M3.5 7.4c0-1 .8-1.8 1.8-1.8h3.3l1.8 2.1h8.3c1 0 1.8.8 1.8 1.8v8.7c0 1-.8 1.8-1.8 1.8H5.3c-1 0-1.8-.8-1.8-1.8z',
  ],
  folderPlus: [
    'M3.5 7.4c0-1 .8-1.8 1.8-1.8h3.3l1.8 2.1h8.3c1 0 1.8.8 1.8 1.8v8.7c0 1-.8 1.8-1.8 1.8H5.3c-1 0-1.8-.8-1.8-1.8z',
    'M12 11.5v4.6M9.7 13.8h4.6',
  ],
  note: [
    'M6 3.8h8.6L18.4 7.6v12.6H6z',
    'M14.2 3.8v4h4.2',
    'M9.2 11h6.2M9.2 14.8h6.2',
  ],
  pagePlus: [
    'M6 3.8h8.6L18.4 7.6v12.6H6z',
    'M14.2 3.8v4h4.2',
    'M12 11.2v5M9.5 13.7h5',
  ],
  offline: [
    'M7.5 16.5h9a3.5 3.5 0 0 0 .8-6.9A5 5 0 0 0 7.4 8.4 4.05 4.05 0 0 0 7.5 16.5Z',
    'M4.5 4.5l15 15',
  ],
  plus: ['M12 5.5v13M5.5 12h13'],
  chevron: ['m9 6 6 6-6 6'],
  search: ['M11 4.8a6.2 6.2 0 1 0 0 12.4 6.2 6.2 0 0 0 0-12.4Z', 'm15.8 15.8 4 4'],
  more: ['M5.5 12h.01M12 12h.01M18.5 12h.01'],
  share: [
    'M12 15.5V4.5M8.2 8 12 4.2 15.8 8',
    'M5 13.5v5.2c0 .8.6 1.3 1.3 1.3h11.4c.7 0 1.3-.5 1.3-1.3v-5.2',
  ],
  edit: ['M4.5 19.5h4L19 9a2.1 2.1 0 0 0-3-3L5.5 16.5z', 'M14.2 6.8l3 3'],
  delete: ['M5 7h14M10 7V4.8h4V7M7.2 7l.8 12.2h8L16.8 7', 'M10.2 10.5v5.5M13.8 10.5v5.5'],
  check: ['m5 12.5 4.5 4.5L19 7.5'],
  close: ['M6 6l12 12M18 6 6 18'],
  download: ['M12 4.5v10.5M8 11.5l4 4 4-4', 'M5 19.5h14'],
  copy: ['M9 8.5h9.5v11H9z', 'M15.5 8.5v-4H5.5v11H9'],
  trash: ['M5 7h14M10 7V4.8h4V7M7.2 7l.8 12.2h8L16.8 7'],
  restore: ['M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 8.8', 'M4.5 4.8v4h4'],
  move: ['M4.5 7.4c0-1 .8-1.8 1.8-1.8h3.3l1.8 2.1h8.3c1 0 1.8.8 1.8 1.8v8.7c0 1-.8 1.8-1.8 1.8H5.3c-1 0-1.8-.8-1.8-1.8z', 'M10 14h5M13 11.5l2.5 2.5L13 16.5'],
  list: ['M9 7h10M9 12h10M9 17h10', 'M4.8 7h.01M4.8 12h.01M4.8 17h.01'],
  selectAll: ['M4.5 6.5h15v11h-15z', 'm8.5 12 2.4 2.4 4.6-4.8'],
};

function pathsOf(name: string): string[] {
  return PATHS[name] ?? PATHS.note;
}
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
      v-for="(d, i) in pathsOf(name)"
      :key="i"
      :d="d"
      stroke="currentColor"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>
</template>

<style scoped>
.m-icon {
  flex: none;
  display: block;
}
</style>
