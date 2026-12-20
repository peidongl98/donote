/**
 * 图片灯箱状态（0.4.29）：正文图片点击 → 全屏遮罩，缩放 / 左右切换。
 * 模块级单例；ImageLightbox 挂在编辑页里即可。
 */
import { reactive } from 'vue';

export const lightboxState = reactive({
  open: false,
  images: [] as string[],
  index: 0,
});

export function openImageLightbox(images: string[], index = 0): void {
  const list = images.filter(Boolean);
  if (!list.length) return;
  lightboxState.images = list;
  lightboxState.index = Math.max(0, Math.min(index, list.length - 1));
  lightboxState.open = true;
}

export function closeImageLightbox(): void {
  lightboxState.open = false;
}

export function stepImageLightbox(delta: number): void {
  const count = lightboxState.images.length;
  if (!count) return;
  lightboxState.index = (lightboxState.index + delta + count) % count;
}
