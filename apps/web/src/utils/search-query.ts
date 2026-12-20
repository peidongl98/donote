/**
 * 搜索语法（0.4.29）：`tag:xxx` 与 `in:title|body|tag|all`。
 * 非法 token（空值 / 未知范围）原样当普通搜索词。
 */
export type SearchScope = 'all' | 'title' | 'body' | 'tag';

export interface ParsedSearchQuery {
  /** 去掉语法 token 后剩下的普通关键词（用于搜索与高亮） */
  text: string;
  /** 需要同时命中的标签（全部命中） */
  tags: string[];
  /** `in:` 指定的范围；未写或非法时为 all */
  scope: SearchScope;
  /** 原始输入是否包含任何有效语法 token */
  hasSyntax: boolean;
}

const SCOPES: SearchScope[] = ['all', 'title', 'body', 'tag'];

export function parseSearchQuery(raw: string): ParsedSearchQuery {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  const tags: string[] = [];
  const words: string[] = [];
  let scope: SearchScope = 'all';
  let hasSyntax = false;

  for (const token of tokens) {
    const tagMatch = /^tag:(.*)$/i.exec(token);
    if (tagMatch) {
      const value = tagMatch[1].trim().replace(/^#+/, '');
      if (value) {
        tags.push(value);
        hasSyntax = true;
        continue;
      }
      words.push(token);
      continue;
    }
    const inMatch = /^in:(.*)$/i.exec(token);
    if (inMatch) {
      const value = inMatch[1].trim().toLowerCase() as SearchScope;
      if (SCOPES.includes(value)) {
        scope = value;
        hasSyntax = true;
        continue;
      }
      words.push(token);
      continue;
    }
    words.push(token);
  }

  return { text: words.join(' '), tags, scope, hasSyntax };
}

/** 把 query 里的 `in:xxx` 片段去掉（用户点筛选 chip 时，让 chip 接管范围） */
export function stripScopeToken(raw: string): string {
  return raw
    .trim()
    .split(/\s+/)
    .filter((token) => !/^in:/i.test(token) || !SCOPES.includes(token.slice(3).toLowerCase() as SearchScope))
    .join(' ');
}

/** 去掉所有语法 token（最近搜索展示 / 判断是否为空查询） */
export function stripAllTokens(raw: string): string {
  const parsed = parseSearchQuery(raw);
  return parsed.text;
}
