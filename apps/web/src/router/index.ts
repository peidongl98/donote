import {
  createRouter,
  createWebHashHistory,
  createWebHistory,
  type RouteRecordRaw,
} from 'vue-router';
import { useWebdavStore } from '@/stores/webdav';
import { installBackBridge } from '@/mobile/back';

declare module 'vue-router' {
  interface RouteMeta {
    requiresAuth?: boolean;
    guestOnly?: boolean;
  }
}

const routes: RouteRecordRaw[] = [
  {
    path: '/login',
    name: 'login',
    component: () => import('@/views/LoginView.vue'),
    meta: { guestOnly: true, mFull: true },
  },

  /*
   * 移动端路由。
   *
   * 独立的路径前缀（/m）而不是把桌面页面做成响应式：两套导航模型差别太大
   * （侧栏常驻 vs 底部 Tab，居中弹窗 vs 底部抽屉），塞进同一个组件只会互相牵制。
   * 详情与编辑用 mFull 标记：进这两类页面时底部 Tab 整条消失。
   */
  {
    path: '/m',
    name: 'm-notes',
    component: () => import('@/mobile/MList.vue'),
    meta: { requiresAuth: true, mTab: 'notes' },
  },
  {
    path: '/m/search',
    name: 'm-search',
    component: () => import('@/mobile/MSearch.vue'),
    meta: { requiresAuth: true, mTab: 'search' },
  },
  {
    path: '/m/folders',
    name: 'm-folders',
    component: () => import('@/mobile/MFolders.vue'),
    meta: { requiresAuth: true, mTab: 'folders' },
  },
  {
    path: '/m/me',
    name: 'm-me',
    component: () => import('@/mobile/MMe.vue'),
    meta: { requiresAuth: true, mTab: 'me' },
  },
  {
    path: '/m/trash',
    name: 'm-trash',
    component: () => import('@/mobile/MTrash.vue'),
    meta: { requiresAuth: true, mFull: true },
  },
  {
    path: '/m/note/:id',
    name: 'm-note',
    component: () => import('@/mobile/MNote.vue'),
    meta: { requiresAuth: true, mFull: true },
  },
  {
    path: '/m/edit/:id',
    name: 'm-edit',
    component: () => import('@/mobile/MEdit.vue'),
    meta: { requiresAuth: true, mFull: true },
  },

  /*
   * 桌面端路由。
   *
   * `__MOBILE__` 是编译期常量：移动端构建里这个分支整段消失，连带里面的
   * 动态 import 也不会被 iife 内联 —— 这就是手机包瘦下来的原因。
   */
  ...(__MOBILE__
    ? []
    : ([
        {
          path: '/',
          name: 'home',
          component: () => import('@/views/HomeView.vue'),
          meta: { requiresAuth: true },
        },
        {
          path: '/notes/:id',
          name: 'note',
          component: () => import('@/views/NoteEditView.vue'),
          meta: { requiresAuth: true },
        },
        {
          path: '/folders',
          name: 'folders',
          component: () => import('@/views/FoldersView.vue'),
          meta: { requiresAuth: true },
        },
        {
          path: '/folders/:id',
          name: 'folder',
          component: () => import('@/views/FolderDetailView.vue'),
          meta: { requiresAuth: true },
        },
        {
          path: '/trash',
          name: 'trash',
          component: () => import('@/views/TrashView.vue'),
          meta: { requiresAuth: true },
        },
        {
          path: '/settings',
          name: 'settings',
          component: () => import('@/views/SettingsView.vue'),
          meta: { requiresAuth: true },
        },
      ] as RouteRecordRaw[])),

  { path: '/:pathMatch(.*)*', redirect: () => (__MOBILE__ ? '/m' : '/') },
];

/** 这台设备该用哪套界面：移动端构建、手机壳、或窗口本来就窄 */
export function useMobileUi(): boolean {
  if (__MOBILE__) return true;
  if (typeof window === 'undefined') return false;
  if (window.innerWidth <= 560) return true;
  return false;
}

/** 桌面路径 → 移动端等价路径；不是桌面路径就返回 null */
function mobilePathOf(path: string): string | null {
  if (path === '/') return '/m';
  if (path === '/folders') return '/m/folders';
  if (path === '/trash') return '/m/trash';
  if (path === '/settings') return '/m/me';
  const note = /^\/notes\/(.+)$/.exec(path);
  if (note) return `/m/note/${note[1]}`;
  if (/^\/folders\/.+$/.test(path)) return '/m/folders';
  return null;
}

/**
 * 鸿蒙壳里页面是 resource://rawfile/www/index.html，不是 http(s)。
 * 这种协议下 history.pushState 改不出可用的路径，刷新/回退就会丢页面；
 * 换成 hash 模式，路由全在 # 后面，文档 URL 不变，资源相对路径也不会跟着移位。
 */
const isRawfileShell = typeof location !== 'undefined' && location.protocol === 'resource:';

export const router = createRouter({
  history: isRawfileShell ? createWebHashHistory() : createWebHistory(),
  routes,
  scrollBehavior: () => ({ top: 0 }),
});

/**
 * 把「现在停在根级 Tab 页没有」告诉鸿蒙壳。
 *
 * 根级（笔记/文件夹/搜索/我的）侧滑按系统规范退到桌面；其余页面侧滑一律
 * 回上一页，由 mobile/back.ts 统一处理，原生不再自己判断历史栈。
 * DoNoteNative 只在鸿蒙壳里存在，浏览器和 Tauri 下是 undefined。
 */
router.afterEach((to) => {
  const native = (window as unknown as { DoNoteNative?: { setRootPage?: (root: boolean) => void } })
    .DoNoteNative;
  native?.setRootPage?.(!!to.meta.mTab);
});

installBackBridge(router);

router.beforeEach((to) => {
  const webdav = useWebdavStore();
  const mobile = useMobileUi();

  if (to.meta.requiresAuth && !webdav.isConnected) {
    return { name: 'login', query: { redirect: to.fullPath } };
  }
  if (to.meta.guestOnly && webdav.isConnected) {
    // 连上之后按设备回各自首页：手机上回 /m，桌面回 /
    return mobile ? { name: 'm-notes' } : { name: 'home' };
  }
  // 手机上撞到桌面路径（旧书签、external link、壳里残留的地址）就地换到移动版
  if (mobile && !__MOBILE__) {
    const mapped = mobilePathOf(to.path);
    if (mapped) return { path: mapped, query: to.query };
  }
  return true;
});
