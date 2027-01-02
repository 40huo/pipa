// Evals 场景共用辅助函数（零网络依赖、隔离临时目录与 SQLite/Git 状态观测）
import { createHash } from "node:crypto";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ActionGateService } from "../src/core/src/index.ts";
import type { UnifiedDB } from "../src/platform/src/index.ts";
import type { TraceData, V35RpcMethods } from "../src/protocol/src/index.ts";
import {
  createScriptedTestModels,
  FAKE_MODEL_REF,
  type RuntimeModelRef,
  type RuntimeModels,
  type ScriptedModelStep,
} from "../src/runtime/src/index.ts";
import { createBunDaemonServer } from "../src/bun-daemon/src/index.ts";
import type { PipaLocalOrchestrator } from "../src/bun-daemon/src/orchestrator.ts";
import type { EvalRunContext, EvalUsageMetrics } from "./types.ts";

export const EVAL_MASTER_SECRET = "pipa-eval-offline-secret";

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export async function runGit(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
      GIT_AUTHOR_NAME: "PiPa Eval",
      GIT_AUTHOR_EMAIL: "eval@example.invalid",
      GIT_COMMITTER_NAME: "PiPa Eval",
      GIT_COMMITTER_EMAIL: "eval@example.invalid",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${code}): ${stderr}`);
  }
  return stdout.trim();
}

export async function initEvalGitRepo(baseDir: string): Promise<{ repoDir: string; baseSha: string }> {
  const repoDir = join(baseDir, "repo");
  await mkdir(repoDir, { recursive: true });
  await runGit(repoDir, ["init", "-b", "main"]);
  await writeFile(join(repoDir, "shared.txt"), "base-line\n");
  await runGit(repoDir, ["add", "shared.txt"]);
  await runGit(repoDir, ["commit", "-m", "init"]);
  const baseSha = await runGit(repoDir, ["rev-parse", "HEAD"]);
  return { repoDir: await realpath(repoDir), baseSha };
}

export function createEvalRpcClient(orch: PipaLocalOrchestrator, secret = EVAL_MASTER_SECRET) {
  const server = createBunDaemonServer(orch, { masterSecret: secret });

  async function call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    clientMutationId: string = crypto.randomUUID(),
  ): Promise<{
    status: number;
    ok: boolean;
    result: T;
    error?: { code: string; message: string };
  }> {
    const res = await server.app.request("/rpc", {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: crypto.randomUUID(),
        method,
        params,
        clientMutationId,
      }),
    });
    const json = (await res.json()) as {
      ok: boolean;
      result: T;
      error?: { code: string; message: string };
    };
    return { status: res.status, ...json };
  }

  async function rpc<K extends keyof V35RpcMethods>(
    method: K,
    params: V35RpcMethods[K]["params"],
    clientMutationId?: string,
  ): Promise<V35RpcMethods[K]["result"]> {
    const res = await call<V35RpcMethods[K]["result"]>(
      method,
      params as unknown as Record<string, unknown>,
      clientMutationId,
    );
    if (!res.ok) {
      throw new Error(`${res.error?.code ?? "RPC_ERROR"}: ${res.error?.message ?? "unknown"}`);
    }
    return res.result;
  }

  return { app: server.app, hub: server.hub, call, rpc };
}

/** 汇总指定线程 execution_traces 中的 usage 步骤，避免手工估算漏计缓存 */
export async function aggregateTraceUsage(
  db: UnifiedDB,
  threadIds: string[],
): Promise<Omit<EvalUsageMetrics, "totalTokens" | "cacheHitRate">> {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let costUsd = 0;

  if (threadIds.length === 0) {
    return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd };
  }

  const rows = await db.query<{ data_json: string }>(
    `SELECT data_json FROM execution_traces
     WHERE kind = 'usage' AND thread_id IN (SELECT value FROM json_each(?))`,
    [JSON.stringify(threadIds)],
  );
  for (const row of rows) {
    const parsed = JSON.parse(row.data_json) as TraceData;
    if (parsed.kind !== "usage") continue;
    inputTokens += parsed.usage.inputTokens ?? 0;
    outputTokens += parsed.usage.outputTokens ?? 0;
    cacheReadTokens += parsed.usage.cacheReadTokens ?? 0;
    cacheWriteTokens += parsed.usage.cacheWriteTokens ?? 0;
    costUsd += parsed.usage.costUsd ?? 0;
  }
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd };
}

/** 读取指定线程的全量 trace 步骤 */
export async function readThreadTraceData(db: UnifiedDB, threadId: string): Promise<TraceData[]> {
  const rows = await db.query<{ data_json: string }>(
    `SELECT data_json FROM execution_traces WHERE thread_id = ? ORDER BY seq`,
    [threadId],
  );
  return rows.map((r) => JSON.parse(r.data_json) as TraceData);
}

/** 等待待审 ActionGate 数量达到预期 */
export async function waitForPendingGates(
  gates: ActionGateService,
  expected: number,
  maxAttempts = 80,
) {
  let pending = await gates.listPending();
  for (let i = 0; i < maxAttempts && pending.length < expected; i++) {
    await Bun.sleep(15);
    pending = await gates.listPending();
  }
  return pending;
}

/** 根据运行模式自动选择真实模型或确定性脚本模型 */
export function resolveEvalModels(
  ctx: EvalRunContext,
  scripted: ScriptedModelStep,
  opts?: Parameters<typeof createScriptedTestModels>[1],
): {
  models: RuntimeModels;
  modelRef: RuntimeModelRef;
  executionKind: "offline_replay" | "live_llm";
} {
  if (ctx.mode === "live" && ctx.liveModels && ctx.liveModelRef) {
    return {
      models: ctx.liveModels,
      modelRef: ctx.liveModelRef,
      executionKind: "live_llm",
    };
  }
  return {
    models: createScriptedTestModels(scripted, opts),
    modelRef: FAKE_MODEL_REF,
    executionKind: "offline_replay",
  };
}
