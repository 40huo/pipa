// PiPa v3.8 P1-1b 离线单元测试与端到端回归：
// 1. Skill slug / SKILL.md frontmatter / 指纹 / 轨迹元信息纯函数校验
// 2. TeachRecorderService 全链路 RPC：start -> list -> step -> draft (不私写技能库) -> approve (OCC 原子落盘 + 绑定角色) -> 冲突保护 + 无模型机械模板
// 3. 闲时高频任务 Skill 沉淀提案（复用 P1-1a idle + 冷却管线）：提案入 Inbox/Now -> 不私写 -> 排除出任务规划 -> 人审采纳/OCC冲突/丢弃防重复
import { describe, expect, test } from "bun:test";
import type {
  AgentRole,
  InboxItem,
  Skill,
  SkillProposalAdoptResult,
  SkillProposalPayload,
  TeachApproveResult,
  TeachDraftResult,
  TeachTraceSummary,
} from "@pipa/protocol";
import {
  buildSkillDocUri,
  buildSkillMarkdown,
  computeSkillProposalFingerprint,
  isSkillDocUri,
  normalizeSkillSlug,
  parseSkillDistillModelOutput,
  parseSkillMarkdown,
  parseTeachTraceMeta,
} from "@pipa/core";
import { createScriptedTestModels, UNCONFIGURED_MODEL_REF } from "@pipa/runtime";
import { createBunDaemonApp } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

const SECRET = "v38-p1-1b-secret";
const MIN = 60_000;
const HOUR = 60 * MIN;

function makeRpc(app: ReturnType<typeof createBunDaemonApp>) {
  return async <T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    mutationId?: string,
  ): Promise<{
    status: number;
    body: { ok: boolean; result?: T; error?: { code: string; message: string } };
  }> => {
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
    return {
      status: res.status,
      body: (await res.json()) as {
        ok: boolean;
        result?: T;
        error?: { code: string; message: string };
      },
    };
  };
}

describe("PiPa v3.8 P1-1b: 闲时 Skill 自动沉淀提案与 TeachRecorderService 全链路", () => {
  test("1. 纯函数校验：ASCII slug 规范化、SKILL.md 往返解析、指纹与模型输出结构校验", async () => {
    expect(normalizeSkillSlug("Invoice-Export_V1")).toBe("invoice-export_v1");
    const cjkSlug = normalizeSkillSlug("月度报销发票导出");
    expect(cjkSlug).toMatch(/^skill-[0-9a-f]{8}$/);
    expect(isSkillDocUri(buildSkillDocUri(cjkSlug))).toBe(true);
    expect(isSkillDocUri("bb://memory/profile/a.md")).toBe(false);
    expect(isSkillDocUri("bb://skills/../bad.md")).toBe(false);

    const md = buildSkillMarkdown({
      slug: "invoice-export",
      name: "月度报销发票导出",
      description: "自动从报销系统拉取当月 CSV 发票清单",
      injectMode: "on_demand",
      triggerScenarios: ["每月底报销", "需要导出发票 CSV"],
      bodyMd: "# 操作步骤\n\n1. GET /api/v1/invoices?month=current",
    });
    const parsed = parseSkillMarkdown(md);
    expect(parsed.slug).toBe("invoice-export");
    expect(parsed.name).toBe("月度报销发票导出");
    expect(parsed.injectMode).toBe("on_demand");
    expect(parsed.triggerScenarios).toEqual(["每月底报销", "需要导出发票 CSV"]);
    expect(parsed.bodyMd).toContain("GET /api/v1/invoices");

    const fp1 = await computeSkillProposalFingerprint({
      slug: "invoice-export",
      sourceRefs: ["run_b", "run_a", "run_a"],
    });
    const fp2 = await computeSkillProposalFingerprint({
      slug: "Invoice Export",
      sourceRefs: ["run_a", "run_b"],
    });
    expect(fp1).not.toBe("");
    expect(fp1).toMatch(/^skillfp:invoice-export:[0-9a-f]{16}$/);
    expect(fp2).toMatch(/^skillfp:invoice-export:[0-9a-f]{16}$/);
    expect(fp1).toBe(fp2);

    const traceMeta = parseTeachTraceMeta(
      "bb://scratch/demo-01.md",
      "示教轨迹：发票导出",
      "# 示教轨迹：发票导出\n\n- project_id: personal-ops\n- suggested_skill_uri: bb://skills/invoice-export.md\n\n- [2027-01-02T10:00:00.000Z] **navigate** `https://example.com`\n- [2027-01-02T10:00:05.000Z] **api_call** `GET /api/invoices`\n",
      3,
      1000,
    );
    expect(traceMeta.skillSlug).toBe("invoice-export");
    expect(traceMeta.stepCount).toBe(2);

    // 模型输出解析：过滤缺少 sourceRefs 的非法提案；纯文本返回 0 提案不报错
    const parsedOut = parseSkillDistillModelOutput(
      JSON.stringify({
        proposals: [
          {
            slug: "valid-skill",
            name: "合法技能",
            description: "描述",
            rationale: "多次出现",
            contentMd: md,
            sourceRefs: ["run_1", "run_2"],
          },
          {
            slug: "missing-refs",
            name: "缺少证据",
            rationale: "无来源",
            contentMd: md,
            sourceRefs: [],
          },
        ],
      }),
    );
    expect(parsedOut.proposals).toHaveLength(1);
    expect(parsedOut.invalidCount).toBe(1);
    expect(parseSkillDistillModelOutput("收到")).toEqual({ proposals: [], invalidCount: 0 });
  });

  test("2. TeachRecorderService 全链路 RPC：start -> step -> draft -> OCC approve 并立即绑定角色 -> 冲突保护", async () => {
    const models = createScriptedTestModels((ctx) => {
      if (ctx.systemText.includes("示教技能提炼分析器")) {
        const draftMd = buildSkillMarkdown({
          slug: "monthly-invoice-export",
          name: "月度报销发票导出",
          description: "通过内部 API 导出当月发票 CSV",
          injectMode: "on_demand",
          triggerScenarios: ["需要导出本月报销发票时"],
          bodyMd: "# 月度报销发票导出\n\n## 步骤\n1. 调用 `GET /api/v1/invoices?month=current` 下载 CSV。",
        });
        return {
          text: JSON.stringify({
            slug: "monthly-invoice-export",
            name: "月度报销发票导出",
            description: "通过内部 API 导出当月发票 CSV",
            injectMode: "on_demand",
            triggerScenarios: ["需要导出本月报销发票时"],
            contentMd: draftMd,
          }),
        };
      }
      return { text: "收到" };
    });

    const orch = await PipaLocalOrchestrator.open({
      dbPath: ":memory:",
      masterSecret: SECRET,
      modelsForProject: () => models,
    });
    const app = createBunDaemonApp(orch, { masterSecret: SECRET });
    const rpc = makeRpc(app);

    try {
      // 1. 发起示教会话
      const startRes = await rpc<{
        id: string;
        title: string;
        skillSlug: string;
        traceUri: string;
      }>("teach.start", { title: "月度报销发票导出", projectId: "personal-ops" });
      expect(startRes.status).toBe(200);
      const traceUri = startRes.body.result!.traceUri;
      expect(traceUri).toMatch(/^bb:\/\/scratch\/demo-/);

      // 2. 逐步记录多种操作类型
      for (const step of [
        { kind: "navigate", target: "https://expense.internal/invoices" },
        { kind: "click", target: "button#export-month" },
        { kind: "type", target: "input[name=month]", value: "2027-01" },
        { kind: "api_call", target: "GET /api/v1/invoices?month=current", detail: "直接拉取 CSV" },
        { kind: "note", detail: "若 401 需重新登录获取会话 Cookie" },
      ]) {
        const stepRes = await rpc<{ uri: string; rev: number }>("teach.step", { traceUri, ...step });
        expect(stepRes.status).toBe(200);
      }

      const listRes = await rpc<TeachTraceSummary[]>("teach.list", { limit: 10 });
      expect(listRes.status).toBe(200);
      expect(listRes.body.result?.some((t) => t.uri === traceUri && t.stepCount === 5)).toBe(true);

      // 3. 模型总结草稿（仅预览，绝不私自落盘 bb://skills/*）
      const draftRes = await rpc<TeachDraftResult>("teach.draft", { traceUri });
      expect(draftRes.status).toBe(200);
      const draft = draftRes.body.result!;
      expect(draft.executed).toBe(true);
      expect(draft.slug).toBe("monthly-invoice-export");
      expect(draft.skillUri).toBe("bb://skills/monthly-invoice-export.md");
      expect(draft.baseVersionToken).toBe("new");
      expect(draft.contentMd).toContain("GET /api/v1/invoices?month=current");
      expect(await orch.bb.read(draft.skillUri)).toBeNull();

      // 4. Agent 越权采纳必须被 403 硬拦截
      const agentApprove = await rpc("teach.approve", {
        traceUri,
        slug: draft.slug,
        name: draft.name,
        contentMd: draft.contentMd,
        actor: "agent",
      });
      expect(agentApprove.status).toBe(403);

      // 5. 人类审阅编辑后按 OCC 原子写入 bb://skills/monthly-invoice-export.md 并绑定 researcher 角色
      const editedMd = draft.contentMd.replace("下载 CSV", "下载 CSV 并核对总额");
      const approveRes = await rpc<TeachApproveResult>(
        "teach.approve",
        {
          traceUri,
          slug: draft.slug,
          name: draft.name,
          description: draft.description,
          injectMode: "on_demand",
          contentMd: editedMd,
          expectedVersion: "new",
          bindRoleIds: ["researcher"],
          actor: "human",
        },
        "mut-teach-approve-1",
      );
      expect(approveRes.status).toBe(200);
      expect(approveRes.body.result?.ok).toBe(true);
      if (approveRes.body.result?.ok) {
        const { entry, skill } = approveRes.body.result;
        expect(entry.uri).toBe("bb://skills/monthly-invoice-export.md");
        expect(entry.rev).toBe(1);
        expect(entry.body).toContain("并核对总额");
        expect(skill.slug).toBe("monthly-invoice-export");
        expect(skill.sourceUri).toBe("bb://skills/monthly-invoice-export.md");

        const role = (await rpc<AgentRole>("roles.get", { id: "researcher" })).body.result!;
        expect(role.skillIds).toContain(skill.id);
      }

      // 6. 使用过期 OCC 版本再次 approve 必须返回 VERSION_CONFLICT 且不覆盖
      const conflictRes = await rpc<TeachApproveResult>(
        "teach.approve",
        {
          traceUri,
          slug: draft.slug,
          name: draft.name,
          contentMd: draft.contentMd,
          expectedVersion: "new",
          actor: "human",
        },
        "mut-teach-approve-stale",
      );
      expect(conflictRes.status).toBe(200);
      expect(conflictRes.body.result?.ok).toBe(false);
      if (conflictRes.body.result && !conflictRes.body.result.ok) {
        expect(conflictRes.body.result.code).toBe("VERSION_CONFLICT");
        expect(conflictRes.body.result.latestRev).toBe(1);
      }
      const saved = await orch.bb.read("bb://skills/monthly-invoice-export.md");
      expect(saved?.entry.body).toContain("并核对总额");
    } finally {
      await orch.close();
    }
  });

  test("2b. TeachRecorderService 未配置模型时返回机械步骤模板，不阻断人工编辑采纳", async () => {
    const emptyModels = createScriptedTestModels(() => ({ text: "" }));
    const orch = await PipaLocalOrchestrator.open({
      dbPath: ":memory:",
      masterSecret: SECRET,
      defaultModel: UNCONFIGURED_MODEL_REF,
      modelsForProject: () => emptyModels,
    });
    const app = createBunDaemonApp(orch, { masterSecret: SECRET });
    const rpc = makeRpc(app);

    try {
      const startRes = await rpc<{ traceUri: string }>("teach.start", {
        title: "周报数据汇总",
        projectId: "personal-ops",
      });
      const traceUri = startRes.body.result!.traceUri;
      await rpc("teach.step", { traceUri, kind: "note", detail: "先拉取 Jira 列表" });

      const draftRes = await rpc<TeachDraftResult>("teach.draft", { traceUri });
      expect(draftRes.status).toBe(200);
      expect(draftRes.body.result?.executed).toBe(false);
      expect(draftRes.body.result?.reason).toBe("model_unconfigured");
      expect(draftRes.body.result?.contentMd).toContain("先拉取 Jira 列表");
    } finally {
      await orch.close();
    }
  });

  test("3. 闲时 Skill 沉淀提案全闭环：扫描相似 TaskRun + 示教轨迹 -> 入 Inbox/Now -> OCC 采纳/冲突保护/丢弃防重复", async () => {
    let nowMs = Date.parse("2027-01-02T10:00:00+08:00");
    let skillDistillCalls = 0;
    let rewordDismissed = false;

    const releaseChecklistMd = buildSkillMarkdown({
      slug: "release-checklist",
      name: "发布前检查清单",
      description: "统一执行类型检查、构建、单测与 Evals 回归",
      injectMode: "on_demand",
      triggerScenarios: ["版本发布前", "合并主开发分支前"],
      bodyMd: "# 发布前检查清单\n\n1. `bun run check`\n2. `bun run build:web`\n3. `bun run eval`",
    });

    const noiseSkillMd = buildSkillMarkdown({
      slug: "temp-port-debug",
      name: "临时端口排查",
      description: "临时调试本地端口占用",
      injectMode: "on_demand",
      triggerScenarios: ["端口冲突时"],
      bodyMd: "# 临时端口排查\n\n- `lsof -i :7420`",
    });

    const updateExistingMd = buildSkillMarkdown({
      slug: "existing-ops",
      name: "运维巡检流程",
      description: "定期检查服务健康状态与日志",
      injectMode: "on_demand",
      triggerScenarios: ["每日巡检"],
      bodyMd: "# 运维巡检流程\n\n- 检查 `/healthz`\n- 补充检查 WAL 文件体积",
    });

    const models = createScriptedTestModels((ctx) => {
      if (ctx.systemText.includes("闲时记忆提炼分析器")) {
        return { text: JSON.stringify({ proposals: [] }) };
      }
      if (ctx.systemText.includes("闲时技能沉淀分析器")) {
        skillDistillCalls += 1;
        return {
          text: JSON.stringify({
            proposals: [
              {
                slug: "release-checklist",
                name: "发布前检查清单",
                description: "统一执行类型检查、构建、单测与 Evals 回归",
                triggerScenarios: ["版本发布前", "合并主开发分支前"],
                injectMode: "on_demand",
                rationale: "近期 3 次发布相关任务均重复执行相同检查流程且附有示教轨迹。",
                contentMd: releaseChecklistMd,
                sourceRefs: ["run_rel_1", "run_rel_2", "run_rel_3"],
              },
              {
                slug: "existing-ops",
                name: "运维巡检流程",
                description: "定期检查服务健康状态与日志",
                triggerScenarios: ["每日巡检"],
                injectMode: "on_demand",
                rationale: "基于近期任务补充 WAL 检查步骤。",
                contentMd: updateExistingMd,
                sourceRefs: ["run_rel_2"],
              },
              {
                slug: "temp-port-debug",
                name: rewordDismissed ? "改写标题：本地端口调试技巧" : "临时端口排查",
                description: "临时调试本地端口占用",
                triggerScenarios: ["端口冲突时"],
                injectMode: "on_demand",
                rationale: "尝试沉淀一次性调试流程。",
                contentMd: rewordDismissed
                  ? noiseSkillMd.replace("7420", "7420 / 5173")
                  : noiseSkillMd,
                sourceRefs: ["run_rel_1"],
              },
              {
                slug: "bad-no-refs",
                name: "无证据提案",
                rationale: "必须被代码过滤",
                contentMd: noiseSkillMd,
                sourceRefs: [],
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
      // 预置一个现有技能文档用于测试更新时的 OCC 冲突保护
      const initSkill = await orch.bb.write({
        uri: "bb://skills/existing-ops.md",
        title: "运维巡检流程",
        body: buildSkillMarkdown({
          slug: "existing-ops",
          name: "运维巡检流程",
          description: "定期检查服务健康状态与日志",
          bodyMd: "# 运维巡检流程\n\n- 检查 `/healthz`",
        }),
        tags: ["skill"],
        ifVersion: "new",
        updatedBy: "human",
      });
      expect(initSkill.ok).toBe(true);

      // 产生 3 条相似成功 TaskRun 与 1 条示教轨迹
      await orch.recordUserActivity(nowMs);
      for (const i of [1, 2, 3]) {
        const task = await orch.workspace.createTask({
          projectId: "personal-ops",
          title: `版本发布检查 #${i}`,
          actor: "human",
        });
        await orch.taskRuns.recordRun({
          id: `run_rel_${i}`,
          taskId: task.id,
          projectId: "personal-ops",
          focusId: `focus_${i}`,
          status: "done",
          requestText: "执行 check/build/eval",
          summary: "全部检查通过",
          outcomeAt: nowMs,
        });
      }
      await rpc("teach.start", { title: "发布检查演示", projectId: "personal-ops" });

      // 空闲未满 30m -> 不触发
      nowMs += 15 * MIN;
      await orch.tickAlarms(nowMs);
      expect(skillDistillCalls).toBe(0);

      // 空闲满 30m -> 触发沉淀，提案落入 Inbox 与 Now，绝不私写 bb://skills/*
      nowMs += 20 * MIN;
      await orch.tickAlarms(nowMs);
      expect(skillDistillCalls).toBe(1);
      expect(await orch.bb.read("bb://skills/release-checklist.md")).toBeNull();

      const listRes = await rpc<InboxItem[]>("inbox.items.list", {
        sourceKind: "skill_proposal",
        status: "new",
      });
      const proposals = listRes.body.result!;
      expect(proposals).toHaveLength(3);

      const nowRes = await rpc<{ skillProposals?: InboxItem[] }>("now.snapshot");
      expect(nowRes.body.result?.skillProposals).toHaveLength(3);

      // 技能提案不会混入任务规划
      const planGen = await rpc<{ queued: boolean }>("inbox.plans.generate");
      expect(planGen.body.result?.queued).toBe(false);

      // 冷却期内不重复触发
      nowMs += 45 * MIN;
      await orch.tickAlarms(nowMs);
      expect(skillDistillCalls).toBe(1);

      const releaseProp = proposals.find((p) => p.sourceRef === "bb://skills/release-checklist.md")!;
      const existingProp = proposals.find((p) => p.sourceRef === "bb://skills/existing-ops.md")!;
      const noiseProp = proposals.find((p) => p.sourceRef === "bb://skills/temp-port-debug.md")!;

      // Agent 越权采纳/丢弃必须 403
      expect(
        (await rpc("inbox.skillProposals.adopt", { id: releaseProp.id, actor: "agent" })).status,
      ).toBe(403);
      expect(
        (await rpc("inbox.skillProposals.dismiss", { id: noiseProp.id, actor: "agent" })).status,
      ).toBe(403);

      // 人类一键采纳新建技能并绑定到 writer 角色
      const adoptRes = await rpc<SkillProposalAdoptResult>(
        "inbox.skillProposals.adopt",
        { id: releaseProp.id, actor: "human", bindRoleIds: ["writer"] },
        "mut-adopt-skill-1",
      );
      expect(adoptRes.status).toBe(200);
      expect(adoptRes.body.result?.ok).toBe(true);
      if (adoptRes.body.result?.ok) {
        expect(adoptRes.body.result.entry.uri).toBe("bb://skills/release-checklist.md");
        expect(adoptRes.body.result.entry.rev).toBe(1);
        expect(adoptRes.body.result.item.status).toBe("promoted");
        const payload = adoptRes.body.result.item.rawPayload as SkillProposalPayload;
        expect(payload.adoption?.skillId).toBe(adoptRes.body.result.skill.id);

        const allSkills = (await rpc<Skill[]>("skills.list")).body.result!;
        expect(allSkills.some((s) => s.slug === "release-checklist")).toBe(true);
        const writer = (await rpc<AgentRole>("roles.get", { id: "writer" })).body.result!;
        expect(writer.skillIds).toContain(adoptRes.body.result.skill.id);
      }

      // OCC 冲突保护：并发人工修改 existing-ops 后采纳返回 VERSION_CONFLICT 不覆盖
      if (initSkill.ok) {
        await orch.bb.write({
          uri: "bb://skills/existing-ops.md",
          body: buildSkillMarkdown({
            slug: "existing-ops",
            name: "运维巡检流程",
            description: "人工修订版",
            bodyMd: "# 运维巡检流程\n\n- 人类刚修改的新规则",
          }),
          ifVersion: initSkill.entry.versionToken,
          updatedBy: "human",
        });
      }
      const conflictAdopt = await rpc<SkillProposalAdoptResult>(
        "inbox.skillProposals.adopt",
        { id: existingProp.id, actor: "human" },
        "mut-adopt-skill-conflict",
      );
      expect(conflictAdopt.body.result?.ok).toBe(false);
      if (conflictAdopt.body.result && !conflictAdopt.body.result.ok) {
        expect(conflictAdopt.body.result.code).toBe("VERSION_CONFLICT");
        expect(conflictAdopt.body.result.latestRev).toBe(2);
      }
      expect((await orch.bb.read("bb://skills/existing-ops.md"))?.entry.body).toContain("人类刚修改的新规则");

      // 人类丢弃 noise 提案 -> 留痕归档且不可物理删除
      const dismissRes = await rpc<InboxItem>(
        "inbox.skillProposals.dismiss",
        { id: noiseProp.id, actor: "human", reason: "一次性调试无需沉淀" },
        "mut-dismiss-skill-1",
      );
      expect(dismissRes.body.result?.status).toBe("dismissed");
      await expect(orch.db.run("DELETE FROM inbox_items WHERE id = ?", [noiseProp.id])).rejects.toThrow(
        "IMMUTABLE_ARCHIVE",
      );

      // 冷却后再次触发（即使模型改写标题与正文），同目标同来源的已忽略提案绝不重复打扰
      rewordDismissed = true;
      nowMs += 3 * HOUR;
      const followTask = await orch.workspace.createTask({
        projectId: "personal-ops",
        title: "版本发布检查 #4",
        actor: "human",
      });
      await orch.taskRuns.recordRun({
        id: "run_rel_4",
        taskId: followTask.id,
        projectId: "personal-ops",
        focusId: "focus_4",
        status: "done",
        requestText: "执行检查",
        summary: "通过",
        outcomeAt: nowMs,
      });
      await orch.recordUserActivity(nowMs);
      nowMs += 35 * MIN;
      await orch.tickAlarms(nowMs);
      expect(skillDistillCalls).toBe(2);

      const allNoiseProps = (
        await rpc<InboxItem[]>("inbox.items.list", { sourceKind: "skill_proposal" })
      ).body.result!.filter((i) => i.sourceRef === "bb://skills/temp-port-debug.md");
      expect(allNoiseProps).toHaveLength(1);
      expect(allNoiseProps[0]?.status).toBe("dismissed");
    } finally {
      await orch.close();
    }
  });
});
