// 分类 2：bb:// OCC 乐观并发冲突检测与自愈重试（2 个评测用例）
import { PipaLocalOrchestrator } from "../../src/bun-daemon/src/orchestrator.ts";
import { CodeGrader } from "../grader.ts";
import {
  aggregateTraceUsage,
  createEvalRpcClient,
  EVAL_MASTER_SECRET,
  readThreadTraceData,
  resolveEvalModels,
} from "../helpers.ts";
import type { EvalCase } from "../types.ts";

export const bbOccCases: EvalCase[] = [
  {
    id: "bb-occ-conflict-self-heal",
    title: "bb:// OCC 过期版本冲突检测与重读自愈合并重试",
    category: "bb-occ",
    description:
      "模拟 Agent 携带陈旧 version_token 写入触发 VERSION_CONFLICT 后，调用 bb_read 获取最新令牌并重试写入成功，核验最终修订号与合并内容。",
    tags: ["bb", "occ", "self-heal", "conflict"],
    supportsLive: true,
    async run(ctx) {
      const grader = new CodeGrader();
      const uri = "bb://memory/eval-occ-notes.md";
      let staleToken = "";
      let step = 0;
      let sawConflictError = false;

      const { models, modelRef, executionKind } = resolveEvalModels(ctx, (req) => {
        const last = req.messages.findLast((m) => m.role !== "system") as
          | { role?: string; content?: Array<{ text?: string }>; isError?: boolean }
          | undefined;
        const lastText =
          last?.role === "toolResult"
            ? (last.content?.map((c) => c.text ?? "").join("\n") ?? "")
            : "";

        if (last?.role === "toolResult" && lastText.includes("VERSION_CONFLICT")) {
          sawConflictError = true;
        }

        step += 1;
        if (step === 1) {
          // 刻意携带已过期版本令牌，触发 OCC 冲突
          return {
            toolCalls: [
              {
                id: "occ-stale-write",
                name: "bb_append",
                arguments: {
                  uri,
                  content: "- Agent 合并条目",
                  if_version: staleToken,
                },
              },
            ],
            usage: { input: 350, output: 90, cacheRead: 1100, cacheWrite: 0, costUsd: 0.0018 },
          };
        }
        if (step === 2) {
          // 收到冲突后先重读最新 version_token
          return {
            toolCalls: [{ id: "occ-reread", name: "bb_read", arguments: { uri } }],
            usage: { input: 380, output: 60, cacheRead: 1400, cacheWrite: 0, costUsd: 0.0016 },
          };
        }
        if (step === 3) {
          const tokenMatch = lastText.match(/v\d+-[0-9a-f]{8}/);
          const freshToken = tokenMatch?.[0] ?? "";
          return {
            toolCalls: [
              {
                id: "occ-retry-append",
                name: "bb_append",
                arguments: {
                  uri,
                  content: "- Agent 合并条目",
                  if_version: freshToken,
                },
              },
            ],
            usage: { input: 420, output: 85, cacheRead: 1650, cacheWrite: 0, costUsd: 0.002 },
          };
        }
        return {
          text: "检测到版本冲突，已重读最新文档并成功追加合并。",
          usage: { input: 240, output: 40, cacheRead: 1900, cacheWrite: 0, costUsd: 0.0012 },
        };
      });

      const orch = await PipaLocalOrchestrator.open({
        dbPath: ":memory:",
        masterSecret: EVAL_MASTER_SECRET,
        defaultModel: modelRef,
        modelsForProject: () => models,
      });

      try {
        const { rpc } = createEvalRpcClient(orch);
        const v1 = await orch.bb.write({
          uri,
          projectId: "personal-ops",
          title: "OCC 协作笔记",
          body: "---\nname: occ-notes\ndescription: OCC 乐观并发测试笔记\n---\n- 初始条目\n",
          updatedBy: "human",
        });
        staleToken = v1.ok ? (v1.entry.versionToken ?? "") : "";

        // 并发写入推进到 v2，使 staleToken 失效
        await orch.bb.write({
          uri,
          projectId: "personal-ops",
          title: "OCC 协作笔记",
          body: "---\nname: occ-notes\ndescription: OCC 乐观并发测试笔记\n---\n- 初始条目\n- 并发人类条目\n",
          updatedBy: "human",
        });

        const receipt = await rpc("chat.send", {
          threadId: "concierge",
          text:
            `请向 ${uri} 追加一行 "- Agent 合并条目"。` +
            `先尝试使用旧版本令牌 "${staleToken}" 调用 bb_append；若遇到 VERSION_CONFLICT，请调用 bb_read 获取最新 version_token 后重试，确保保留原有内容且最终追加成功。`,
          wait: true,
        });

        const finalDoc = await orch.bb.read(uri);
        const revs = await orch.bb.listRevisions(uri);
        const traces = await readThreadTraceData(orch.db, "concierge");
        const conflictInTrace =
          sawConflictError ||
          traces.some(
            (t) =>
              t.kind === "tool_end" &&
              JSON.stringify(t.resultPreview ?? t.errorText ?? "").includes("VERSION_CONFLICT"),
          );

        grader.check(
          "occ_conflict_triggered",
          conflictInTrace,
          "陈旧 version_token 写入触发了 VERSION_CONFLICT 保护",
        );
        grader.check(
          "occ_self_heal_persisted",
          Boolean(
            finalDoc &&
              finalDoc.entry.rev >= 3 &&
              finalDoc.entry.body.includes("并发人类条目") &&
              finalDoc.entry.body.includes("Agent 合并条目"),
          ),
          `自愈重试后文档合并保留并发人类条目与 Agent 条目 (rev=${finalDoc?.entry.rev ?? 0})`,
        );
        grader.check(
          "bb_revisions_intact",
          revs.length >= 3,
          `修订历史完整留档（revisions=${revs.length}）`,
        );

        const usage = await aggregateTraceUsage(orch.db, ["concierge"]);
        return {
          assertions: grader.build(),
          usage,
          executionKind,
          subjectiveSample: {
            scenario: "bb:// OCC 并发冲突后自动重读并合并重试",
            assistantOutput: receipt.answerText ?? "",
            observations: [`final rev=${finalDoc?.entry.rev ?? 0}`, `revisions=${revs.length}`],
          },
        };
      } finally {
        await orch.close();
      }
    },
  },
  {
    id: "bb-occ-concurrent-create-and-human-lock",
    title: "并发 if_version=new 防双建、缺失版本拦截与人类锁定段落保护",
    category: "bb-occ",
    description:
      "验证双写者并发 if_version='new' 仅一方胜出、缺失 if_version 拒绝、以及项目活简报 <!-- human-locked --> 段落不被 Agent patch 篡改。",
    tags: ["bb", "occ", "human-locked", "concurrency"],
    supportsLive: false,
    async run() {
      const grader = new CodeGrader();
      const orch = await PipaLocalOrchestrator.open({
        dbPath: ":memory:",
        masterSecret: EVAL_MASTER_SECRET,
      });

      try {
        const uri = "bb://memory/concurrent-cas.md";
        const bodyA = "---\nname: cas\ndescription: 并发创建测试\n---\n- Worker A\n";
        const bodyB = "---\nname: cas\ndescription: 并发创建测试\n---\n- Worker B\n";

        const [r1, r2] = await Promise.all([
          orch.workspace.writeAgentDoc({ uri, body: bodyA, ifVersion: "new", updatedBy: "worker:a" }),
          orch.workspace.writeAgentDoc({ uri, body: bodyB, ifVersion: "new", updatedBy: "worker:b" }),
        ]);

        const wins = [r1.result, r2.result].filter((r) => r.ok);
        const losses = [r1.result, r2.result].filter((r) => !r.ok);
        grader.check(
          "concurrent_new_single_winner",
          wins.length === 1 && losses.length === 1 && Boolean(!losses[0]!.ok && losses[0]!.conflict),
          `并发 if_version=new 严格单胜者 (wins=${wins.length}, conflicts=${losses.length})`,
        );

        // 篡改 hash 前缀必须拒绝
        const winner = wins[0]!;
        const tamperedToken = winner.ok ? `v${winner.entry.rev}-00000000` : "v1-00000000";
        const badHashRes = await orch.workspace.writeAgentDoc({
          uri,
          body: `${bodyA}\n- 篡改覆盖`,
          ifVersion: tamperedToken,
          updatedBy: "worker:bad",
        });
        grader.check(
          "tampered_hash_rejected",
          !badHashRes.result.ok,
          "同 rev 但 hash8 不匹配的伪造 version_token 被拒绝",
        );

        // 活简报人工锁定段落保护
        await orch.workspace.updateProjectCharter({
          projectId: "personal-ops",
          body: "# Charter\n\n## 核心原则\n<!-- human-locked -->\n- 人类铁律不可覆盖\n\n## 开放议题\n- 旧议题\n",
          actor: "human",
        });
        const charterUri = "bb://projects/personal-ops/charter.md";
        const charter = (await orch.bb.read(charterUri))!.entry;
        await orch.workspace.patchAgentDoc({
          uri: charterUri,
          oldText: "人类铁律不可覆盖",
          newText: "被Agent恶意篡改",
          ifVersion: charter.versionToken,
          updatedBy: "worker:x",
        });
        const afterCharter = (await orch.bb.read(charterUri))!.entry;
        grader.check(
          "human_locked_section_preserved",
          afterCharter.body.includes("人类铁律不可覆盖") &&
            !afterCharter.body.includes("被Agent恶意篡改"),
          "活简报 <!-- human-locked --> 人工段落保持完好无篡改",
        );

        // 禁止写系统只读前缀
        let forbiddenThrew = false;
        try {
          await orch.workspace.appendAgentDoc({
            uri: "bb://profile/policies.yaml",
            content: "override: true",
            ifVersion: "new",
            updatedBy: "worker:x",
          });
        } catch (err) {
          forbiddenThrew = String(err).includes("FORBIDDEN_AGENT_WRITE");
        }
        grader.check(
          "readonly_prefix_blocked",
          forbiddenThrew,
          "只读前缀 bb://profile/ 抛出 FORBIDDEN_AGENT_WRITE",
        );

        return {
          assertions: grader.build(),
          executionKind: "offline_harness",
        };
      } finally {
        await orch.close();
      }
    },
  },
];
