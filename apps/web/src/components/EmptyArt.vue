<script setup lang="ts">
/**
 * 空库引导线性插画（0.4.29）：与 UiIcon 同风格（圆头线性、圆角纸面）。
 * 只做装饰，aria-hidden；入场用弹簧曲线，reduced-motion 下关闭。
 */
</script>

<template>
  <svg
    class="empty-art"
    viewBox="0 0 300 176"
    fill="none"
    aria-hidden="true"
  >
    <ellipse class="art-shadow" cx="150" cy="160" rx="104" ry="9" />
    <g class="art-sheet art-sheet-back">
      <rect x="76" y="26" width="148" height="112" rx="18" />
      <rect x="96" y="48" width="72" height="9" rx="4.5" />
      <rect x="96" y="68" width="108" height="7" rx="3.5" />
      <rect x="96" y="84" width="92" height="7" rx="3.5" />
      <rect x="96" y="100" width="60" height="7" rx="3.5" />
    </g>
    <g class="art-sheet art-sheet-front">
      <rect x="106" y="42" width="132" height="106" rx="18" />
      <rect x="126" y="64" width="58" height="9" rx="4.5" />
      <rect x="126" y="84" width="88" height="7" rx="3.5" />
      <rect x="126" y="100" width="70" height="7" rx="3.5" />
      <rect x="126" y="116" width="42" height="7" rx="3.5" />
    </g>
    <g class="art-folder">
      <path d="M28 76c0-7 5.6-12 12.4-12h19.2c3.4 0 6.6 1.4 8.9 4l6.4 6.4h31.4c6.8 0 12.2 5 12.2 11.6v40c0 6.6-5.4 11.6-12.2 11.6H40.4C33.6 137.6 28 132.6 28 126z" />
      <path class="art-folder-line" d="M44 104h38M52 118h24" />
    </g>
    <g class="art-spark">
      <path d="M232 44l5 11 11 5-11 5-5 11-5-11-11-5 11-5z" />
      <circle cx="258" cy="102" r="4" />
      <circle cx="64" cy="40" r="3.5" />
      <path d="M246 130l3.5 3.5M252 126l-3.5 3.5" />
    </g>
    <g class="art-spark art-spark-late">
      <path d="M28 150c6-8 12-8 18 0M242 66c5-6 10-6 15 0" />
    </g>
  </svg>
</template>

<style scoped>
.empty-art {
  width: min(300px, 100%);
  height: auto;
  display: block;
  overflow: visible;
}

.art-shadow {
  fill: var(--surface-2);
  opacity: 0.9;
  animation: art-fade 0.7s var(--ease-smooth) both;
}

.art-sheet rect {
  fill: var(--surface);
  stroke: var(--surface-border);
  stroke-width: 2;
}

.art-sheet-back rect:not(:first-child) {
  fill: var(--surface-2);
  stroke: none;
}

.art-sheet-front rect:not(:first-child) {
  fill: var(--accent-soft);
  stroke: none;
}

.art-sheet-back {
  animation: art-rise 0.8s var(--ease-spring) 0.05s both;
}

.art-sheet-front {
  animation: art-rise 0.85s var(--ease-spring) 0.16s both;
}

.art-folder path {
  fill: var(--accent-soft);
  stroke: var(--accent-ring);
  stroke-width: 2;
  stroke-linejoin: round;
}

.art-folder .art-folder-line {
  fill: none;
  stroke: var(--accent);
  stroke-width: 3;
  stroke-linecap: round;
  opacity: 0.55;
}

.art-folder {
  animation: art-rise 0.9s var(--ease-spring) 0.26s both;
}

.art-spark path,
.art-spark circle {
  fill: var(--accent);
  opacity: 0.4;
}

.art-spark path:last-child {
  fill: none;
  stroke: var(--accent);
  stroke-width: 2;
  stroke-linecap: round;
  opacity: 0.5;
}

.art-spark {
  animation: art-pop 0.7s var(--ease-spring) 0.4s both;
}

.art-spark-late {
  animation-delay: 0.55s;
}

.art-spark-late path {
  fill: none;
  stroke: var(--accent-ring);
  stroke-width: 2.4;
  stroke-linecap: round;
  opacity: 0.75;
}

@keyframes art-rise {
  from {
    opacity: 0;
    transform: translateY(14px) scale(0.97);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

@keyframes art-pop {
  from {
    opacity: 0;
    transform: scale(0.6);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}

@keyframes art-fade {
  from {
    opacity: 0;
  }
  to {
    opacity: 0.9;
  }
}

@media (prefers-reduced-motion: reduce) {
  .empty-art * {
    animation: none !important;
  }
}
</style>
