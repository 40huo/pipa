import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { FailureReason, TokenUsage } from "./state.ts";
import { atomicWrite, readFileIfExists } from "./vault.ts";

/**
 * Worker 终态报告的落盘与补送。从 Worker 结束到 Router 收到这条汇报之间，
 * 进程可能死在任何一步：先原子地写进 outbox，Router 收到（wake 已递交）才删。
 * 重启或 Router 重开后由内核冲刷，消息注明是补送。
 */
export interface OutboxEntry {
  assignmentId: string;
  taskId: string;
  outcome: "done" | "failed";
  reason?: string;
  failureReason?: FailureReason;
  lastText?: string;
  usage?: TokenUsage;
  endedAt: string;
}

const outboxDir = (home: string) => join(home, "outbox");

export function writeOutboxEntry(home: string, entry: OutboxEntry): void {
  atomicWrite(join(outboxDir(home), `${entry.assignmentId}.json`), JSON.stringify(entry, null, 1));
}

export function listOutboxEntries(home: string): OutboxEntry[] {
  const dir = outboxDir(home);
  if (!existsSync(dir)) return [];
  const out: OutboxEntry[] = [];
  for (const name of readdirSync(dir).sort()) {
    // 崩溃残留的临时文件（写入与 rename 之间死掉的）顺手清掉。
    if (name.includes(".tmp-")) {
      rmSync(join(dir, name), { force: true });
      continue;
    }
    if (!name.endsWith(".json")) continue;
    const raw = readFileIfExists(join(dir, name));
    if (!raw) continue;
    try {
      out.push(JSON.parse(raw) as OutboxEntry);
    } catch {
      // 解析不了的条目留着只会反复失败；删掉，反正终态已经写进任务笔记。
      rmSync(join(dir, name), { force: true });
    }
  }
  return out;
}

export function removeOutboxEntry(home: string, assignmentId: string): void {
  rmSync(join(outboxDir(home), `${assignmentId}.json`), { force: true });
}
