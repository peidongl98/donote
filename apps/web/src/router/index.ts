import {
  createRouter,
  createWebHashHistory,
  createWebHistory,
  type RouteRecordRaw,
} from 'vue-router';
import { useWebdavStore } from '@/stores/webdav';
import { installBackBridge, syncRouteBackState } from '@/mobile/back';

declare module 'vue-router' {
  interface RouteMeta {
    requiresAuth?: boolean;
    guestOnly?: boolean;
    /** 移动端底部 Tab 的 key（根级 Tab 页才有） */
    mTab?: string;
    /** 移动端全屏页（阅读 / 编辑 / 回收站）：不显示底部 Tab 栏 */
    mFull?: boolean;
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

/**
 * 这台设备该用哪套界面。
 *
 * 只看构建期常量，不看窗口宽度 —— 桌面壳最小 880px，本来就不可能窄到手机尺寸；
 * 以前那条 `innerWidth <= 560` 只在浏览器里缩窗口时命中，命中了还会把桌面窗口
 * 换成移动壳（侧栏消失、Tab 栏冒出来），属于同一件事的第二套判断。删掉。
 */
export function useMobileUi(): boolean {
  return __MOBILE__;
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
 * 换页时把「现在能不能返回」同步给壳与边缘侧滑手势（见 mobile/back.ts）。
 *
 * 根级 Tab 页（笔记 / 文件夹 / 搜索 / 我的）默认退到桌面；全屏页、嵌套文件夹、
 * 开着抽屉时由网页自己退。鸿蒙壳的 onBackPress 与安卓壳的返回回调都按这里给的状态分流。
 */
router.afterEach((to) => {
  syncRouteBackState(to.meta, typeof to.name === 'string' ? to.name : undefined);
});

installBackBridge(router);

router.beforeEach((to) => {
  const webdav = useWebdavStore();

  if (to.meta.requiresAuth && !webdav.isConnected) {
    return { name: 'login', query: { redirect: to.fullPath } };
  }
  if (to.meta.guestOnly && webdav.isConnected) {
    // 连上之后按设备回各自首页：手机上回 /m，桌面回 /
    return __MOBILE__ ? { name: 'm-notes' } : { name: 'home' };
  }
  return true;
});
