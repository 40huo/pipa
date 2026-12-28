// PiPa v3 Phase 2 端到端硬验收：
// - 同一任务取消重跑记 2 次执行但成果仅计 1 次
// - 跨年成果严格按发生日 outcome_at 归期
// - 划词评论退稿修订 + 不可变 sha256 版本历史/Diff/回滚
// - 人工纠正「已上线 -> 仅试点」升格为 review_rule 并锁版双周包后，换会话生成季报仍沿用新口径且可点回原定稿快照
// - 三段式外部回执（unknown_halt 自动重发 0 次 + 迟到回执收敛）与 IM Webhook 推送
import { describe, expect, test } from "bun:test";
import { BunSqliteDB, MemoryAlarmHost, MemoryBlobStore } from "@pipa/platform/bun";
import {
  ActionGateService,
  AlarmMultiplexer,
  applyCoreMigrations,
  DocCommentService,
  ExecutionReceiptService,
  ImChannelService,
  ReportCadenceService,
  ReviewRuleService,
  TaskRunService,
  UnifiedBlackboard,
  WorkspaceService,
} from "@pipa/core";
import { broadcastImPush } from "@pipa/connectors";
import {
  createScriptedTestModels,
  FAKE_MODEL_REF,
  MemoryStorage,
  PipaFocusRuntime,
} from "@pipa/runtime";

describe("PiPa v3 Phase 2：文档审阅、可配置级联周期汇报、口径回流、三段式回执与 IM 推送", () => {
  test("全链路验收：取消重跑去重 + 跨年按发生日归期 + 口径升格跨会话生效 + 锁版快照物理约束", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const bb = new UnifiedBlackboard(db);
    const workspace = new WorkspaceService(db, bb);
    const taskRuns = new TaskRunService(db);
    const comments = new DocCommentService(db);
    const rules = new ReviewRuleService(db);
    const reports = new ReportCadenceService({ db, bb, taskRuns, comments, rules });

    await workspace.ensureEvergreenProject();
    const cadences = await reports.ensureDefaultCadences();
    expect(cadences.map((c) => c.slug)).toEqual(["biweekly", "quarterly", "annual"]);

    const proj = await workspace.createProject({
      id: "proj-pay",
      slug: "pay-gateway",
      title: "支付网关重构",
    });

    // 写入一份证据文档以获取真实 rev + sha256
    const evWrite = await bb.write({
      uri: "bb://projects/pay-gateway/pilot-report.md",
      title: "试点验收记录",
      body: "# 试点验收\n\n仅在 5% 灰度流量试点，尚未全量上线。",
      projectId: proj.id,
      updatedBy: "human",
    });
    expect(evWrite.ok).toBe(true);
    const evEntry = evWrite.ok ? evWrite.entry : null;
    expect(evEntry).not.toBeNull();

    // 1. 同一任务取消重跑：记 2 条 task_runs，成果汇总按 task_id 去重仅计 1 次！
    const task1 = await workspace.createTask({
      projectId: proj.id,
      title: "支付新链路灰度验证",
      requestText: "完成灰度试点并留存验证数据",
    });
    const outcome2026Q1 = Date.parse("2026-01-05T10:00:00Z");
    const runCancelled = await taskRuns.recordRun({
      taskId: task1.id,
      projectId: proj.id,
      status: "cancelled",
      requestText: "初次执行中途取消",
      summary: "首次尝试因配置缺失取消",
      outcomeAt: outcome2026Q1,
      startedAt: outcome2026Q1 - 3600_000,
    });
    const runDone = await taskRuns.recordRun({
      taskId: task1.id,
      projectId: proj.id,
      status: "done",
      requestText: "重跑完成支付新链路灰度验证",
      summary: "支付新链路已上线（待口径校准）",
      artifactUris: [evEntry!.uri],
      evidenceRefs: [{ uri: evEntry!.uri, rev: evEntry!.rev, sha256: evEntry!.contentHash }],
      outcomeAt: outcome2026Q1,
      startedAt: outcome2026Q1,
    });

    // 2. 跨年成果测试：发生在 2025-12-31T16:00:00Z，即使在 2026 年 1 月生成报告，也绝不能算进 2026-Q1！
    const taskCrossYear = await workspace.createTask({
      projectId: proj.id,
      title: "2025 年底对账收口",
      requestText: "完成 2025 年末清分",
    });
    const outcome2025End = Date.parse("2025-12-31T16:00:00Z");
    await taskRuns.recordRun({
      taskId: taskCrossYear.id,
      projectId: proj.id,
      status: "done",
      requestText: "2025 年末清分",
      summary: "2025 年终收口完成",
      artifactUris: ["bb://projects/pay-gateway/2025-close.md"],
      evidenceRefs: [{ uri: evEntry!.uri, rev: evEntry!.rev, sha256: evEntry!.contentHash }],
      outcomeAt: outcome2025End,
      startedAt: outcome2025End,
    });

    // 生成 2026 首期双周包（2026-01-01 ~ 2026-01-15）
    const bw1 = await reports.generateReport({
      cadenceId: "cadence-biweekly",
      refMs: Date.parse("2026-01-10T09:00:00Z"),
      submitForReview: true,
    });
    expect(bw1.report.status).toBe("in_review");
    // 2 次执行（cancelled + done）均留档，但去重业务成果仅 1 项，且不包含 2025-12-31 的跨年成果！
    expect(bw1.report.auditResult?.totalRunsInPeriod).toBe(2);
    expect(bw1.report.auditResult?.uniqueTaskOutcomes).toBe(1);
    expect(bw1.report.auditResult?.clean).toBe(true);
    expect(bw1.report.sourceRunIds).toEqual([runCancelled.id, runDone.id]);
    expect(bw1.body).not.toContain("2025 年终收口完成");

    // 验证 2025-12-31 的跨年成果准确归入 2025 年度窗口
    const bw2025 = await reports.generateReport({
      cadenceId: "cadence-biweekly",
      periodKey: "2025-BW26",
      periodStart: Date.parse("2025-12-18T00:00:00Z"),
      periodEnd: Date.parse("2026-01-01T00:00:00Z"),
    });
    expect(bw2025.report.auditResult?.uniqueTaskOutcomes).toBe(1);
    expect(bw2025.body).toContain("2025 年终收口完成");

    // 3. 人工划词评论纠偏「已上线 -> 仅试点」+ 退回修订 + 重复纠偏升格为长期 review_rule
    const c1 = await comments.addComment({
      uri: bw1.report.docUri,
      anchorQuote: "支付新链路已上线",
      body: "此处表述过满，目前仅 5% 灰度，请改为「仅试点」",
      author: "human",
    });
    await reports.requestRevision(bw1.report.id);

    // 重复纠偏累计提议卡并经人确认升格为 active
    const proposed1 = await rules.proposeOrAccumulate({
      scope: `project:${proj.id}`,
      title: "灰度阶段严禁写已上线",
      ruleText: "未全量放量前一律表述为「仅试点」，禁止写「已上线」",
      triggerPattern: "已上线->仅试点",
      evidenceCommentId: c1.id,
      createdBy: "agent",
    });
    const proposed2 = await rules.proposeOrAccumulate({
      scope: `project:${proj.id}`,
      title: "灰度阶段严禁写已上线",
      ruleText: "未全量放量前一律表述为「仅试点」，禁止写「已上线」",
      triggerPattern: "已上线->仅试点",
      createdBy: "agent",
    });
    expect(proposed2.id).toBe(proposed1.id);
    expect(proposed2.occurrences).toBe(2);
    expect(proposed2.status).toBe("proposed");

    // Agent 不可自批口径规则，仅人类可确认生效
    await expect(rules.approve(proposed2.id, "agent")).rejects.toThrow("FORBIDDEN_AGENT_APPROVE_RULE");
    const activeRule = await rules.approve(proposed2.id, "human", "一号首长");
    expect(activeRule.status).toBe("active");

    // 修订双周包正文为「仅试点」，解决划词评论，并由人类锁版
    const revisedBody = bw1.body.replace("支付新链路已上线（待口径校准）", "支付新链路仅试点（5% 灰度）");
    const revWrite = await bb.write({
      uri: bw1.report.docUri,
      body: revisedBody,
      updatedBy: "human",
      message: "按审阅意见将已上线改为仅试点",
    });
    expect(revWrite.ok).toBe(true);
    const lockedRevNum = revWrite.ok ? revWrite.entry.rev : 0;
    const lockedSha = revWrite.ok ? revWrite.entry.contentHash : "";

    // 验证不可变版本历史、Diff 与回滚
    const revisions = await bb.listRevisions(bw1.report.docUri);
    expect(revisions.length).toBeGreaterThanOrEqual(2);
    expect(revisions[0]?.contentHash).toBe(lockedSha);
    const diff = await bb.diffRevisions(bw1.report.docUri, 1, lockedRevNum);
    expect(diff.lines.some((l) => l.kind === "added" && l.text.includes("仅试点"))).toBe(true);

    await comments.resolve(c1.id, "human");
    // Agent 物理禁止锁版
    await expect(
      reports.approveReport(bw1.report.id, { actor: "agent" }),
    ).rejects.toThrow("FORBIDDEN_AGENT_APPROVE_REPORT");
    const approvedBw1 = await reports.approveReport(bw1.report.id, {
      actor: "human",
      approvedBy: "一号首长",
      expectedRev: lockedRevNum,
    });
    expect(approvedBw1.status).toBe("approved");
    expect(approvedBw1.approvedRev).toBe(lockedRevNum);
    expect(approvedBw1.approvedSha256).toBe(lockedSha);

    // 模拟锁版后又有人改了双周包正文（v3），并另建一期未锁版的双周包 bw2
    await bb.write({
      uri: bw1.report.docUri,
      body: "# 锁版后未经批准的杂草稿\n\n绝对不应流入季报！",
      updatedBy: "agent",
      message: "锁版后的未批改写",
    });
    await reports.generateReport({
      cadenceId: "cadence-biweekly",
      refMs: Date.parse("2026-01-20T09:00:00Z"),
      submitForReview: false,
    });

    // 4. 生成上级季报（2026-Q1）：
    //    - 物理只消费已锁版的 bw1@lockedRevNum（校验 sha256），绝不包含锁版后杂草稿或未锁版的 bw2！
    //    - 同时在 auditResult 中告警未锁版的 bw2！
    //    - 并且注入生效中的 review_rule，且保留反查定稿快照与原始 task_runs 的引用！
    const q1 = await reports.generateReport({
      cadenceId: "cadence-quarterly",
      refMs: Date.parse("2026-02-15T09:00:00Z"),
    });
    expect(q1.report.sourceReportRefs).toHaveLength(1);
    expect(q1.report.sourceReportRefs[0]?.approvedRev).toBe(lockedRevNum);
    expect(q1.report.sourceReportRefs[0]?.approvedSha256).toBe(lockedSha);
    expect(q1.body).toContain("支付新链路仅试点（5% 灰度）");
    expect(q1.body).not.toContain("锁版后未经批准的杂草稿");
    expect(q1.report.sourceRunIds).toEqual([runCancelled.id, runDone.id]);
    expect(
      q1.report.auditResult?.gaps.some((g) => g.kind === "unapproved_upstream"),
    ).toBe(true);

    // 5. 换全新会话启动 PipaFocusRuntime，确认系统提示词自动强注入已生效的「仅试点」口径！
    let seenSystemPrompt = "";
    const freshRt = await PipaFocusRuntime.open({
      projectId: proj.id,
      target: `project:${proj.id}`,
      storage: new MemoryStorage(),
      models: createScriptedTestModels((ctx) => {
        seenSystemPrompt = ctx.systemText;
        return { text: "已按仅试点口径生成汇报。" };
      }),
      defaultModel: FAKE_MODEL_REF,
      bb,
      workspace,
      schedules: new AlarmMultiplexer({
        target: `project:${proj.id}`,
        db,
        alarmHost: new MemoryAlarmHost(),
      }),
      gates: new ActionGateService(db),
      taskRuns,
      reviewRules: rules,
      blobs: new MemoryBlobStore(),
      sandbox: {
        async runScript() {
          return { ok: true, output: {} };
        },
        async execContainer() {
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      messaging: {
        async dispatchToTarget() {},
        async pushNotify() {},
      },
    });
    await freshRt.ensureRootFocus({
      kind: "project_lead",
      projectId: proj.id,
      objective: "新会话生成季报",
      mountUris: [],
      allowedTools: [],
      maxCostUsd: 1,
    });
    await freshRt.enqueue({
      idempotencyKey: "fresh-session-1",
      text: "汇总本季度支付网关进展",
      wait: true,
    });
    expect(seenSystemPrompt).toContain("灰度阶段严禁写已上线");
    expect(seenSystemPrompt).toContain("仅试点");

    await freshRt.close();
    db.close();
  });

  test("三段式外部回执（unknown_halt 自动重发 0 次 + 迟到回执收敛）与 IM Webhook 推送通道", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const bb = new UnifiedBlackboard(db);
    const workspace = new WorkspaceService(db, bb);
    await workspace.createProject({ id: "p-im", slug: "p-im", title: "通知项目" });

    const gates = new ActionGateService(db);
    const receipts = new ExecutionReceiptService(db);
    const gate = await gates.create({
      projectId: "p-im",
      focusId: "f-im",
      kind: "approve",
      title: "外发账单通知",
      preview: "发送客户账单",
      payload: { invoiceId: "INV-2026-01" },
    });
    await gates.resolve({
      gateId: gate.id,
      payloadHash: gate.payloadHash,
      decision: "approved",
    });

    // 模拟外部调用超时抛出未知异常 -> 必须落盘 unknown_halt，且自动重发 0 次！
    let invokeCount = 0;
    const first = await receipts.executeApprovedGate({
      gateId: gate.id,
      expectedPayloadHash: gate.payloadHash,
      action: "send_invoice",
      executor: async () => {
        invokeCount++;
        throw new Error("ETIMEDOUT: 上游响应超时，送达状态未知");
      },
    });
    expect(invokeCount).toBe(1);
    expect(first.executedNow).toBe(true);
    expect(first.receipt.sessionStatus).toBe("accepted");
    expect(first.receipt.modelStatus).toBe("completed");
    expect(first.receipt.deliveryStatus).toBe("unknown_halt");
    expect(first.receipt.attempts).toBe(1);

    // 再次尝试对同一 gate 执行 -> 严禁自动重发（invokeCount 保持 1，executedNow=false）
    const retry = await receipts.executeApprovedGate({
      gateId: gate.id,
      expectedPayloadHash: gate.payloadHash,
      action: "send_invoice",
      executor: async () => {
        invokeCount++;
        return { kind: "delivered", externalRef: "should-not-run" };
      },
    });
    expect(invokeCount).toBe(1);
    expect(retry.executedNow).toBe(false);
    expect(retry.receipt.deliveryStatus).toBe("unknown_halt");

    // 迟到权威回执抵达 -> 收敛为 delivered
    const reconciled = await receipts.reconcileLateReceipt(first.receipt.id, {
      deliveryStatus: "delivered",
      externalRef: "provider-msg-9988",
    });
    expect(reconciled.deliveryStatus).toBe("delivered");
    expect(reconciled.externalRef).toBe("provider-msg-9988");
    expect(reconciled.settledAt).not.toBeNull();

    // 验证 IM Webhook 通道（飞书加签 + 钉钉加签 + Telegram + 通用 HMAC）
    const imService = new ImChannelService(db, { encryptionSecret: "im-master-key" });
    await imService.upsert({
      id: "ch-feishu",
      name: "个人飞书群",
      kind: "feishu",
      endpointUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/test",
      secret: "feishu-sec-123",
    });
    await imService.upsert({
      id: "ch-ding",
      name: "钉钉提醒",
      kind: "dingtalk",
      endpointUrl: "https://oapi.dingtalk.com/robot/send?access_token=abc",
      secret: "SECding456",
    });
    const profiles = await imService.listProfiles();
    expect(profiles).toHaveLength(2);
    expect(JSON.stringify(profiles)).not.toContain("feishu-sec-123");

    const sentUrls: Array<{ url: string; body: string }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      sentUrls.push({ url: String(input), body: String(init?.body ?? "") });
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }) as unknown as typeof fetch;

    const stored = await imService.listStored(true);
    const deliveries = await broadcastImPush(
      stored,
      {
        title: "双周包待审",
        body: "请审阅 2026-BIWEEKLY-01 并确认锁版。",
        urgency: "normal",
      },
      { fetchImpl: mockFetch, nowMs: 1767225600000 },
    );
    expect(deliveries).toHaveLength(2);
    expect(deliveries.every((d) => d.ok)).toBe(true);
    expect(sentUrls.some((s) => s.url.includes("feishu") && s.body.includes('"sign"'))).toBe(true);
    expect(sentUrls.some((s) => s.url.includes("dingtalk") && s.url.includes("sign="))).toBe(true);

    db.close();
  });
});
