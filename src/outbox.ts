import { existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { FailureReason, TokenUsage } from "./state.ts";
import { atomicWrite, readFileIfExists, TASK_ID_RE } from "./vault.ts";

/**
 * Worker 终态报告的落盘与补送。从 Worker 结束到 Router 收到这条汇报之间，
 * 记录先落盘，直到 Router 一轮正常结束才删；失败、重启和重开都能重试。
 * 重放用同一个派工 ID，任务投影不重复累加。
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
  taskRevision?: string;
  /** Worker 提问后挂起等待人工回答：任务置 blocked、释放槽位，不作为待验收唤醒 Router。 */
  waitingForDecision?: string;
  /** 经人工显式授权的 Worker 已直接将任务置为 done，收尾投影保留 done 而非改回 review。 */
  completedByWorker?: boolean;
  /** 新记录缺少修订意味着没启动，不允许据此改任务状态。 */
  version?: 1;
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
      const entry = JSON.parse(raw) as OutboxEntry;
      if (!entry || `${entry.assignmentId}.json` !== name || !TASK_ID_RE.test(entry.taskId) || (entry.outcome !== "done" && entry.outcome !== "failed") || typeof entry.endedAt !== "string") {
        throw new Error("终态记录不合法");
      }
      out.push(entry);
    } catch {
      // 损坏不是已投递；隔离文件，留给人检查而不是删除证据。
      renameSync(join(dir, name), join(dir, `${name}.corrupt`));
    }
  }
  return out;
}

export function removeOutboxEntry(home: string, assignmentId: string): void {
  rmSync(join(outboxDir(home), `${assignmentId}.json`), { force: true });
}
