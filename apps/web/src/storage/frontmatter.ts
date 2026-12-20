/**
 * 极简 frontmatter：只认 `key: value` 与 `tags: [a, b]` 两种写法，不引 YAML 依赖。
 * 文件本身就是笔记 —— 用户在自己的网盘里打开也能一眼读懂。
 */

export interface NoteMeta {
  /**
   * 隐藏的唯一 id：和文件名、标题无关，改名 / 搬家 / 进回收站再恢复都不变。
   * 旧笔记没有这个字段时，首次读入或写入时补一个（见 notes.ts）。
   */
  id?: string;
  title: string;
  created: number;
  updated: number;
  tags: string[];
  /** 仅回收站里的文件才有：原来的相对路径 */
  deleted_from?: string;
  /** 仅回收站里的文件才有：删除时间 */
  deleted_at?: number;
}

export interface ParsedNote extends NoteMeta {
  body: string;
}

const DELIM = '---';

/** 标题一律用 JSON 字符串写，避免冒号、井号、前后空格把解析搞坏 */
function quote(value: string): string {
  return JSON.stringify(value);
}

function unquote(value: string): string {
  const text = value.trim();
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    try {
      return String(JSON.parse(text));
    } catch {
      return text.slice(1, -1);
    }
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1);
  }
  return text;
}

/**
 * 新笔记的隐藏 id：UUIDv7（RFC 9562）。
 * 前 48 位是毫秒时间戳（同一毫秒内按生成顺序近似排序），其余 74 位为随机数，
 * 多端离线各自生成不依赖服务端计数器也不会撞；版本位 0111、变体位 10。
 */
export function newNoteId(): string {
  const bytes = new Uint8Array(16);
  let t = Date.now();
  for (let i = 5; i >= 0; i -= 1) {
    bytes[i] = t % 256;
    t = Math.floor(t / 256);
  }
  const cryptoApi = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (cryptoApi?.getRandomValues) {
    const rest = new Uint8Array(10);
    cryptoApi.getRandomValues(rest);
    bytes.set(rest, 6);
  } else {
    for (let i = 6; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function parseTags(value: string): string[] {
  const text = value.trim().replace(/^\[/, '').replace(/\]$/, '');
  if (!text) return [];
  return text
    .split(',')
    .map((tag) => unquote(tag))
    .filter(Boolean);
}

function toTime(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * 解析一篇笔记。
 * 没有 frontmatter（用户自己手写的 .md）时，正文原样保留，标题回退到文件名。
 */
export function parseNote(raw: string, fallbackTitle: string, fallbackTime: number): ParsedNote {
  const lines = raw.split(/\r?\n/);
  const fields = new Map<string, string>();
  let body = raw;

  if (lines[0]?.trim() === DELIM) {
    const end = lines.findIndex((line, index) => index > 0 && line.trim() === DELIM);
    if (end > 0) {
      for (const line of lines.slice(1, end)) {
        const at = line.indexOf(':');
        if (at <= 0) continue;
        fields.set(line.slice(0, at).trim(), line.slice(at + 1).trim());
      }
      body = lines.slice(end + 1).join('\n');
    }
  }

  const deletedFrom = fields.get('deleted_from');
  const deletedAt = fields.get('deleted_at');
  const noteId = fields.get('id');

  return {
    id: noteId ? unquote(noteId) : undefined,
    title: fields.has('title') ? unquote(fields.get('title') as string) : fallbackTitle,
    created: toTime(fields.get('created'), fallbackTime),
    updated: toTime(fields.get('updated'), fallbackTime),
    tags: fields.has('tags') ? parseTags(fields.get('tags') as string) : [],
    deleted_from: deletedFrom ? unquote(deletedFrom) : undefined,
    deleted_at: deletedAt ? toTime(deletedAt, 0) || undefined : undefined,
    body,
  };
}

export function serializeNote(meta: NoteMeta, body: string): string {
  const lines = [DELIM, `title: ${quote(meta.title)}`];
  if (meta.id) lines.push(`id: ${quote(meta.id)}`);
  lines.push(
    `created: ${meta.created}`,
    `updated: ${meta.updated}`,
    `tags: [${meta.tags.map(quote).join(', ')}]`,
  );
  if (meta.deleted_from) lines.push(`deleted_from: ${quote(meta.deleted_from)}`);
  if (meta.deleted_at) lines.push(`deleted_at: ${meta.deleted_at}`);
  lines.push(DELIM);
  return `${lines.join('\n')}\n${body}`;
}

/**
 * 列表里展示的摘要：跳过空行，截到 240 字。
 *
 * 顺手把 `\[\[` / `\]\]` 还原成 `[[` / `]]` —— 序列化器会把方括号转义（见
 * `notes.ts` 的 `WIKILINK_RE`），摘要只是给人看的，带着一堆反斜杠很脏。
 * **只影响展示**：摘要是从正文派生出来的缓存，从不写回文件。
 */
export function excerptOf(body: string): string {
  const text = body
    .replace(/\\\[\\\[/g, '[[')
    .replace(/\\\]\\\]/g, ']]')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 240 ? text.slice(0, 240) : text;
}
