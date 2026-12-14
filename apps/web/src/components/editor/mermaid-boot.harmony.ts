/**
 * mermaid 本体的取用入口（鸿蒙壳专用，构建时替换 mermaid-boot.ts）。
 *
 * 鸿蒙的页面从 rawfile 加载，origin 是 null，`<script type="module">` 与动态 import 的
 * 取指都要过 CORS，而 resource:// 不在白名单里 —— 所以构建被压成 iife 单文件，
 * mermaid（5.3MB）被一起内联进首屏。
 *
 * 这里改成：**预先放一份 mermaid 的经典脚本在 rawfile 里，需要时才注入 <script>**。
 * 经典脚本不做 CORS 检查，注入方式与页面自己那条主脚本完全一样，实测可用。
 * 首屏包因此从 6.6MB 降到 1.3MB 上下；不点流程图的用户一个字节都不用付。
 */
export type MermaidApi = {
  initialize: (config: Record<string, unknown>) => void;
  render: (id: string, code: string) => Promise<{ svg: string }>;
};

/**
 * mermaid.min.js 是 esbuild 打包出来的，导出的名字形如 `__esbuild_esm_mermaid_nm`。
 * 名字不用猜：脚本跑完之后到 window 上按「有 mermaid 命名空间」找一次即可。
 */
function pickApi(): MermaidApi | null {
  const w = window as unknown as Record<string, unknown>;
  for (const key of Object.keys(w)) {
    const ns = w[key] as Record<string, unknown> | null;
    if (!ns || typeof ns !== 'object') continue;
    const candidate = (ns.mermaid ?? ns) as Record<string, unknown>;
    if (candidate && typeof candidate.render === 'function') {
      const api = (candidate.default ?? candidate) as MermaidApi;
      if (typeof api.render === 'function') return api;
    }
  }
  return null;
}

let pending: Promise<MermaidApi | null> | null = null;

function inject(): Promise<MermaidApi | null> {
  const hit = pickApi();
  if (hit) return Promise.resolve(hit);

  return new Promise((resolve) => {
    const script = document.createElement('script');
    // 与页面主脚本同目录，相对路径在 resource:// 下同样成立
    script.src = new URL('./assets/mermaid.min.js', document.baseURI).href;
    script.onload = () => resolve(pickApi());
    script.onerror = () => resolve(null);
    document.head.append(script);
  });
}

export async function bootMermaid(): Promise<MermaidApi | null> {
  if (!pending) pending = inject();
  return pending;
}
