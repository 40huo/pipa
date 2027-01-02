// PiPa v3.8 P1-1a 离线单元测试与端到端回归：
// 1. 三层记忆目录规范（bb://memory/{profile,semantic,episodic}/*）与 Frontmatter 元数据（layer/sourceRefs/updatedAt）向后兼容校验
// 2. 轻量 working_state 结构化工作状态与 Compaction 阶段交接索引保留
// 3. 「翻原话」只读工具 conversation_search（换段溯源、项目作用域隔离、Worker 物理禁入）
// 4. 闲时（idle 调度 + Compaction 钩子）自动提炼提案：0-Token 门控、冷却去重、人审主权、OCC 原子采纳与冲突保护、忽略后不重复打扰
import { describe, expect, test } from "bun:test";
import type { InboxItem, MemoryProposalAdoptResult, MemoryProposalPayload } from "@pipa/protocol";
import {
  formatWorkingStateMarkdown,
  inferMemoryLayerFromUri,
  MEMORY_DISTILL_SCHEDULE_MARKER,
  MEMORY_HARD_LIMIT_BYTES,
  MEMORY_SOFT_LIMIT_BYTES,
  parseBbFrontmatter,
  parseWorkingStateMarkdown,
  validateProgressiveMemoryWrite,
  WORKING_STATE_GLOBAL_URI,
} from "@pipa/core";
import { createScriptedTestModels, RoleCompiler } from "@pipa/runtime";
import { createBunDaemonApp } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

const SECRET = "v38-p1-1a-secret";
const MIN = 60_000;
const HOUR = 60 * MIN;

function makeRpc(app: ReturnType<typeof createBunDaemonApp>) {
  return async <T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    mutationId?: string,
  ): Promise<{ status: number; body: { ok: boolean; result?: T; error?: { code: string; message: string } } }> => {
    const res = await app.request("/rpc", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${SECRET}`,
      },
      body: JSON.stringify({
        id: `rpc_${Math.random().toString(36).slice(2, 10)}`,
        method,
        params,
        ...(mutationId ? { clientMutationId: mutationId } : {}),
      }),
    });
    return { status: res.status, body: (await res.json()) as { ok: boolean; result?: T; error?: { code: string; message: string } } };
  };
}

describe("PiPa v3.8 P1-1a: 分层记忆、翻原话工具与闲时自动提炼提案", () => {
  test("1. 三层 bb://memory/{profile,semantic,episodic}/* Frontmatter 解析、层级一致性校验与向后兼容", async () => {
    expect(inferMemoryLayerFromUri("bb://memory/profile/work-style.md")).toBe("profile");
    expect(inferMemoryLayerFromUri("bb://memory/semantic/pipa-terms.md")).toBe("semantic");
    expect(inferMemoryLayerFromUri("bb://memory/episodic/2027-w01.md")).toBe("episodic");
    expect(inferMemoryLayerFromUri("bb://memory/legacy-flat.md")).toBeNull();

    const layeredDoc = [
      "---",
      "name: work-style",
      "description: 用户长期工作习惯与汇报风格偏好",
      "layer: profile",
      "updatedAt: 2027-01-02T10:00:00Z",
      "sourceRefs:",
      "  - cm_001",
      "  - msg_002",
      "---",
      "# 工作偏好",
      "- 周报必须按里程碑与风险分组。",
    ].join("\n");

    const parsed = parseBbFrontmatter(layeredDoc);
    expect(parsed).toEqual({
      name: "work-style",
      description: "用户长期工作习惯与汇报风格偏好",
      layer: "profile",
      sourceRefs: ["cm_001", "msg_002"],
      updatedAt: "2027-01-02T10:00:00Z",
    });

    // 合法三层写入通过校验
    const okRes = validateProgressiveMemoryWrite({
      uri: "bb://memory/profile/work-style.md",
      body: layeredDoc,
      isNew: true,
    });
    expect(okRes.warnings).toEqual([]);
    expect(okRes.frontmatter?.layer).toBe("profile");

    // 路径层级与 frontmatter.layer 冲突必须拦截
    expect(() =>
      validateProgressiveMemoryWrite({
        uri: "bb://memory/semantic/work-style.md",
        body: layeredDoc,
        isNew: true,
      }),
    ).toThrow("MEMORY_FRONTMATTER_INVALID");

    // 非法 layer / sourceRefs / updatedAt 必须拦截
    expect(() =>
      validateProgressiveMemoryWrite({
        uri: "bb://memory/profile/bad-layer.md",
        body: "---\nname: bad\ndescription: 描述\nlayer: unknown\n---\n内容",
        isNew: true,
      }),
    ).toThrow("MEMORY_FRONTMATTER_INVALID");

    expect(() =>
      validateProgressiveMemoryWrite({
        uri: "bb://memory/profile/bad-refs.md",
        body: "---\nname: bad\ndescription: 描述\nsourceRefs: not-array\n---\n内容",
        isNew: true,
      }),
    ).toThrow("MEMORY_FRONTMATTER_INVALID");

    expect(() =>
      validateProgressiveMemoryWrite({
        uri: "bb://memory/profile/bad-date.md",
        body: "---\nname: bad\ndescription: 描述\nupdatedAt: not-a-date\n---\n内容",
        isNew: true,
      }),
    ).toThrow("MEMORY_FRONTMATTER_INVALID");

    // 保留 4KB 软警告与 8KB 硬上限
    const softBody = `${layeredDoc}\n${"x".repeat(MEMORY_SOFT_LIMIT_BYTES)}`;
    expect(
      validateProgressiveMemoryWrite({
        uri: "bb://memory/profile/soft.md",
        body: softBody,
        isNew: true,
      }).warnings[0],
    ).toContain("SIZE_WARNING");

    expect(() =>
      validateProgressiveMemoryWrite({
        uri: "bb://memory/profile/hard.md",
        body: `${layeredDoc}\n${"x".repeat(MEMORY_HARD_LIMIT_BYTES)}`,
        isNew: true,
      }),
    ).toThrow("MEMORY_SIZE_EXCEEDED");

    // 存量扁平记忆文件完全兼容，且支持按 memoryLayer 过滤
    const orch = await PipaLocalOrchestrator.open({ dbPath: ":memory:", masterSecret: SECRET });
    try {
      await orch.workspace.writeAgentDoc({
        uri: "bb://memory/profile/work-style.md",
        body: layeredDoc,
        ifVersion: "new",
        updatedBy: "human",
      });
      await orch.workspace.writeAgentDoc({
        uri: "bb://memory/semantic/terms.md",
        body: "---\nname: terms\ndescription: 项目核心术语\nlayer: semantic\n---\n- OCC：乐观并发控制",
        ifVersion: "new",
        updatedBy: "human",
      });
      await orch.workspace.writeAgentDoc({
        uri: "bb://memory/legacy-flat.md",
        body: "---\nname: legacy\ndescription: 旧版扁平记忆文档\n---\n兼容存量记忆。",
        ifVersion: "new",
        updatedBy: "human",
      });

      const allMem = await orch.bb.list({ prefix: "bb://memory/", includePreview: true });
      expect(allMem).toHaveLength(3);
      const profileMem = await orch.bb.list({ memoryLayer: "profile", includePreview: true });
      expect(profileMem.map((e) => e.uri)).toEqual(["bb://memory/profile/work-style.md"]);
      expect(profileMem[0]?.memoryLayer).toBe("profile");

      const semanticMem = await orch.bb.list({ memoryLayer: "semantic" });
      expect(semanticMem.map((e) => e.uri)).toEqual(["bb://memory/semantic/terms.md"]);

      const legacy = await orch.bb.read("bb://memory/legacy-flat.md");
      expect(legacy?.entry.frontmatter).toEqual({
        name: "legacy",
        description: "旧版扁平记忆文档",
      });
      expect(legacy?.entry.memoryLayer).toBeUndefined();
    } finally {
      await orch.close();
    }
  });

  test("2. working_state 工作状态账本在 Compaction 阶段交接中保留关键索引并通知 Compaction 钩子", async () => {
    const wsMd = formatWorkingStateMarkdown(
      {
        userCorrections: ["不要把未确认草稿直接标 done", "SQLite 迁移必须保持幂等"],
        longTermConstraints: ["禁止引入向量数据库", "严禁物理删除历史消息"],
        openQuestions: ["周报默认时区是否按项目覆盖？"],
        knownGaps: ["尚未补充钉钉长连接重连压测"],
        sourceRefs: ["cm_prev_1"],
        updatedAt: "2027-01-02T09:00:00.000Z",
      },
      { layer: "episodic" },
    );

    const parsedWs = parseWorkingStateMarkdown(wsMd);
    expect(parsedWs.userCorrections).toEqual([
      "不要把未确认草稿直接标 done",
      "SQLite 迁移必须保持幂等",
    ]);
    expect(parsedWs.longTermConstraints).toEqual(["禁止引入向量数据库", "严禁物理删除历史消息"]);
    expect(parsedWs.openQuestions).toEqual(["周报默认时区是否按项目覆盖？"]);
    expect(parsedWs.knownGaps).toEqual(["尚未补充钉钉长连接重连压测"]);

    // 即使模型产出的 Handoff 摘要遗漏了工作状态，代码也必须确定性补齐工作状态索引
    const models = createScriptedTestModels((ctx) => {
      if (ctx.systemText.includes("Segment-Opening Handoff")) {
        return {
          text: [
            "[Segment-Opening Handoff]",
            "## 当前目标",
            "- 完成记忆分层设计",
            "## 已拍板决策",
            "- 采用 SQLite 单文件方案",
          ].join("\n"),
        };
      }
      return { text: "收到，已记录。" };
    });

    const orch = await PipaLocalOrchestrator.open({
      dbPath: ":memory:",
      masterSecret: SECRET,
      modelsForProject: () => models,
    });
    try {
      const writeRes = await orch.bb.write({
        uri: WORKING_STATE_GLOBAL_URI,
        body: wsMd,
        ifVersion: "new",
        updatedBy: "human",
      });
      expect(writeRes.ok).toBe(true);

      await orch.sendChat({
        threadId: "concierge",
        turnId: "t-ws-1",
        text: "请记住我们后续不要引入向量库。",
        wait: true,
      });

      const compacted = await orch.compactChat({ threadId: "concierge", focus: "保留长期约束" });
      expect(compacted.compacted).toBe(true);
      expect(compacted.compaction?.summary).toContain("## 工作状态索引（Working State）");
      expect(compacted.compaction?.summary).toContain(WORKING_STATE_GLOBAL_URI);
      expect(compacted.compaction?.summary).toContain("不要把未确认草稿直接标 done");
      expect(compacted.compaction?.summary).toContain("禁止引入向量数据库");
      expect(compacted.compaction?.summary).toContain("周报默认时区是否按项目覆盖？");
      expect(compacted.compaction?.summary).toContain("尚未补充钉钉长连接重连压测");

      // Compaction 钩子必须登记 pendingCompactionId
      const distillState = await orch.memoryDistill.getState();
      expect(distillState.pendingCompactionId).toBe(compacted.compaction!.id);
      expect(distillState.pendingCompactionAt).toBe(compacted.compaction!.createdAt);
    } finally {
      await orch.close();
    }
  });

  test("3. conversation_search 只读翻原话工具：换段后精准溯源、项目作用域强隔离、Worker 物理禁入", async () => {
    let nowMs = Date.parse("2027-01-02T10:00:00+08:00");
    const toolResults: Array<{ name: string; text: string; isError: boolean }> = [];
    let searchTurn = false;

    const models = createScriptedTestModels((ctx) => {
      const last = ctx.messages[ctx.messages.length - 1] as {
        role?: string;
        toolName?: string;
        content?: Array<{ text?: string }>;
        isError?: boolean;
      };
      if (last?.role === "toolResult") {
        toolResults.push({
          name: last.toolName ?? "",
          text: last.content?.map((c) => c.text ?? "").join("") ?? "",
          isError: Boolean(last.isError),
        });
        return { text: "已通过翻原话核实原始指令。" };
      }
      if (ctx.systemText.includes("Segment-Opening Handoff")) {
        return { text: "[Segment-Opening Handoff]\n## 当前目标\n- 继续推进发布" };
      }
      if (searchTurn && ctx.lastUserText.includes("核实")) {
        return {
          toolCalls: [
            {
              id: "cs_1",
              name: "conversation_search",
              arguments: { query: "暗语青铜钥匙", source: "all", limit: 10 },
            },
          ],
        };
      }
      return { text: "明白。" };
    });

    const orch = await PipaLocalOrchestrator.open({
      dbPath: ":memory:",
      masterSecret: SECRET,
      now: () => nowMs,
      modelsForProject: () => models,
    });
    try {
      // Worker 角色绝不允许拥有 conversation_search（即便手工写入 builtinTools 也会被 RoleCompiler 过滤）
      await orch.agents.upsertRole({
        id: "writer",
        builtinTools: ["bb_read", "conversation_search"],
      });
      const compiledWriter = await new RoleCompiler(orch).compile("writer", "personal-ops");
      expect(compiledWriter.builtinTools).not.toContain("conversation_search");

      // 总管家角色默认拥有 conversation_search
      const conciergeRole = await orch.agents.getRole("concierge");
      expect(conciergeRole?.builtinTools).toContain("conversation_search");

      // 准备跨项目与外部原始消息
      const projA = await orch.workspace.createProject({ slug: "proj-a", title: "项目 A" });
      const projB = await orch.workspace.createProject({ slug: "proj-b", title: "项目 B" });

      await orch.sendChat({
        threadId: "concierge",
        turnId: "orig-turn-1",
        text: "请记住发布口令是暗语青铜钥匙-2027，后续发版前必须核对。",
        wait: true,
      });
      nowMs += 5 * MIN;
      await orch.originMessages.record({
        channel: "webhook",
        actorKind: "external",
        senderRef: "ext:ci",
        projectId: projB.id,
        body: "来自项目B的外部通知：暗语青铜钥匙-projB",
        createdAt: nowMs,
      });

      // Compaction 换段后，总管家调用 conversation_search 依然能翻到原始 verbatim 原话
      nowMs += 5 * MIN;
      await orch.compactChat({ threadId: "concierge" });

      searchTurn = true;
      nowMs += 5 * MIN;
      await orch.sendChat({
        threadId: "concierge",
        turnId: "search-turn-2",
        text: "请帮我核实我之前说的发布口令原话是什么？",
        wait: true,
      });

      const conciergeSearch = toolResults.find((r) => r.name === "conversation_search");
      expect(conciergeSearch).toBeDefined();
      expect(conciergeSearch?.isError).toBe(false);
      const parsed = JSON.parse(conciergeSearch!.text) as {
        readonly: boolean;
        trust_note: string;
        total: number;
        hits: Array<{ source: string; body: string; projectId: string | null; actorKind?: string | null }>;
      };
      expect(parsed.readonly).toBe(true);
      expect(parsed.trust_note).toContain("external");
      expect(parsed.hits.some((h) => h.body.includes("暗语青铜钥匙-2027"))).toBe(true);
      expect(parsed.hits.some((h) => h.body.includes("暗语青铜钥匙-projB") && h.actorKind === "external")).toBe(true);

      // 项目主管（projectScope = true）调用 conversation_search 只能检索本项目，绝不可跨项目窥探 projB 或全局
      toolResults.length = 0;
      await orch.sendChat({
        threadId: `project:${projA.id}`,
        turnId: "proj-a-1",
        text: "项目A内部备注：暗语青铜钥匙-projA",
        wait: true,
      });
      await orch.sendChat({
        threadId: `project:${projA.id}`,
        turnId: "proj-a-search",
        text: "请核实本项目的暗语青铜钥匙原话",
        wait: true,
      });
      const projSearch = toolResults.find((r) => r.name === "conversation_search");
      expect(projSearch?.isError).toBe(false);
      const projHits = (JSON.parse(projSearch!.text) as { hits: Array<{ body: string; projectId: string | null }> }).hits;
      expect(projHits.some((h) => h.body.includes("暗语青铜钥匙-projA"))).toBe(true);
      expect(projHits.some((h) => h.body.includes("暗语青铜钥匙-2027"))).toBe(false);
      expect(projHits.some((h) => h.body.includes("暗语青铜钥匙-projB"))).toBe(false);
    } finally {
      await orch.close();
    }
  });

  test("4. 闲时提炼全闭环：冷却/去重/0-Token门控 -> 提案入Inbox -> OCC采纳与冲突保护 -> 丢弃后不重复提炼", async () => {
    let nowMs = Date.parse("2027-01-02T10:00:00+08:00");
    let distillCalls = 0;

    const proposedProfileBody = [
      "---",
      "name: report-style",
      "description: 用户长期偏好的周报与文档表达风格",
      "layer: profile",
      "updatedAt: 2027-01-02T11:00:00.000Z",
      "sourceRefs:",
      "  - cm_pref_01",
      "---",
      "# 表达与周报偏好",
      "- 周报结论前置，优先列出风险与阻塞项。",
    ].join("\n");

    const proposedSemanticBody = [
      "---",
      "name: release-rules",
      "description: PiPa 仓库发布与分支基线约定",
      "layer: semantic",
      "updatedAt: 2027-01-02T11:00:00.000Z",
      "sourceRefs:",
      "  - cm_pref_01",
      "  - run_release_01",
      "---",
      "# 发布与分支约定",
      "- v3.8 新特性统一合入 feature/v3。",
      "- 发布前必须通过离线 Evals 回归。",
    ].join("\n");

    const proposedDismissedBody = [
      "---",
      "name: episodic-noise",
      "description: 临时一次性杂项复盘",
      "layer: episodic",
      "updatedAt: 2027-01-02T11:00:00.000Z",
      "sourceRefs:",
      "  - cm_pref_01",
      "---",
      "# 临时复盘",
      "- 今天下午调试了本地端口。",
    ].join("\n");

    let emitRewordedDismissed = false;
    const models = createScriptedTestModels((ctx) => {
      if (ctx.systemText.includes("闲时记忆提炼分析器")) {
        distillCalls += 1;
        return {
          text: JSON.stringify({
            proposals: [
              // 合法新建 profile 提案
              {
                targetUri: "bb://memory/profile/report-style.md",
                title: "沉淀周报表达偏好",
                rationale: "用户在对话与审阅批注中明确要求周报结论前置。",
                proposedBody: proposedProfileBody,
                sourceRefs: ["cm_pref_01"],
              },
              // 合法更新已有 semantic 提案
              {
                targetUri: "bb://memory/semantic/release-rules.md",
                title: "补充发布前 Evals 回归约定",
                rationale: "根据已完成任务与对话确认，发布前需跑通离线 Evals。",
                proposedBody: proposedSemanticBody,
                sourceRefs: ["cm_pref_01", "run_release_01"],
              },
              // 用于测试人工丢弃后不再重复提炼（第二次返回改写措辞但同目标同来源）
              {
                targetUri: "bb://memory/episodic/2027-w01-noise.md",
                title: emitRewordedDismissed ? "改写标题：临时调试记录" : "记录下午临时调试",
                rationale: "尝试沉淀下午调试过程。",
                proposedBody: emitRewordedDismissed
                  ? proposedDismissedBody.replace("本地端口", "本地 7420 端口")
                  : proposedDismissedBody,
                sourceRefs: ["cm_pref_01"],
              },
              // 非法路径（不在 bb://memory/）必须被代码拦截
              {
                targetUri: "bb://profile/policies.yaml",
                title: "非法越界写策略",
                rationale: "尝试越界",
                proposedBody: "allowAll: true",
                sourceRefs: ["cm_pref_01"],
              },
            ],
          }),
        };
      }
      return { text: "收到" };
    });

    const orch = await PipaLocalOrchestrator.open({
      dbPath: ":memory:",
      masterSecret: SECRET,
      now: () => nowMs,
      memoryDistill: {
        defaultEnabled: true,
        defaultIdleThresholdMs: 30 * MIN,
        defaultCooldownMs: 2 * HOUR,
      },
      modelsForProject: () => models,
    });
    const app = createBunDaemonApp(orch, { masterSecret: SECRET });
    const rpc = makeRpc(app);

    try {
      // 0. 预先写入一篇已有 semantic 记忆，用于测试更新 Diff 与 OCC 并发冲突保护
      const initSem = await orch.bb.write({
        uri: "bb://memory/semantic/release-rules.md",
        body: "---\nname: release-rules\ndescription: PiPa 仓库发布与分支基线约定\nlayer: semantic\n---\n# 发布与分支约定\n- v3.8 新特性统一合入 feature/v3。",
        ifVersion: "new",
        updatedBy: "human",
      });
      expect(initSem.ok).toBe(true);

      // 1. 0-Token 门控：即使空闲超过 30m，没有任何新增对话/压缩/批注/任务时绝不调模型
      await orch.recordUserActivity(nowMs);
      nowMs += 40 * MIN;
      await orch.tickAlarms(nowMs);
      expect(distillCalls).toBe(0);

      // 2. 产生新的对话消息、审阅批注、口径与成功 TaskRun
      await orch.recordUserActivity(nowMs);
      await orch.conciergeState.appendMessage({
        id: "cm_pref_01",
        role: "user",
        body: "以后所有周报都要结论前置，发布前必须跑通离线 Evals。",
        createdAt: nowMs,
      });
      const task = await orch.workspace.createTask({
        projectId: "personal-ops",
        title: "整理发布清单",
        actor: "human",
      });
      await orch.taskRuns.recordRun({
        id: "run_release_01",
        taskId: task.id,
        projectId: "personal-ops",
        focusId: "focus_1",
        status: "done",
        requestText: "核对发布清单",
        summary: "已确认发布前需运行 bun run eval",
        outcomeAt: nowMs,
      });
      await orch.comments.addComment({
        uri: "bb://memory/semantic/release-rules.md",
        anchorQuote: "feature/v3",
        body: "补充离线 Evals 门禁要求",
        author: "human",
      });

      // 3. 空闲未满 30m 不触发
      nowMs += 15 * MIN;
      await orch.tickAlarms(nowMs);
      expect(distillCalls).toBe(0);

      // 4. 空闲满 30m -> 触发只读分析轮次，产出的提案仅落入 Inbox，绝不私自覆盖 bb://memory/*
      nowMs += 20 * MIN;
      await orch.tickAlarms(nowMs);
      expect(distillCalls).toBe(1);

      // 验证严守人审主权：bb://memory/profile/report-style.md 尚未被写入！
      expect(await orch.bb.read("bb://memory/profile/report-style.md")).toBeNull();
      const semBeforeAdopt = await orch.bb.read("bb://memory/semantic/release-rules.md");
      expect(semBeforeAdopt?.entry.rev).toBe(1);

      // 验证 Inbox 与 Now 快照均呈现 3 条合法提案（越界路径被拦截丢弃）
      const proposalsRes = await rpc<InboxItem[]>("inbox.items.list", {
        sourceKind: "memory_proposal",
        status: "new",
      });
      expect(proposalsRes.status).toBe(200);
      const proposals = proposalsRes.body.result!;
      expect(proposals).toHaveLength(3);

      const nowRes = await rpc<{ memoryProposals?: InboxItem[] }>("now.snapshot");
      expect(nowRes.body.result?.memoryProposals).toHaveLength(3);

      // 验证 inbox.plans.generate 不会把 memory_proposal 混入任务规划
      const planGenRes = await rpc<{ queued: boolean; itemIds?: string[] }>("inbox.plans.generate");
      expect(planGenRes.body.result?.queued).toBe(false);

      // 5. 冷却期内（< 2h）即便再新增消息并空闲 30m，也不会重复触发
      await orch.conciergeState.appendMessage({
        id: "cm_cooldown_02",
        role: "user",
        body: "冷却期内的补充消息",
        createdAt: nowMs + 1000,
      });
      nowMs += 45 * MIN;
      await orch.tickAlarms(nowMs);
      expect(distillCalls).toBe(1);

      // 6. Agent 越权采纳或忽略记忆提案必须被 403 FORBIDDEN 硬拦截
      const profileProposal = proposals.find((p) => p.sourceRef === "bb://memory/profile/report-style.md")!;
      const semanticProposal = proposals.find((p) => p.sourceRef === "bb://memory/semantic/release-rules.md")!;
      const noiseProposal = proposals.find((p) => p.sourceRef === "bb://memory/episodic/2027-w01-noise.md")!;

      const agentAdopt = await rpc("inbox.memoryProposals.adopt", {
        id: profileProposal.id,
        actor: "agent",
      });
      expect(agentAdopt.status).toBe(403);
      const agentDismiss = await rpc("inbox.memoryProposals.dismiss", {
        id: noiseProposal.id,
        actor: "agent",
      });
      expect(agentDismiss.status).toBe(403);

      // 7. 人类一键采纳新建 profile 提案 -> 经 OCC ("new") 原子写入 bb://memory/profile/report-style.md
      const adoptProfile = await rpc<MemoryProposalAdoptResult>(
        "inbox.memoryProposals.adopt",
        { id: profileProposal.id, actor: "human" },
        "mut-adopt-profile-1",
      );
      expect(adoptProfile.status).toBe(200);
      expect(adoptProfile.body.result?.ok).toBe(true);
      if (adoptProfile.body.result?.ok) {
        expect(adoptProfile.body.result.entry.uri).toBe("bb://memory/profile/report-style.md");
        expect(adoptProfile.body.result.entry.rev).toBe(1);
        expect(adoptProfile.body.result.entry.memoryLayer).toBe("profile");
        expect(adoptProfile.body.result.item.status).toBe("promoted");
        const adoptedPayload = adoptProfile.body.result.item.rawPayload as MemoryProposalPayload;
        expect(adoptedPayload.adoption?.rev).toBe(1);
      }

      // 8. OCC 冲突保护：在人工采纳 semantic 提案前，先由人工手动改写 bb://memory/semantic/release-rules.md 到 rev 2
      const manualUpdate = await orch.bb.write({
        uri: "bb://memory/semantic/release-rules.md",
        body: "---\nname: release-rules\ndescription: PiPa 仓库发布与分支基线约定\nlayer: semantic\n---\n# 发布与分支约定\n- 人类刚手改的新铁律。",
        ifVersion: semBeforeAdopt!.entry.versionToken,
        updatedBy: "human",
      });
      expect(manualUpdate.ok).toBe(true);

      const conflictAdopt = await rpc<MemoryProposalAdoptResult>(
        "inbox.memoryProposals.adopt",
        { id: semanticProposal.id, actor: "human" },
        "mut-adopt-sem-conflict",
      );
      expect(conflictAdopt.status).toBe(200);
      expect(conflictAdopt.body.result?.ok).toBe(false);
      if (conflictAdopt.body.result && !conflictAdopt.body.result.ok) {
        expect(conflictAdopt.body.result.conflict).toBe(true);
        expect(conflictAdopt.body.result.code).toBe("VERSION_CONFLICT");
        expect(conflictAdopt.body.result.latestRev).toBe(2);
      }
      // 确认未被私自覆盖
      const afterConflict = await orch.bb.read("bb://memory/semantic/release-rules.md");
      expect(afterConflict?.entry.body).toContain("人类刚手改的新铁律");
      expect(afterConflict?.entry.rev).toBe(2);

      // 9. 人工忽略 noise 提案 -> 留痕归档（status='dismissed' 且不可物理删除）
      const dismissRes = await rpc<InboxItem>(
        "inbox.memoryProposals.dismiss",
        { id: noiseProposal.id, actor: "human", reason: "一次性调试记录无需沉淀" },
        "mut-dismiss-noise",
      );
      expect(dismissRes.status).toBe(200);
      expect(dismissRes.body.result?.status).toBe("dismissed");
      await expect(orch.db.run("DELETE FROM inbox_items WHERE id = ?", [noiseProposal.id])).rejects.toThrow(
        "IMMUTABLE_ARCHIVE",
      );

      // 10. 冷却结束后再次触发（含通过 kind:"idle" 日程触发），即便模型换标题/措辞再次提出同目标同来源提案，也绝不重复打扰
      emitRewordedDismissed = true;
      nowMs += 3 * HOUR;
      await orch.conciergeState.appendMessage({
        id: "cm_after_cooldown_03",
        role: "user",
        body: "冷却结束后的新对话。",
        createdAt: nowMs,
      });

      const unit = await orch.getOrOpenProject("personal-ops");
      await unit.schedules.create(
        {
          title: "闲时记忆自动提炼",
          kind: "idle",
          expr: "30m",
          timezone: "Asia/Shanghai",
          wakePrompt: `${MEMORY_DISTILL_SCHEDULE_MARKER} 提炼近期对话记忆`,
        },
        "human",
      );
      await orch.recordUserActivity(nowMs);
      nowMs += 35 * MIN;
      await orch.tickAlarms(nowMs);
      expect(distillCalls).toBe(2);

      const allNoiseProposals = (
        await rpc<InboxItem[]>("inbox.items.list", { sourceKind: "memory_proposal" })
      ).body.result!.filter((i) => i.sourceRef === "bb://memory/episodic/2027-w01-noise.md");
      // 仍然只有最初那 1 条 dismissed 记录，绝不新增重复条目或复活！
      expect(allNoiseProposals).toHaveLength(1);
      expect(allNoiseProposals[0]?.status).toBe("dismissed");
    } finally {
      await orch.close();
    }
  });
});
