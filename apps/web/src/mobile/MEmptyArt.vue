<script setup lang="ts">
/**
 * 空态轻插画（移动端列表 / 文件夹首次空库引导用）。
 *
 * 与 MIcon 同一套线性语言：圆角、圆头、1.8 描边、低饱和填充 + 一点强调色；
 * 颜色全走 CSS 变量，亮/暗主题自动跟随；入场弹簧在 reduced-motion 下关闭。
 */
withDefaults(defineProps<{ kind?: 'notes' | 'folders' }>(), { kind: 'notes' });
</script>

<template>
  <div class="m-empty-art" :class="`is-${kind}`" aria-hidden="true">
    <svg viewBox="0 0 220 132" fill="none" xmlns="http://www.w3.org/2000/svg">
      <ellipse class="art-shadow" cx="110" cy="116" rx="68" ry="8" />

      <template v-if="kind === 'folders'">
        <path
          class="art-paper"
          d="M32 50a11 11 0 0 1 11-11h27a7 7 0 0 1 5.2 2.4L83 50h84a11 11 0 0 1 11 11v40a11 11 0 0 1-11 11H43a11 11 0 0 1-11-11V50Z"
        />
        <path class="art-line accent" d="M32 66h146" />
        <rect class="art-paper front" x="66" y="22" width="88" height="52" rx="11" />
        <rect class="art-ink accent" x="81" y="36" width="40" height="8" rx="4" />
        <rect class="art-ink" x="81" y="51" width="56" height="6" rx="3" />
        <rect class="art-ink faint" x="81" y="62" width="38" height="6" rx="3" />
      </template>

      <template v-else>
        <rect class="art-paper back" x="42" y="24" width="96" height="82" rx="14" transform="rotate(-5 42 24)" />
        <rect class="art-paper front" x="66" y="20" width="104" height="88" rx="16" />
        <rect class="art-ink accent" x="84" y="40" width="50" height="9" rx="4.5" />
        <rect class="art-ink" x="84" y="60" width="68" height="7" rx="3.5" />
        <rect class="art-ink" x="84" y="76" width="54" height="7" rx="3.5" />
        <rect class="art-ink faint" x="84" y="92" width="34" height="7" rx="3.5" />
      </template>

      <path class="art-spark accent" d="M184 30c1.6 6.2 3.2 7.8 9.4 9.4-6.2 1.6-7.8 3.2-9.4 9.4-1.6-6.2-3.2-7.8-9.4-9.4 6.2-1.6 7.8-3.2 9.4-9.4Z" />
      <path class="art-spark" d="M34 30c1 4 2 5 6 6-4 1-5 2-6 6-1-4-2-5-6-6 4-1 5-2 6-6Z" />
      <circle class="art-dot accent" cx="196" cy="78" r="3.2" />
      <circle class="art-dot" cx="24" cy="88" r="2.6" />
    </svg>
  </div>
</template>

<style scoped>
.m-empty-art {
  display: block;
  width: min(220px, 68%);
  margin: 0 auto 6px;
  color: var(--text-2);
  animation: m-art-in 520ms var(--m-ease-spring, cubic-bezier(0.34, 1.32, 0.64, 1)) both;
}
.m-empty-art svg {
  display: block;
  width: 100%;
  height: auto;
}
.art-shadow {
  fill: color-mix(in srgb, var(--text) 8%, transparent);
}
.art-paper {
  fill: var(--surface, #fff);
  stroke: color-mix(in srgb, var(--text-2) 42%, transparent);
  stroke-width: 1.8;
  stroke-linejoin: round;
}
.art-paper.back {
  fill: color-mix(in srgb, var(--text) 5%, var(--surface, #fff));
  stroke: color-mix(in srgb, var(--text-2) 30%, transparent);
}
.art-paper.front {
  stroke: color-mix(in srgb, var(--text-2) 52%, transparent);
}
.art-line {
  stroke-width: 1.8;
  stroke-linecap: round;
}
.art-ink {
  fill: color-mix(in srgb, var(--text-2) 46%, transparent);
}
.art-ink.faint {
  fill: color-mix(in srgb, var(--text-2) 26%, transparent);
}
.art-ink.accent,
.art-line.accent,
.art-spark.accent,
.art-dot.accent {
  fill: var(--accent);
}
.art-line.accent {
  fill: none;
  stroke: var(--accent);
}
.art-spark {
  fill: color-mix(in srgb, var(--text-2) 40%, transparent);
}
.art-dot {
  fill: color-mix(in srgb, var(--text-2) 35%, transparent);
}
@keyframes m-art-in {
  from {
    opacity: 0;
    transform: translateY(10px) scale(0.96);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
@media (prefers-reduced-motion: reduce) {
  .m-empty-art {
    animation: none;
  }
}
</style>
