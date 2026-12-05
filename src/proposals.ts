import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { Clock } from "./clock.ts";
import { scopedPath } from "./paths.ts";
import { META_DIR, atomicWrite, readFileIfExists } from "./vault.ts";

import type { MetaTarget, ProposalView, ReviewInfo, MetaSaveInput, ProposalResolveInput } from "./contract.ts";
export type { MetaTarget, ProposalView } from "./contract.ts";

const PROPOSALS_DIR = "proposals";
const ARCHIVED_SUBDIR = "archived";
const PROPOSAL_NAME_RE = /^[a-zA-Z0-9._\u4e00-\u9fff-]+\.md$/;

const TARGET_FILES: Record<MetaTarget, string> = {
  runbook: "runbook.md",
  memory: "memory.md",
};

export function isMetaTarget(value: string): value is MetaTarget {
  return value === "runbook" || value === "memory";
}

function targetPath(vault: string, target: MetaTarget): string {
  return scopedPath(vault, join(vault, META_DIR, TARGET_FILES[target]));
}

function proposalPath(vault: string, name: string): string {
  if (!PROPOSAL_NAME_RE.test(name) || name.startsWith(".")) {
    throw new Error(`提案文件名不合法：${name}`);
  }
  return scopedPath(vault, join(vault, META_DIR, PROPOSALS_DIR, name));
}

function inferTarget(name: string, content: string): MetaTarget | undefined {
  const sample = `${name}\n${content.slice(0, 800)}`.toLowerCase();
  const hasRunbook = sample.includes("runbook");
  const hasMemory = sample.includes("memory");
  if (hasRunbook && !hasMemory) return "runbook";
  if (hasMemory && !hasRunbook) return "memory";
  return undefined;
}

function extractTitle(name: string, content: string): string {
  const heading = content.split("\n").find((line) => /^#\s+/.test(line.trim()));
  return heading ? heading.trim().replace(/^#\s+/, "").trim() : name.replace(/\.md$/, "");
}

/** 列出 90-Meta/proposals/ 下待人审阅的提案（忽略隐藏文件、子目录与非普通文件）。 */
export function listProposals(vault: string, clock: Clock): ProposalView[] {
  const dir = join(vault, META_DIR, PROPOSALS_DIR);
  if (!existsSync(dir)) return [];
  const root = scopedPath(vault, vault);
  const safeDir = scopedPath(vault, dir);
  const out: ProposalView[] = [];
  for (const entry of readdirSync(safeDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || !entry.name.endsWith(".md") || !PROPOSAL_NAME_RE.test(entry.name)) continue;
    if (entry.isDirectory() || entry.isSymbolicLink()) continue;
    const abs = scopedPath(root, join(safeDir, entry.name));
    const stat = lstatSync(abs);
    if (!stat.isFile() || stat.nlink !== 1) continue;
    const content = readFileSync(abs, "utf8");
    out.push({
      name: entry.name,
      title: extractTitle(entry.name, content),
      updatedAt: clock.stamp(stat.mtime),
      target: inferTarget(entry.name, content),
      content,
    });
  }
  return out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.name.localeCompare(b.name)));
}

export function readMetaDoc(vault: string, target: MetaTarget): string {
  const path = targetPath(vault, target);
  if (existsSync(path)) {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("规则文档必须是独立普通文件");
  }
  return readFileIfExists(path) ?? "";
}

/** 仅由人经客户端调用：原子写入 runbook.md 或 memory.md。 */
export function saveMetaDoc(vault: string, target: MetaTarget, content: string): string {
  const path = targetPath(vault, target);
  if (existsSync(path)) {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("规则文档必须是独立普通文件");
  }
  atomicWrite(path, content);
  return path;
}

/**
 * 人工审阅并处理一条提案：
 * - apply：先原子写入目标文档（runbook / memory），再把提案归档到 proposals/archived/；
 * - dismiss：直接把提案归档到 proposals/archived/，保留历史记录。
 */
export function resolveProposal(
  vault: string,
  name: string,
  opts: { action: "apply" | "dismiss"; target?: MetaTarget; content?: string },
): { archivedPath: string; targetPath?: string } {
  const src = proposalPath(vault, name);
  if (!existsSync(src)) throw new Error(`找不到提案 ${name}`);
  const stat = lstatSync(src);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(`提案不是普通文件：${name}`);

  // 先确认归档目录可用，再改变目标文档；两个文件操作仍不是事务。
  const root = scopedPath(vault, vault);
  const archiveDir = scopedPath(vault, join(vault, META_DIR, PROPOSALS_DIR, ARCHIVED_SUBDIR));
  mkdirSync(archiveDir, { recursive: true });
  let dest = scopedPath(root, join(archiveDir, name));
  if (existsSync(dest)) {
    dest = scopedPath(root, join(archiveDir, `${name.replace(/\.md$/, "")}-${crypto.randomUUID()}.md`));
  }
  let writtenTarget: string | undefined;
  if (opts.action === "apply") {
    if (!opts.target || !isMetaTarget(opts.target)) throw new Error("应用提案必须指定目标文档（runbook 或 memory）");
    if (typeof opts.content !== "string" || !opts.content.trim()) throw new Error("应用后的文档内容不能为空");
    writtenTarget = saveMetaDoc(vault, opts.target, opts.content);
  }

  renameSync(src, dest);
  return { archivedPath: dest, ...(writtenTarget ? { targetPath: writtenTarget } : {}) };
}

function revision(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

export class ReviewConflictError extends Error {
  constructor() { super("文档或提案已变更，请重新读取并核对后再提交"); }
}

export function readReview(vault: string, clock: Clock): ReviewInfo {
  const proposals = listProposals(vault, clock);
  const runbook = readMetaDoc(vault, "runbook");
  const memory = readMetaDoc(vault, "memory");
  return { proposals, runbook, memory, revisions: { runbook: revision(runbook), memory: revision(memory) },
    proposalRevisions: Object.fromEntries(proposals.map(p => [p.name, revision(p.content)])) };
}

function checkDocument(vault: string, input: MetaSaveInput): void {
  if (revision(readMetaDoc(vault, input.target)) !== input.revision) throw new ReviewConflictError();
}

export function saveReviewedMeta(vault: string, input: MetaSaveInput): string {
  checkDocument(vault, input);
  return saveMetaDoc(vault, input.target, input.content);
}

export function resolveReviewedProposal(vault: string, input: ProposalResolveInput) {
  const path = proposalPath(vault, input.name);
  if (!existsSync(path)) throw new ReviewConflictError();
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("提案必须是独立普通文件");
  if (revision(readFileSync(path, "utf8")) !== input.revision) throw new ReviewConflictError();
  if (input.action === "apply") {
    checkDocument(vault, input.document);
    return resolveProposal(vault, input.name, { action: "apply", target: input.document.target, content: input.document.content });
  }
  return resolveProposal(vault, input.name, { action: "dismiss" });
}
