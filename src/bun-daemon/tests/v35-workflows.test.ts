import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ServerWebSocket } from "bun";
import type { V35RpcMethods, WorkflowFrame, WakeupInput } from "@pipa/protocol";
import { createScriptedTestModels } from "@pipa/runtime";
import { applyCoreMigrations } from "@pipa/core";
import { createBunDaemonServer, type DaemonWsData } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

const secret = "test-master-v35";
function client(o: PipaLocalOrchestrator) {
  const { app, hub } = createBunDaemonServer(o, { masterSecret: secret });
  const frames: WorkflowFrame[] = [];
  hub.onOpen({ data: { kind: "client" }, send: (v: string) => frames.push(JSON.parse(v)) } as unknown as ServerWebSocket<DaemonWsData>);
  async function call(method: string, params: unknown, clientMutationId: string = crypto.randomUUID()) {
    const res = await app.request("/rpc", {
      method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ id: crypto.randomUUID(), method, params, clientMutationId }),
    });
    return { status: res.status, ...await res.json() as { ok: boolean; result: unknown; error?: { code: string; message: string } } };
  }
  async function rpc<K extends keyof V35RpcMethods>(method: K, p: V35RpcMethods[K]["params"], key?: string) {
    const response = await call(method, p, key);
    if (!response.ok) throw new Error(response.error?.message);
    return response.result as V35RpcMethods[K]["result"];
  }
  function ingest(id: string, body: unknown, token = secret) {
    return app.request(`/api/inbox/ingest/${id}`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  return { rpc, call, ingest, frames };
}

test("v3.5 定时采集、独立令牌去重、规划轮次只能保存草案、分批改派与自动转化", async () => {
  let now = Date.parse("2026-01-01T00:29:00Z");
  let a = "", b = "", m = "";
  let collections = 0;
  const o = await PipaLocalOrchestrator.open({
    now: () => now,
    modelsForProject: () => createScriptedTestModels(ctx => {
      if (ctx.messages.findLast(msg => msg.role !== "system")?.role !== "user") return { text: "已归档" };
      if (ctx.systemText.includes("inbox.collect")) {
        collections++;
        return { toolCalls: [{ name: "inbox_add_item", id: "collect", arguments: {
          title: "调研条目", dedupeKey: "upstream-1", bodyMd: "Authorization: Bearer fake-collector",
        } }] };
      }
      if (ctx.systemText.includes("inbox.plan")) return { toolCalls: [
        { name: "manage_task", id: "unauthorized", arguments: { action: "create", title: "偷偷派发" } },
        { name: "inbox_save_plan", id: "draft", arguments: {
          title: "批次", summaryMd: "合并同一线索", proposedActions: [
            { id: "group", title: "交付", inboxItemIds: [a, b], priority: "high", reason: "同一事项", needsHumanDecision: true },
            { id: "manual", title: "沟通", inboxItemIds: [m], reason: "需确认", needsHumanDecision: false },
          ],
        } },
      ] };
      return { text: "完成" };
    }),
  });
  try {
    const { rpc, ingest, call, frames } = client(o);
    const source = await rpc("inbox.collectors.upsert", {
      kind: "scheduled_agent", name: "调研", roleId: "researcher", collectorPrompt: "读取经授权的上游",
      scheduleExpr: "30 8 * * *", timezone: "Asia/Shanghai",
    });
    expect(source.nextRunAt).toBe(now + 60_000);
    await rpc("inbox.plans.schedule.set", { scheduleExpr: "0 9 * * *" });
    now += 60_000;
    await Promise.all([o.tickAlarms(), o.tickAlarms()]);
    await o.waitAllIdle();
    expect(collections).toBe(1);
    const [entry] = await rpc("inbox.items.list", {});
    expect(entry).toMatchObject({ sourceKind: "scheduled_agent", collectorId: source.id, trustLevel: "external_untrusted" });
    expect(entry!.bodyMd).toBe("Authorization: Bearer fake-collector");
    a = entry!.id;
    const job = await rpc("inbox.collectors.runNow", { id: source.id }, "collect-again");
    expect(await rpc("inbox.collectors.runNow", { id: source.id }, "collect-again")).toEqual(job);
    await o.waitAllIdle();
    expect(collections).toBe(2);
    expect(await rpc("inbox.items.list", {})).toHaveLength(1);

    const token = "fake-inbound-limited";
    const webhook = await rpc("inbox.collectors.upsert", { kind: "webhook", name: "外部", webhookToken: token });
    expect(webhook.hasWebhookToken).toBeTrue();
    expect(JSON.stringify(webhook)).not.toContain(token);
    const body = { title: "外部工单 sk-test-title", dedupe_key: "upstream-1", trustLevel: "human", status: "promoted",
      body_md: "    Authorization: Bearer mock-body\n",
      raw_payload: { token: "mock-token", nested: [{ headers: { "X-Api-Key": "mock-key" }, message: "password=demo" }] },
      external_url: "https://example.org/42?token=mock-link&sig=a%2Fb#context" };
    expect((await ingest(webhook.id, body, "invalid")).status).toBe(401);
    for (const external_url of ["file:///etc/hosts", "https://user:pw@example.org/42"]) {
      expect((await ingest(webhook.id, { ...body, external_url }, token)).status).toBe(400);
    }
    const oversized = { ...body, raw_payload: { token: "x".repeat(64000) } };
    expect((await ingest(webhook.id, oversized, token)).status).toBe(400);
    const responses = await Promise.all([ingest(webhook.id, body, token), ingest(webhook.id, body)]);
    expect(responses.map(r => r.status)).toEqual([200, 200]);
    expect(await responses[0]!.json()).toEqual(await responses[1]!.json());
    const external = await rpc("inbox.items.list", { collectorId: webhook.id });
    expect(external).toHaveLength(1);
    expect(external[0]).toMatchObject({
      status: "new", trustLevel: "external_untrusted", title: body.title, bodyMd: body.body_md,
      rawPayload: body.raw_payload, externalUrl: body.external_url,
    });
    expect(JSON.stringify(external)).not.toMatch(/已隐藏|已脱敏/);
    b = external[0]!.id;
    m = (await rpc("inbox.items.create", { title: "自己记录" })).id;
    await rpc("inbox.items.snooze", { id: m, snoozeUntil: now + 60_000 });
    expect((await rpc("now.snapshot", {})).inboxNewCount).toBe(2);
    now += 30 * 60_000;
    await o.tickAlarms();
    await o.waitAllIdle();
    const [plan] = await rpc("inbox.plans.list", {});
    expect(plan).toMatchObject({ status: "draft", createdByThreadId: "concierge", planDate: "2026-01-01" });
    expect(await rpc("tasks.list", {})).toHaveLength(0);
    expect((await rpc("now.snapshot", {})).pendingTasks).toHaveLength(0);
    expect(await rpc("now.snapshot", {})).toMatchObject({ inboxNewCount: 0, pendingPlansCount: 1 });
    expect((await rpc("inbox.plans.generate", {})).queued).toBeFalse();
    const target = await rpc("projects.create", { title: "上线" });
    const input = { planId: plan!.id, actions: [{ actionId: "group", projectId: target.id, stages: [
      { stage: 2, tasks: [{ title: "复核", requiresHumanReview: true }] },
      { stage: 1, tasks: [{ title: "开发", roleId: "writer", dispatchMode: "direct_worker" as const }] },
    ] }] };
    const before = (await rpc("tasks.list", {})).length;
    await expect(rpc("inbox.plans.promote", { ...input, actions: [...input.actions,
      { actionId: "manual", projectId: "missing" }] })).rejects.toThrow("项目");
    expect(await rpc("tasks.list", {})).toHaveLength(before);
    const promoted = await rpc("inbox.plans.promote", input, "confirm");
    expect((await rpc("inbox.plans.promote", input, "confirm"))).toEqual(promoted);
    expect((await call("inbox.plans.promote", input)).status).toBe(409);
    expect(promoted.plan.status).toBe("partially_promoted");
    expect(promoted.tasks).toHaveLength(3);
    expect(promoted.tasks[0]).toMatchObject({ projectId: target.id, priority: "high" });
    expect(promoted.tasks[2]).toMatchObject({ requiresHumanReview: true, blockedCount: 1 });
    await o.waitAllIdle();
    const ref = await rpc("tasks.get", { id: promoted.tasks[0]!.id });
    expect(ref?.originIntentRef?.actorKind).toBe("external");
    expect(ref?.task.requestText).toContain(body.external_url);
    expect(ref?.task.requestText).toContain("Bearer mock-body");
    expect((await rpc("inbox.items.list", { status: "promoted" })).map(i => i.promotedTaskId))
      .toEqual([promoted.tasks[0]!.id, promoted.tasks[0]!.id]);
    const remaining = await rpc("inbox.plans.promote", { planId: plan!.id,
      actions: [{ actionId: "manual", roleId: "writer", dispatchMode: "direct_worker" }] });
    expect(remaining.plan.status).toBe("approved");
    await o.waitAllIdle();
    expect((await rpc("tasks.get", { id: remaining.tasks[0]!.id }))?.runs).toHaveLength(1);
    expect((await rpc("now.snapshot", {})).pendingPlansCount).toBe(0);

    await rpc("inbox.collectors.upsert", { id: webhook.id, autoPromote: true, webhookToken: "replacement" });
    const auto = { title: "自动归类", dedupe_key: "new", projectId: target.id, roleId: "writer", dispatchMode: "direct_worker" };
    expect((await ingest(webhook.id, auto, token)).status).toBe(401);
    expect((await ingest(webhook.id, auto, "replacement")).status).toBe(200);
    await o.waitAllIdle();
    const [direct] = await rpc("inbox.items.list", { collectorId: webhook.id });
    expect(direct!.status).toBe("promoted");
    expect((await rpc("tasks.get", { id: direct!.promotedTaskId! }))?.task)
      .toMatchObject({ projectId: "personal-ops", dispatchMode: "auto_lead", roleId: "concierge" });
    await rpc("inbox.collectors.delete", { id: webhook.id });
    expect((await ingest(webhook.id, auto)).status).toBe(401);
    expect(await rpc("inbox.items.list", { collectorId: webhook.id })).toHaveLength(2);
    await expect(o.db.run("DELETE FROM inbox_items")).rejects.toThrow("IMMUTABLE_ARCHIVE");
    expect(frames.some(f => f.type === "inbox.updated" && f.entity === "plan")).toBeTrue();
  } finally { await o.close(); }
});

test("v3.5 混合 DAG 拒环、无阶段并行、待审唤醒、主管放行与人工卡点", async () => {
  let first = "", risk = "", parent = "", other = "";
  const deliveries: string[] = [];
  const o = await PipaLocalOrchestrator.open({
    modelsForProject: () => createScriptedTestModels(ctx => {
      if (ctx.messages.findLast(m => m.role !== "system")?.role !== "user") return { text: "处理完毕" };
      deliveries.push(ctx.systemText);
      if (ctx.systemText.includes("wakeup.fired")) return { toolCalls: [
        { id: "ok", name: "manage_task", arguments: { id: first, action: "approve_subtask" } },
        { id: "reject", name: "manage_task", arguments: { id: risk, action: "complete_subtask" } },
        { id: "reset", name: "manage_task", arguments: { id: risk, action: "update", requiresHumanReview: false } },
        { id: "root", name: "manage_task", arguments: { id: parent, action: "approve_subtask" } },
        { id: "foreign", name: "manage_task", arguments: { id: other, action: "approve_subtask" } },
      ] };
      return { text: "已执行" };
    }),
  });
  try {
    const { rpc, call, frames } = client(o);
    const projectId = (await rpc("projects.create", { title: "有主管", leadRoleId: "writer" })).id;
    const make = async (title: string, stage?: number, review = false) => (await rpc("tasks.create", {
      title, projectId, parentTaskId: parent || undefined, dispatchMode: "backlog_only", stage, requiresHumanReview: review,
    })).id;
    const another = await rpc("tasks.create", { title: "别的项目", dispatchMode: "backlog_only" });
    other = (await rpc("tasks.create", { title: "别的子任务", parentTaskId: another.id, dispatchMode: "backlog_only" })).id;
    await rpc("tasks.update", { id: other, status: "in_review" });
    parent = await make("主任务");
    first = await make("可验收", 1);
    risk = await make("高风险", 1, true);
    const loose = await make("无阶段");
    const second = await rpc("tasks.create", { title: "第二阶段", projectId, parentTaskId: parent, stage: 2,
      roleId: "researcher", dispatchMode: "direct_worker", blockedBy: [loose] });
    expect(second.blockedCount).toBe(3);
    expect(second.blockedBy?.map(b => b.via).sort()).toEqual(["manual", "stage", "stage"]);
    expect((await call("tasks.dependencies.add", { taskId: first, blockedByTaskId: second.id })))
      .toMatchObject({ status: 400, error: { code: "DEPENDENCY_CYCLE" } });
    expect((await call("tasks.update", { id: loose, stage: 3 })).status).toBe(400);
    expect((await call("tasks.create", { title: "孙", projectId, parentTaskId: first })).status).toBe(400);
    expect((await call("tasks.rerun", { id: second.id })).status).toBe(400);
    await rpc("tasks.dependencies.add", { taskId: risk, blockedByTaskId: loose });
    await expect(rpc("tasks.dependencies.add", { taskId: loose, blockedByTaskId: risk })).rejects.toThrow("环");
    await rpc("tasks.dependencies.remove", { taskId: risk, blockedByTaskId: loose });
    const wake = await rpc("wakeups.create", { kind: "condition", title: "阶段验收", targetKind: "task_lead",
      targetId: parent, instructionMd: "请验收", conditionType: "until_children_done",
      conditionConfig: { parentTaskId: parent, upToStage: 1 } });
    await rpc("tasks.update", { id: parent, status: "in_review" });
    await rpc("tasks.update", { id: first, status: "in_review" });
    expect((await rpc("wakeups.get", { id: wake.id }))?.status).toBe("active");
    const run = await o.taskRuns.startRun({ taskId: risk, projectId, requestText: "复核" });
    await o.taskRuns.finishRun(run.id, { status: "done", summary: "已交付" });
    await o.waitAllIdle();
    expect((await rpc("wakeups.get", { id: wake.id }))?.status).toBe("fired");
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toContain("项目主管");
    expect((await rpc("tasks.get", { id: first }))?.task.status).toBe("done");
    for (const id of [risk, parent, other]) expect((await rpc("tasks.get", { id }))?.task.status).toBe("in_review");
    expect((await call("tasks.update", { id: parent, status: "done", actor: "agent" })).status).toBe(403);
    expect((await rpc("tasks.get", { id: risk }))?.task.requiresHumanReview).toBeTrue();
    await rpc("tasks.update", { id: loose, status: "cancelled" });
    await o.waitAllIdle();
    expect((await rpc("tasks.get", { id: second.id }))?.task.blockedCount).toBe(1);
    expect(await o.taskRuns.listRuns({ taskId: second.id })).toHaveLength(0);
    await call("tasks.complete", { id: risk });
    await o.waitAllIdle();
    const groups = await rpc("tasks.children", { parentTaskId: parent });
    expect(groups.stages.map(g => [g.stage, g.total, g.done])).toEqual([[1, 2, 2], [2, 1, 0]]);
    expect(groups.unstaged.map(t => t.id)).toEqual([loose]);
    expect(groups.stages[1]!.tasks[0]).toMatchObject({ blockedCount: 0, status: "in_review" });
    expect(await o.taskRuns.listRuns({ taskId: second.id })).toHaveLength(1);
    expect(frames.some(f => f.type === "task.updated" && f.taskId === second.id)).toBeTrue();
    expect(frames.filter(f => f.type === "wakeup.fired")).toHaveLength(1);
  } finally { await o.close(); }
});

test("v3.5 条件、阻塞、阶段和时间唤醒同事务落盘，重启前后同一事件只注入一次", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-35-"));
  let now = 1_800_000_000_000;
  const seen: string[] = [];
  const options = {
    dbPath: join(dir, "core.db"), piDir: dir, now: () => now,
    modelsForProject: () => createScriptedTestModels(ctx => {
      const last = ctx.messages.findLast(msg => msg.role === "user");
      seen.push(JSON.stringify(last?.content));
      return { text: "收到唤醒" };
    }),
  };
  let o = await PipaLocalOrchestrator.open({ ...options, deferDeliveryToOutbox: true });
  try {
    const { rpc, call } = client(o);
    const make = (title: string) => rpc("tasks.create", { title, dispatchMode: "backlog_only" });
    const [a, b, c] = await Promise.all([make("A"), make("B"), make("C")]);
    const base = { title: "完成后汇总", instructionMd: "汇总前两项", targetKind: "global_chat" as const };
    const pair: WakeupInput = { ...base, kind: "condition", conditionType: "until_tasks",
      conditionConfig: { taskIds: [a.id, b.id], targetState: "done" } };
    const rule = await rpc("wakeups.create", pair, "pair");
    expect(rule.expiresAt).toBe(now + 48 * 3_600_000);
    expect(await rpc("wakeups.create", pair, "pair")).toEqual(rule);
    expect((await call("wakeups.create", { ...pair, title: "不同" }, "pair")).status).toBe(409);
    const early = await rpc("wakeups.create", { ...pair, instructionMd: "遇阻",
      conditionConfig: { taskIds: [b.id, c.id], wakeOnBlocked: true } });
    const timer = await rpc("wakeups.create", { ...base, kind: "one_shot", fireAt: now + 5000, instructionMd: "时间到" });
    const expired = await rpc("wakeups.create", { ...pair, expiresAt: now + 2000, conditionType: "until_task",
      conditionConfig: { taskId: c.id } });
    expect((await rpc("now.snapshot", {})).activeWakeupsCount).toBe(4);
    await rpc("tasks.update", { id: a.id, status: "done" });
    await rpc("tasks.update", { id: b.id, status: "in_review" });
    expect(await o.outbox.listPending()).toHaveLength(0);
    const run = await o.taskRuns.startRun({ taskId: c.id, projectId: c.projectId, requestText: "C" });
    await o.taskRuns.finishRun(run.id, { status: "failed", summary: "遇阻" });
    expect(await rpc("wakeups.events", { wakeupId: early.id })).toMatchObject([{ kind: "fired", facts: { reason: "blocked" } }]);
    await o.db.exec(`CREATE TEMP TRIGGER deny_wake BEFORE INSERT ON outbox WHEN NEW.event_type='wakeup.fired'
      BEGIN SELECT RAISE(ABORT,'模拟断电'); END`);
    await expect(rpc("tasks.update", { id: b.id, status: "done" }, "finish")).rejects.toThrow("模拟断电");
    expect((await rpc("tasks.get", { id: b.id }))?.task.status).toBe("in_review");
    expect(await rpc("wakeups.events", { wakeupId: rule.id })).toHaveLength(0);
    await o.db.exec("DROP TRIGGER deny_wake");
    await rpc("tasks.update", { id: b.id, status: "done" }, "finish");
    expect((await rpc("wakeups.get", { id: rule.id }))?.firedCount).toBe(1);
    now += 4999;
    await o.tickAlarms();
    expect((await rpc("wakeups.get", { id: timer.id }))?.status).toBe("active");
    expect((await rpc("wakeups.get", { id: expired.id }))?.status).toBe("expired");
    expect((await call("wakeups.triggerNow", { id: expired.id })).status).toBe(409);
    now++;
    await Promise.all([o.tickAlarms(), o.tickAlarms()]);
    expect((await rpc("wakeups.get", { id: timer.id }))?.status).toBe("fired");
    expect((await rpc("now.snapshot", {})).activeWakeupsCount).toBe(0);
    expect(await o.outbox.listPending()).toHaveLength(3);
    expect(seen).toHaveLength(0);
    await expect(o.db.run("UPDATE wakeup_events SET kind='cancelled'")).rejects.toThrow("IMMUTABLE_ARCHIVE");
    await expect(o.db.run("DELETE FROM wakeup_events")).rejects.toThrow("IMMUTABLE_ARCHIVE");
    await o.close();
    o = await PipaLocalOrchestrator.open(options);
    await Promise.all([o.drainOutbox(), o.drainOutbox(), o.tickAlarms()]);
    await o.waitAllIdle();
    expect(seen).toHaveLength(3);
    for (const word of ["汇总前两项", "时间到", "遇阻", a.id]) expect(seen.join(" ")).toContain(word);
    expect(seen.every(s => s.includes("[WAKEUP]"))).toBeTrue();
    expect(await o.outbox.listPending()).toHaveLength(0);
    await o.db.run("UPDATE outbox SET status='pending',delivered_at=NULL WHERE event_type='wakeup.fired'");
    await o.close();
    o = await PipaLocalOrchestrator.open(options);
    await o.waitAllIdle();
    expect(await o.outbox.listPending()).toHaveLength(0);
    expect(seen).toHaveLength(3);
    expect(o.wakeups.events().filter(e => e.kind === "fired")).toHaveLength(3);
    await applyCoreMigrations(o.db);
    expect(o.wakeups.events()).toHaveLength(4);
  } finally {
    await o.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("v3.5 角色与项目路由、周期并发补跑、手动触发、取消、URL 条件和期限", async () => {
  let now = 1_800_000_000_000;
  const turns: string[] = [];
  const o = await PipaLocalOrchestrator.open({
    now: () => now,
    watchOptions: { dnsLookup: async () => ["93.184.216.34"] },
    fetchImpl: (async () => new Response("OK")) as unknown as typeof fetch,
    modelsForProject: () => createScriptedTestModels(ctx => {
      turns.push(ctx.systemText);
      return { text: "处理完成" };
    }),
  });
  try {
    const { rpc, call } = client(o);
    const project = await rpc("projects.create", { title: "发布", leadRoleId: "writer" });
    const base = { title: "周期", instructionMd: "跟进", targetKind: "project_chat" as const, targetId: project.id };
    const input: WakeupInput = { ...base, kind: "recurring", intervalSec: 60, maxFires: 2 };
    for (const patch of [{ intervalSec: 0 }, { expiresAt: now + 169 * 3_600_000 }, { cronExpr: "* * * * *" },
      { targetId: "no" }, { timezone: "invalid" }]) expect((await call("wakeups.create", { ...input, ...patch })).status).toBe(400);
    const repeat = await rpc("wakeups.create", input);
    const cancelled = await rpc("wakeups.create", { ...base, kind: "recurring", cronExpr: "* * * * *" });
    expect((await rpc("wakeups.cancel", { id: cancelled.id })).status).toBe("cancelled");
    const forced = await rpc("wakeups.create", { ...base, targetKind: "role", targetId: "researcher", kind: "one_shot", afterSec: 30 });
    await rpc("wakeups.triggerNow", { id: forced.id }, "force");
    await rpc("wakeups.triggerNow", { id: forced.id }, "force");
    await o.waitAllIdle();
    expect(turns).toHaveLength(1);
    expect(turns[0]).toContain("调研分析员");
    now += 185_000;
    await Promise.all([o.tickAlarms(), o.tickAlarms()]);
    await o.waitAllIdle();
    expect(turns).toHaveLength(2);
    expect(turns[1]).toContain("项目主管 · 发布");
    expect(await rpc("wakeups.get", { id: repeat.id })).toMatchObject({ firedCount: 1, status: "active", fireAt: now + 55_000 });
    now += 55_000;
    await o.tickAlarms();
    await o.waitAllIdle();
    expect(await rpc("wakeups.get", { id: repeat.id })).toMatchObject({ firedCount: 2, status: "fired" });
    expect(await rpc("wakeups.events", { wakeupId: repeat.id })).toHaveLength(2);
    const task = await rpc("tasks.create", { projectId: project.id, title: "流水线", dispatchMode: "backlog_only" });
    const watch = await o.urlWatches.create({
      taskId: task.id, projectId: project.id, threadId: "project:" + project.id,
      url: "https://ci.example.org/state?token=sensitive", condition: { kind: "status_in", statuses: [200] }, intervalSec: 60,
    });
    const hit = await rpc("wakeups.create", { ...base, kind: "condition", conditionType: "until_url_watch",
      conditionConfig: { watchId: watch.id } });
    now += 60_000;
    await o.tickAlarms();
    await o.waitAllIdle();
    const events = await rpc("wakeups.events", { wakeupId: hit.id });
    expect(watch.displayTarget).toBe("https://ci.example.org/state?token=sensitive");
    expect(events).toMatchObject([{ kind: "fired" }]);
    expect(events[0]?.facts).toEqual({ watchId: watch.id, taskId: task.id, status: "triggered", checkedAt: now });
    expect(await rpc("wakeups.list", { status: "active" })).toHaveLength(0);
  } finally { await o.close(); }
});

test("v3.5 总管家管理唤醒与子任务，普通 Worker 不能套娃或验收，单一屏障解除即直派", async () => {
  let parent = "", child = "", wakeId = "";
  const o = await PipaLocalOrchestrator.open({
    modelsForProject: () => createScriptedTestModels(ctx => {
      const last = ctx.messages.findLast(m => m.role !== "system");
      if (last?.role !== "user") return { text: "已登记" };
      const text = JSON.stringify(last.content);
      if (text.includes("拆分")) return { toolCalls: [
        { name: "manage_task", id: "split", arguments: { action: "create", title: "第一步",
          parentTaskId: parent, stage: 1, dispatchMode: "backlog_only" } },
        { name: "create_wakeup", id: "create", arguments: { title: "提醒", instructionMd: "检查进展",
          targetKind: "global_chat", kind: "one_shot", afterSec: 3600 } },
      ] };
      if (text.includes("越权尝试")) return { toolCalls: [
        { name: "manage_task", id: "deny", arguments: { action: "approve_subtask", id: child } },
        { name: "manage_task", id: "deny-2", arguments: { action: "create", parentTaskId: parent, title: "递归" } },
        { name: "manage_task", id: "deny-3", arguments: { action: "update", id: child, status: "done" } },
        { name: "create_wakeup", id: "deny-4", arguments: { title: "越权", instructionMd: "检查进展",
          targetKind: "global_chat", kind: "one_shot", afterSec: 3600 } },
      ] };
      if (text.includes("放行")) return { toolCalls: [
        { name: "list_wakeups", id: "list", arguments: {} },
        { name: "cancel_wakeup", id: "cancel", arguments: { id: wakeId } },
        { name: "manage_task", id: "approve", arguments: { action: "complete_subtask", id: child } },
      ] };
      return { text: "交付" };
    }),
  });
  try {
    const { rpc } = client(o);
    parent = (await rpc("tasks.create", { title: "里程碑", dispatchMode: "backlog_only" })).id;
    await rpc("chat.send", { threadId: "concierge", text: "拆分", wait: true });
    child = (await rpc("tasks.children", { parentTaskId: parent })).stages[0]!.tasks[0]!.id;
    wakeId = (await rpc("wakeups.list", {}))[0]!.id;
    const next = await rpc("tasks.create", { title: "下一步", stage: 2, parentTaskId: parent,
      dispatchMode: "direct_worker", roleId: "researcher" });
    await o.agents.upsertRole({ id: "writer", builtinTools: ["manage_task", "create_wakeup", "dispatch_task", "inbox_add_item"] });
    const run = await o.runner.run({ roleId: "writer", taskId: child, projectId: "personal-ops", workerOnly: true,
      idempotencyKey: "worker", inputText: "越权尝试" });
    expect((await o.traces.byRun(run.id)).filter(s => s.kind === "tool_end" && s.ok)).toHaveLength(0);
    expect((await rpc("tasks.get", { id: child }))?.task.status).toBe("in_review");
    expect(await rpc("wakeups.list", {})).toHaveLength(1);
    expect(await rpc("tasks.list", { parentTaskId: parent })).toHaveLength(2);
    expect(await o.taskRuns.listRuns({ taskId: next.id })).toHaveLength(0);
    const grant = await rpc("chat.send", { threadId: "concierge", text: "放行", wait: true });
    await o.waitAllIdle();
    expect((await o.traces.byTurn("concierge", grant.turnId)).filter(s => s.kind === "tool_end" && s.ok)).toHaveLength(3);
    expect((await rpc("tasks.get", { id: child }))?.task.status).toBe("done");
    expect((await rpc("wakeups.get", { id: wakeId }))?.status).toBe("cancelled");
    expect(await o.taskRuns.listRuns({ taskId: next.id })).toHaveLength(1);
    await rpc("tasks.update", { id: child, status: "done" });
    await o.waitAllIdle();
    expect(await o.taskRuns.listRuns({ taskId: next.id })).toHaveLength(1);
  } finally { await o.close(); }
});

test("v3.5 人工规划与归档、未配置主密钥也必须验证独立令牌，暂停项目保留线索", async () => {
  let ids: string[] = [];
  const o = await PipaLocalOrchestrator.open({
    modelsForProject: () => createScriptedTestModels((ctx, index) => {
      if (!index && ctx.systemText.includes("inbox.plan")) return { toolCalls: [
        { name: "inbox_save_plan", id: "draft", arguments: { title: "今日规划",
          proposedActions: [{ inboxItemIds: ids, title: "汇总", needsHumanDecision: true, reason: "同一来源" }] } },
      ] };
      if (ctx.messages.findLast(m => m.role !== "system")?.role === "user")
        return { toolCalls: [{ name: "inbox_add_item", id: "add", arguments: { title: "补记", dedupeKey: "extra" } }] };
      return { text: "完成" };
    }),
  });
  try {
    const { rpc } = client(o);
    const { app } = createBunDaemonServer(o);
    const projectId = (await rpc("projects.create", { title: "暂停中", status: "paused" })).id;
    const source = await rpc("inbox.collectors.upsert", { name: "邮箱", kind: "email", webhookToken: "mail",
      autoPromote: true, targetProjectId: projectId });
    const url = "/api/inbox/ingest/" + source.id;
    const body = JSON.stringify({ title: "邮件", dedupe_key: "message-1" });
    expect((await app.request(url, { method: "POST", body })).status).toBe(401);
    const headers = { "x-inbox-token": "mail" };
    expect((await app.request(url, { method: "POST", body, headers: { ...headers, origin: "https://foreign.test" } })).status).toBe(403);
    expect((await app.request(url, { method: "POST", body, headers })).status).toBe(200);
    expect((await rpc("inbox.collectors.list", {}))[0]?.lastError).toContain("保留");
    const own = await rpc("inbox.items.create", { title: "人工" });
    expect(own.trustLevel).toBe("human");
    ids = (await rpc("inbox.items.list", { status: "new" })).map(i => i.id);
    expect(ids).toHaveLength(2);
    const job = await rpc("inbox.plans.generate", {}, "manual");
    await o.waitAllIdle();
    expect(job.itemIds?.sort()).toEqual(ids.sort());
    const [draft] = await rpc("inbox.plans.list", {});
    expect(draft!.status).toBe("draft");
    await rpc("inbox.items.dismiss", { id: own.id });
    expect((await rpc("inbox.plans.get", { id: draft!.id }))?.status).toBe("archived");
    expect((await rpc("inbox.items.list", { status: "new" }))).toHaveLength(1);
    await rpc("inbox.items.updateStatus", { id: own.id, status: "new" });
    await rpc("chat.send", { threadId: "concierge", text: "记一下", wait: true });
    expect((await rpc("inbox.items.list", { status: "new" }))).toHaveLength(3);
  } finally { await o.close(); }
});

test("v3.5 入队后增加前置、重新进入 todo 和分阶段并行补送均复核同一屏障", async () => {
  const o = await PipaLocalOrchestrator.open({
    deferDeliveryToOutbox: true,
    modelsForProject: () => createScriptedTestModels(() => ({ text: "完成独立交付" })),
  });
  try {
    const { rpc } = client(o);
    const parent = await rpc("tasks.create", { title: "父", dispatchMode: "backlog_only" });
    const work = (title: string) => rpc("tasks.create", {
      title, stage: 2, parentTaskId: parent.id, roleId: "writer", dispatchMode: "direct_worker",
    });
    const a = await work("甲");
    const b = await work("乙");
    expect(await o.outbox.listPending()).toHaveLength(2);
    const first = await rpc("tasks.create", { title: "前置", parentTaskId: parent.id, stage: 1, dispatchMode: "backlog_only" });
    const manual = await rpc("tasks.create", { title: "手动依赖", dispatchMode: "backlog_only" });
    const stalled = await rpc("wakeups.create", {
      title: "提前告警", instructionMd: "核实阻塞", targetKind: "task_lead", targetId: parent.id,
      kind: "condition", conditionType: "until_children_done", conditionConfig: { parentTaskId: parent.id, wakeOnBlocked: true },
    });
    expect(stalled.status).toBe("active");
    await rpc("tasks.dependencies.add", { taskId: a.id, blockedByTaskId: manual.id });
    expect((await rpc("wakeups.get", { id: stalled.id }))?.status).toBe("fired");
    await rpc("tasks.update", { id: b.id, status: "waiting" });
    const queued = await rpc("tasks.update", { id: b.id, status: "todo" });
    expect(queued?.blockedCount).toBe(1);
    await o.drainOutbox();
    expect(await o.taskRuns.listRuns()).toHaveLength(0);
    await expect(o.taskRuns.startRun({ taskId: a.id, projectId: a.projectId, requestText: "绕过屏障" }))
      .rejects.toThrow("TASK_BLOCKED");
    await rpc("tasks.complete", { id: first.id });
    expect((await rpc("tasks.get", { id: a.id }))?.task.blockedCount).toBe(1);
    await rpc("tasks.dependencies.remove", { taskId: a.id, blockedByTaskId: manual.id });
    // 模拟首个 Worker 等待审批，其他同阶段工作必须在它返回前就能投递。
    const firstStarted = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const drain = o.outbox.drain(async item => {
      if (item.payload.taskId === a.id) { firstStarted.resolve(); await release.promise; }
      if (item.payload.taskId === b.id) secondStarted.resolve();
      return "defer";
    });
    await Promise.all([firstStarted.promise, secondStarted.promise]);
    release.resolve();
    await drain;
    await Promise.all([o.drainOutbox(), o.drainOutbox()]);
    await o.waitAllIdle();
    for (const task of [a, b]) {
      expect(await o.taskRuns.listRuns({ taskId: task.id })).toHaveLength(1);
      expect((await rpc("tasks.get", { id: task.id }))?.task.status).toBe("in_review");
    }
    expect(await o.outbox.listAll("pending")).toHaveLength(0);
  } finally { await o.close(); }
});
