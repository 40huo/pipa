// 纯本地零依赖 MCP 工具按需检索（BM25 + 关键词匹配）与前缀稳定目录摘要
import type { McpToolBinding } from "./spi.ts";

export const DEFAULT_MCP_TOOL_SEARCH_THRESHOLD = 10;
export const DEFAULT_MCP_TOOL_SEARCH_LIMIT = 5;
export const MAX_MCP_TOOL_SEARCH_LIMIT = 10;

export interface McpToolSearchMatch {
  binding: McpToolBinding;
  score: number;
}

export function resolveMcpToolSearchThreshold(threshold?: number): number {
  if (typeof threshold === "number" && Number.isFinite(threshold) && threshold >= 0) {
    return Math.floor(threshold);
  }
  return DEFAULT_MCP_TOOL_SEARCH_THRESHOLD;
}

export function shouldEnableMcpToolSearch(toolCount: number, threshold?: number): boolean {
  return toolCount > resolveMcpToolSearchThreshold(threshold);
}

/**
 * 面向工具名、Server 名与中英文描述的轻量分词器：
 * - 拆分 camelCase / snake_case / kebab-case / mcp__server__tool
 * - 为连续中文片段生成单字与双字词元，支持中文关键词检索
 */
export function tokenizeSearchText(text: string): string[] {
  if (!text) return [];
  const tokens: string[] = [];
  const lower = text.toLowerCase();

  // 保留完整标识符碎片（如 create_invoice / mcp__github__list_issues）
  for (const raw of lower.match(/[a-z0-9][a-z0-9_.-]{1,127}/g) ?? []) {
    if (raw.includes("_") || raw.includes("-") || raw.includes(".")) {
      tokens.push(raw);
    }
  }

  // camelCase 拆分后再按非字母数字切分
  const splitCamel = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  for (const word of splitCamel.match(/[a-z0-9]+/g) ?? []) {
    if (word.length > 0) tokens.push(word);
  }

  // 中日韩统一表意文字：unigram + bigram
  for (const run of text.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let i = 0; i < run.length; i++) {
      tokens.push(run[i]!);
      if (i + 1 < run.length) {
        tokens.push(run.slice(i, i + 2));
      }
    }
  }

  return tokens;
}

function termFrequencies(tokens: readonly string[]): Map<string, number> {
  const tf = new Map<string, number>();
  for (const token of tokens) {
    tf.set(token, (tf.get(token) ?? 0) + 1);
  }
  return tf;
}

interface IndexedBinding {
  binding: McpToolBinding;
  nameLower: string;
  toolLower: string;
  serverSlugLower: string;
  serverNameLower: string;
  descLower: string;
  weightedTf: Map<string, number>;
  docLen: number;
}

const BM25_K1 = 1.5;
const BM25_B = 0.75;

function inferServerSlug(binding: McpToolBinding): string {
  if (binding.serverSlug?.trim()) return binding.serverSlug.trim();
  const match = /^mcp__([^_]+(?:_[^_]+)*)__/.exec(binding.name);
  return match?.[1] ?? binding.serverId;
}

/**
 * 纯本地零依赖 BM25 + 精确/子串加权检索，按工具名、Server 名与描述返回最相关的 Top-K MCP 工具。
 */
export function searchMcpTools(
  bindings: readonly McpToolBinding[],
  query: string,
  limit?: number,
): McpToolSearchMatch[] {
  const trimmed = query.trim();
  if (!trimmed || bindings.length === 0) return [];

  const maxResults = Math.min(
    MAX_MCP_TOOL_SEARCH_LIMIT,
    Math.max(
      1,
      typeof limit === "number" && Number.isFinite(limit)
        ? Math.floor(limit)
        : DEFAULT_MCP_TOOL_SEARCH_LIMIT,
    ),
  );

  const queryLower = trimmed.toLowerCase();
  const queryTokens = [...new Set(tokenizeSearchText(trimmed))];

  const docs: IndexedBinding[] = bindings.map((binding) => {
    const serverSlug = inferServerSlug(binding);
    const serverName = binding.serverName ?? "";
    const description = binding.description ?? "";

    const nameTf = termFrequencies(tokenizeSearchText(`${binding.tool} ${binding.name}`));
    const serverTf = termFrequencies(tokenizeSearchText(`${serverSlug} ${serverName}`));
    const descTf = termFrequencies(tokenizeSearchText(description));

    const weightedTf = new Map<string, number>();
    const addWeighted = (src: Map<string, number>, weight: number) => {
      for (const [term, count] of src) {
        weightedTf.set(term, (weightedTf.get(term) ?? 0) + count * weight);
      }
    };
    addWeighted(nameTf, 3.0);
    addWeighted(serverTf, 2.0);
    addWeighted(descTf, 1.0);

    let docLen = 0;
    for (const v of weightedTf.values()) docLen += v;

    return {
      binding,
      nameLower: binding.name.toLowerCase(),
      toolLower: binding.tool.toLowerCase(),
      serverSlugLower: serverSlug.toLowerCase(),
      serverNameLower: serverName.toLowerCase(),
      descLower: description.toLowerCase(),
      weightedTf,
      docLen: Math.max(docLen, 1),
    };
  });

  const N = docs.length;
  const avgDocLen = docs.reduce((acc, d) => acc + d.docLen, 0) / Math.max(N, 1);

  const df = new Map<string, number>();
  for (const term of queryTokens) {
    let count = 0;
    for (const doc of docs) {
      if (doc.weightedTf.has(term)) count++;
    }
    if (count > 0) df.set(term, count);
  }

  const scored: McpToolSearchMatch[] = [];
  for (const doc of docs) {
    let score = 0;
    for (const term of queryTokens) {
      const tf = doc.weightedTf.get(term);
      if (!tf) continue;
      const docFreq = df.get(term) ?? 1;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (doc.docLen / avgDocLen));
      score += idf * ((tf * (BM25_K1 + 1)) / denom);
    }

    // 精确/子串命中加权，确保已知工具名或 Server 名时稳定排在首位
    if (doc.nameLower === queryLower || doc.toolLower === queryLower) {
      score += 12;
    } else if (doc.toolLower.includes(queryLower) || doc.nameLower.includes(queryLower)) {
      score += 4.5;
    } else if (
      doc.serverSlugLower === queryLower ||
      (doc.serverNameLower && doc.serverNameLower.includes(queryLower))
    ) {
      score += 2.5;
    } else if (doc.descLower && doc.descLower.includes(queryLower)) {
      score += 1.5;
    }

    if (score > 0) {
      scored.push({ binding: doc.binding, score: Number(score.toFixed(6)) });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.binding.name.localeCompare(b.binding.name);
  });

  return scored.slice(0, maxResults);
}

/**
 * 为启用了按需检索的角色生成固定位置、字节稳定的精简 MCP 工具目录摘要。
 * 按 serverSlug 排序汇总，不把全部外部 MCP 工具完整列表与 Schema 灌入首轮系统提示词。
 */
export function formatMcpCatalogSummary(bindings: readonly McpToolBinding[]): string {
  const byServer = new Map<
    string,
    { slug: string; name: string; count: number; gatedCount: number }
  >();
  for (const b of bindings) {
    const slug = inferServerSlug(b);
    const existing = byServer.get(slug);
    if (existing) {
      existing.count += 1;
      if (b.requireGate) existing.gatedCount += 1;
    } else {
      byServer.set(slug, {
        slug,
        name: b.serverName?.trim() || slug,
        count: 1,
        gatedCount: b.requireGate ? 1 : 0,
      });
    }
  }

  const servers = [...byServer.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  const header = `外部 MCP 工具目录（共 ${bindings.length} 个，已启用按需检索；先调用 tool_search({ query, limit? }) 检索并激活所需工具，再调用返回的 mcp__<server>__<tool>）：`;
  const lines = servers.map((s) => {
    const label = s.name !== s.slug ? `${s.slug}（${s.name}）` : s.slug;
    const gateNote = s.gatedCount > 0 ? `，其中 ${s.gatedCount} 个需审批` : "";
    return `- ${label}：${s.count} 个工具${gateNote}`;
  });
  return [header, ...lines].join("\n");
}

export function formatMcpSearchResults(
  matches: readonly McpToolSearchMatch[],
  totalCount: number,
): string {
  if (matches.length === 0) {
    return `未在当前角色绑定的 ${totalCount} 个外部 MCP 工具中检索到匹配项，请换用更简短的工具名、Server 名或功能关键词重试。`;
  }
  const lines = [
    `已检索并激活 ${matches.length} 个外部 MCP 工具（共 ${totalCount} 个可用；下一轮可直接调用，参数对象放入 args）：`,
  ];
  for (const { binding } of matches) {
    const serverSlug = inferServerSlug(binding);
    const serverLabel =
      binding.serverName && binding.serverName !== serverSlug
        ? `${serverSlug}/${binding.serverName}`
        : serverSlug;
    const gateLabel = binding.requireGate ? "；需人工审批" : "";
    const desc = binding.description?.trim() ? ` — ${binding.description.trim()}` : "";
    lines.push(`- ${binding.name}（Server: ${serverLabel}，工具: ${binding.tool}${gateLabel}）${desc}`);
  }
  return lines.join("\n");
}
