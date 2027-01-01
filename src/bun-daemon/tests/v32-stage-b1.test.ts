// PiPa v3.2 Stage B1 端到端验收测试：
// - 全局单 concierge 持久会话收敛（piDir 无 project-*.sqlite）+ 角色热更新与停用拦截
// - 总管家一句话下单 -> 归类项目选角执行 -> in_review 退回换角重跑（三要素交接）-> 人工一键 done -> 双周包按 task_id 去重计 1 次成果
// - 定时日程绑定 role_id 直派 Worker vs 省略 role_id 唤醒全局总管家（含冷启动恢复）
// - 飞书 / 钉钉 / Telegram 入站双向路由至全局总管家（challenge / 签名校验 / 幂等去重 / 安全回推）
// - 轻量任务流多维筛选 / 边界校验 / WS concierge 实时流
import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentRole,
  ConciergeStatus,
  NowSnapshot,
  ReportRecord,
  Task,
  TaskDetail,
} from "@pipa/protocol";
import { createScriptedTestModels } from "@pipa/runtime";
import { createBunDaemonApp, createBunDaemonServer, type RunnerWsData } from "../src/index.ts";
import { openSseStream } from "./helpers/sse.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

const SECRET = "stage-b1-test-secret";

function rpcClient(app: ReturnType<typeof createBunDaemonApp>, secret: string | null = SECRET) {
  return async <T>(
    method: string,
    params: Record<string, unknown> = {},
    clientMutationId: string = crypto.randomUUID(),
  ): Promise<{ status: number; ok: boolean; result: T; error?: { code: string; message: string } }> => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (secret) headers["authorization"] = `Bearer ${secret}`;
    const res = await app.request("/rpc", {
      method: "POST",
      headers,
      body: JSON.stringify({ id: crypto.randomUUID(), method, params, clientMutationId }),
    });
    const json = (await res.json()) as {
      ok: boolean;
      result: T;
      error?: { code: string; message: string };
    };
    return { status: res.status, ...json };
  };
}

async function dingtalkSign(timestamp: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${timestamp}\n${secret}`),
  );
  let s = "";
  for (const b of new Uint8Array(mac)) s += String.fromCharCode(b);
  return btoa(s);
}

describe("PiPa v3.2 Stage B1：单总管家收敛、轻量任务流、日程绑定角色、IM 双向闭环与双周包去重", () => {
  test("全链路 E2E：一句话下单 -> 归类选角 -> in_review 退回换角重跑 -> 人工 done -> 双周包按 task_id 去重计 1 次成果", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "pipa-stage-b1-e2e-"));
    const piDir = join(tmp, "pi");
    const dbPath = join(tmp, "pipa.sqlite");
    const outcomeTime = Date.parse("2026-01-06T10:00:00Z");
    const seenPrompts: Array<{ role: string; system: string; user: string }> = [];

    const orch = await PipaLocalOrchestrator.open({
      dbPath,
      piDir,
      masterSecret: SECRET,
      now: () => outcomeTime,
      modelsForProject: () =>
        createScriptedTestModels((ctx, step) => {
          const lastUser = [...ctx.messages].reverse().find((m) => m.role === "user");
          const userText =
            lastUser && typeof lastUser.content === "string"
              ? lastUser.content
              : Array.isArray(lastUser?.content)
                ? lastUser.content
                    .filter((c): c is { type: "text"; text: string } => c.type === "text")
                    .map((c) => c.text)
                    .join("\n")
                : "";

          // 全局总管家：一句话自动归类项目并派发调研员角色
          if (ctx.systemText.includes("[FOCUS] kind=concierge")) {
            if (!step) {
              seenPrompts.push({ role: "concierge", system: ctx.systemText, user: userText });
              return {
                toolCalls: [
                  {
                    id: "dispatch-analyst-1",
                    name: "dispatch_task",
                    arguments: {
                      role_id: "analyst",
                      project_id: "proj-launch",
                      objective: "整理新品发布检查清单初稿",
                    },
                  },
                ],
              };
            }
            return { text: "已归类到新品发布项目并派发调研员产出初稿，当前待审。" };
          }

          // Worker：调研员出初稿 / 主笔按人工备注换角润色
          const roleTag = ctx.systemText.includes("润色主笔") ? "editor" : "analyst";
          seenPrompts.push({ role: roleTag, system: ctx.systemText, user: userText });
          if (roleTag === "analyst") {
            if (!step) {
              return {
                toolCalls: [
                  {
                    id: "write-v1",
                    name: "bb_write",
                    arguments: {
                      uri: "bb://projects/launch/checklist.md",
                      title: "新品发布检查清单",
                      body: "# 发布检查清单\n\n- 灰度 5%\n- 内部术语校验",
                      if_version: "new",
                    },
                  },
                ],
              };
            }
            return { text: "初稿完成：包含内部术语与灰度 5% 核对项。" };
          }
          if (step === 0) {
            return {
              toolCalls: [
                {
                  id: "read-v1",
                  name: "bb_read",
                  arguments: { uri: "bb://projects/launch/checklist.md" },
                },
              ],
            };
          }
          if (step === 1) {
            const lastTool = ctx.messages
              .filter((m) => m.role === "toolResult")
              .at(-1) as { content?: Array<{ text?: string }> } | undefined;
            const text = lastTool?.content?.map((c) => c.text ?? "").join("") ?? "";
            const token = text.match(/version_token:\s*(\S+)/)?.[1] ?? "";
            return {
              toolCalls: [
                {
                  id: "write-v2",
                  name: "bb_write",
                  arguments: {
                    uri: "bb://projects/launch/checklist.md",
                    title: "新品发布检查清单（对外版）",
                    body: "# 发布检查清单\n\n- 面向客户版本已完成核验",
                    if_version: token,
                  },
                },
              ],
            };
          }
          return { text: "终稿润色完成：已移除内部术语，改为面向外部客户表述。" };
        }),
    });

    try {
      const app = createBunDaemonApp(orch, { masterSecret: SECRET });
      const rpc = rpcClient(app);

      await orch.workspace.createProject({
        id: "proj-launch",
        slug: "launch",
        title: "新品发布",
      });
      await orch.workspace.createProject({
        id: "proj-other",
        slug: "other",
        title: "其他项目",
      });

      const analyst = (
        await rpc<AgentRole>("roles.upsert", {
          slug: "analyst",
          name: "发布调研员",
          description: "产出发布清单初稿",
          systemPrompt: "你是发布调研员。",
          builtinTools: ["bb_read", "bb_write", "bb_search"],
        })
      ).result;
      const editor = (
        await rpc<AgentRole>("roles.upsert", {
          slug: "editor",
          name: "润色主笔",
          description: "按人工备注润色终稿",
          systemPrompt: "你是润色主笔。",
          builtinTools: ["bb_read", "bb_write", "bb_search"],
        })
      ).result;

      // 1. 验证 concierge.status 返回当前活跃 Worker 目录且单会话收敛
      const statusRes = await rpc<ConciergeStatus>("concierge.status");
      expect(statusRes.ok).toBe(true);
      expect(statusRes.result.sessionId).toBe("concierge");
      expect(statusRes.result.availableWorkerRoles.map((r) => r.slug)).toEqual(
        expect.arrayContaining(["analyst", "editor"]),
      );

      // 2. 总管家一句话下单 -> 自动归类 proj-launch 并派发 analyst
      const sendRes = await rpc<{ status: string; answerText: string }>("concierge.send", {
        text: "帮我在新品发布项目里整理一份上线检查清单，先找调研员出初稿",
        wait: true,
      });
      expect(sendRes.ok).toBe(true);
      expect(sendRes.result.status).toBe("done");
      expect(sendRes.result.answerText).toContain("已归类到新品发布项目");

      // 确认总管家提示词自动携带项目列表与 Worker 目录
      const conciergeCall = seenPrompts.find((p) => p.role === "concierge");
      expect(conciergeCall?.system).toContain("proj-launch");
      expect(conciergeCall?.system).toContain("analyst");

      // 确认 piDir 只存在 concierge.sqlite 与 run-*.sqlite，绝无 project-*.sqlite
      const files = await readdir(piDir);
      expect(files.some((f) => f === "concierge.sqlite")).toBe(true);
      expect(files.some((f) => f.startsWith("project-"))).toBe(false);
      expect(files.some((f) => f.startsWith("run-"))).toBe(true);

      // 3. 验证轻量任务筛选与 NowSnapshot.pendingTasks
      const filtered = await rpc<Task[]>("tasks.list", {
        projectId: "proj-launch",
        roleId: analyst.id,
        status: "in_review",
      });
      expect(filtered.result).toHaveLength(1);
      const task = filtered.result[0]!;
      expect(task.status).toBe("in_review");
      expect(task.roleId).toBe(analyst.id);

      const otherFiltered = await rpc<Task[]>("tasks.list", { projectId: "proj-other" });
      expect(otherFiltered.result).toHaveLength(0);

      const nowSnap = await rpc<NowSnapshot>("now.snapshot");
      expect(nowSnap.result.pendingTasks.some((t) => t.id === task.id)).toBe(true);

      // 4. 验证 tasks.rerun 退回换角重跑（三要素交接，不新建任务，保留全部 task_runs）
      const rerunRes = await rpc<TaskDetail>("tasks.rerun", {
        id: task.id,
        roleId: editor.id,
        note: "语气改为面向外部客户，去掉内部术语",
        instruction: "输出精简版对外清单",
        wait: true,
      });
      expect(rerunRes.ok).toBe(true);
      expect(rerunRes.result.task.id).toBe(task.id);
      expect(rerunRes.result.task.roleId).toBe(editor.id);
      expect(rerunRes.result.task.note).toBe("语气改为面向外部客户，去掉内部术语");
      expect(rerunRes.result.task.status).toBe("in_review");
      expect(rerunRes.result.runs).toHaveLength(2);
      expect(rerunRes.result.runs.map((r) => r.roleId)).toEqual([analyst.id, editor.id]);

      const editorCall = seenPrompts.find((p) => p.role === "editor");
      expect(editorCall?.user).toContain("语气改为面向外部客户，去掉内部术语");
      expect(editorCall?.user).toContain("输出精简版对外清单");
      expect(editorCall?.user).toContain("初稿完成");
      expect(editorCall?.user).toContain(task.docUri);

      // 5. 物理红线：Agent 不可调用 tasks.complete，人类一键 done 成功
      const agentDone = await rpc("tasks.complete", { id: task.id, actor: "agent" });
      expect(agentDone.ok).toBe(false);
      expect(agentDone.status).toBe(403);

      const humanDone = await rpc<Task>("tasks.complete", {
        id: task.id,
        note: "验收通过",
      });
      expect(humanDone.ok).toBe(true);
      expect(humanDone.result.status).toBe("done");
      expect(humanDone.result.outcomeAt).not.toBeNull();

      // 已完成任务不可再重跑，不可派给 concierge
      const rerunDone = await rpc("tasks.rerun", { id: task.id, roleId: editor.id });
      expect(rerunDone.ok).toBe(false);

      const nowAfterDone = await rpc<NowSnapshot>("now.snapshot");
      expect(nowAfterDone.result.pendingTasks.some((t) => t.id === task.id)).toBe(false);

      // 6. 滚入双周包：2 条不可变 task_runs 均保留审计，成果严格按 task_id 去重计 1 次！
      expect((await rpc("cadences.presets.install", { presetId: "cascade" })).ok).toBe(true);
      const bw = await rpc<{ report: ReportRecord; body: string }>("reports.generate", {
        cadenceId: "cadence-biweekly",
        refMs: outcomeTime,
        submitForReview: true,
      });
      expect(bw.ok).toBe(true);
      expect(bw.result.report.auditResult?.totalRunsInPeriod).toBe(2);
      expect(bw.result.report.auditResult?.uniqueTaskOutcomes).toBe(1);
      expect(bw.result.report.auditResult?.clean).toBe(true);
      expect(bw.result.report.sourceRunIds).toHaveLength(2);
      expect(bw.result.body).toContain("终稿润色完成");
      expect(bw.result.body).toContain(rerunRes.result.runs[0]!.id);
      expect(bw.result.body).toContain(rerunRes.result.runs[1]!.id);
    } finally {
      await orch.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("定时日程绑定 role_id 直派 Worker vs 省略 role_id 唤醒全局总管家（含冷启动恢复）", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "pipa-stage-b1-sched-"));
    const dbPath = join(tmp, "pipa.sqlite");
    const piDir = join(tmp, "pi");
    let virtualNow = Date.parse("2026-12-28T08:00:00+08:00");
    const conciergeWakes: string[] = [];
    const workerWakes: string[] = [];

    const makeModels = () =>
      createScriptedTestModels((ctx) => {
        const last = [...ctx.messages].reverse().find((m) => m.role === "user");
        const text = last && typeof last.content === "string" ? last.content : "";
        if (ctx.systemText.includes("[FOCUS] kind=concierge")) {
          conciergeWakes.push(text);
          return { text: "总管家已收到定时唤醒。" };
        }
        workerWakes.push(text);
        return { text: "采集员已直跑完毕。" };
      });

    try {
      const orch1 = await PipaLocalOrchestrator.open({
        dbPath,
        piDir,
        masterSecret: SECRET,
        now: () => virtualNow,
        modelsForProject: () => makeModels(),
      });
      const collector = await orch1.agents.upsertRole({
        slug: "collector",
        name: "巡检采集员2",
        systemPrompt: "你是定时采集 Worker。",
        builtinTools: ["bb_read", "bb_write"],
      });
      const unit = await orch1.getOrOpenProject("personal-ops");
      await unit.schedules.create(
        {
          title: "直派采集任务",
          kind: "at",
          expr: "2026-12-28T09:00:00+08:00",
          timezone: "Asia/Shanghai",
          roleId: collector.id,
          wakePrompt: "执行 09:00 直派采集",
        },
        "human",
      );
      await unit.schedules.create(
        {
          title: "唤醒总管家晨报",
          kind: "at",
          expr: "2026-12-28T10:00:00+08:00",
          timezone: "Asia/Shanghai",
          wakePrompt: "执行 10:00 晨报汇总",
        },
        "human",
      );
      await orch1.close();

      // 冷启动恢复
      const orch2 = await PipaLocalOrchestrator.open({
        dbPath,
        piDir,
        masterSecret: SECRET,
        now: () => virtualNow,
        modelsForProject: () => makeModels(),
      });

      virtualNow = Date.parse("2026-12-28T09:00:00+08:00");
      await orch2.tickAlarms(virtualNow);
      await orch2.waitAllIdle();
      expect(workerWakes).toHaveLength(1);
      expect(workerWakes[0]).toContain("[TRIGGER] schedule.fired");
      expect(workerWakes[0]).toContain("执行 09:00 直派采集");
      expect(conciergeWakes).toHaveLength(0);
      const runs = await orch2.taskRuns.listRuns({ projectId: "personal-ops" });
      expect(runs).toHaveLength(1);
      expect(runs[0]?.roleId).toBe(collector.id);

      virtualNow = Date.parse("2026-12-28T10:00:00+08:00");
      await orch2.tickAlarms(virtualNow);
      await orch2.waitAllIdle();
      expect(conciergeWakes).toHaveLength(1);
      expect(conciergeWakes[0]).toContain("[TRIGGER] schedule.fired");
      expect(conciergeWakes[0]).toContain("执行 10:00 晨报汇总");

      await orch2.close();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("飞书 / 钉钉 / Telegram 入站双向路由至全局总管家（challenge / 验签 / 幂等去重 / 回推无密钥泄露）", async () => {
    const outbound: Array<{ url: string; body: Record<string, unknown> }> = [];
    const conciergeInputs: string[] = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      outbound.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const orch = await PipaLocalOrchestrator.open({
      masterSecret: SECRET,
      fetchImpl: fakeFetch,
      modelsForProject: () =>
        createScriptedTestModels((ctx) => {
          const last = [...ctx.messages].reverse().find((m) => m.role === "user");
          const text = last && typeof last.content === "string" ? last.content : "";
          conciergeInputs.push(text);
          if (text.includes("来源：feishu")) return { text: "飞书回复：已收到并建单。" };
          if (text.includes("来源：dingtalk")) return { text: "钉钉回复：已同步总管家。" };
          if (text.includes("来源：telegram")) return { text: "TG回复：正在跟进。" };
          return { text: "收到。" };
        }),
    });

    try {
      await orch.imChannels.upsert({
        id: "ch-feishu",
        name: "飞书双向通道",
        kind: "feishu",
        endpointUrl: "https://mock.feishu.invalid/hook",
        secret: "feishu-push-secret",
        enabled: true,
      });
      await orch.imChannels.upsert({
        id: "ch-dingtalk",
        name: "钉钉双向通道",
        kind: "dingtalk",
        endpointUrl: "https://mock.dingtalk.invalid/hook",
        secret: "ding-push-secret",
        enabled: true,
      });
      await orch.imChannels.upsert({
        id: "ch-telegram",
        name: "TG双向通道",
        kind: "telegram",
        endpointUrl: "https://mock.telegram.invalid/bot/sendMessage",
        enabled: true,
      });

      const app = createBunDaemonApp(orch, {
        masterSecret: SECRET,
        feishuVerificationToken: "fs-verify-tok",
        dingtalkSecret: "dt-cb-secret",
        telegramSecret: "tg-cb-secret",
      });

      // 1. 飞书 URL verification challenge + token 校验
      const badChallenge = await app.request("/hooks/feishu", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "url_verification", token: "wrong", challenge: "ch-1" }),
      });
      expect(badChallenge.status).toBe(401);

      const goodChallenge = await app.request("/hooks/feishu", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "url_verification",
          token: "fs-verify-tok",
          challenge: "ch-ok",
        }),
      });
      expect(goodChallenge.status).toBe(200);
      expect(await goodChallenge.json()).toEqual({ challenge: "ch-ok" });

      // 2. 飞书消息入站 -> 路由总管家 -> 回推飞书通道（重放幂等去重）
      const fsPayload = {
        schema: "2.0",
        header: { event_id: "fs-evt-1", event_type: "im.message.receive_v1", token: "fs-verify-tok" },
        event: {
          sender: { sender_id: { user_id: "u_fs" } },
          message: {
            message_id: "om_1",
            chat_id: "oc_1",
            message_type: "text",
            content: JSON.stringify({ text: "@_user_1 帮我跟进周报" }),
          },
        },
      };
      const fsRes = await app.request("/hooks/feishu", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(fsPayload),
      });
      expect(fsRes.status).toBe(200);
      const fsDup = await app.request("/hooks/feishu", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(fsPayload),
      });
      expect((await fsDup.json()) as { deduplicated: boolean }).toMatchObject({ deduplicated: true });

      // 3. 钉钉回调验签 + 入站双向回推
      const dtTs = "1767225600000";
      const badDt = await app.request("/hooks/dingtalk", {
        method: "POST",
        headers: { "content-type": "application/json", timestamp: dtTs, sign: "bad" },
        body: JSON.stringify({ msgId: "dt-1", text: { content: "查一下预算" } }),
      });
      expect(badDt.status).toBe(401);

      const goodSign = await dingtalkSign(dtTs, "dt-cb-secret");
      const dtRes = await app.request("/hooks/dingtalk", {
        method: "POST",
        headers: { "content-type": "application/json", timestamp: dtTs, sign: goodSign },
        body: JSON.stringify({
          msgId: "dt-1",
          conversationId: "cid-1",
          senderNick: "张三",
          text: { content: "查一下预算" },
        }),
      });
      expect(dtRes.status).toBe(200);

      // 4. Telegram 回调验签 + 入站双向回推（沿用入站 chat_id）
      const badTg = await app.request("/hooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "bad" },
        body: JSON.stringify({ update_id: 1 }),
      });
      expect(badTg.status).toBe(401);

      const tgRes = await app.request("/hooks/telegram", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "tg-cb-secret",
        },
        body: JSON.stringify({
          update_id: 42,
          message: {
            message_id: 7,
            text: "提醒我明早开会",
            chat: { id: 98765 },
            from: { username: "boss" },
          },
        }),
      });
      expect(tgRes.status).toBe(200);

      await orch.waitAllIdle();

      expect(conciergeInputs).toHaveLength(3);
      expect(outbound).toHaveLength(3);
      expect(outbound.some((o) => o.url.includes("feishu") && typeof o.body.sign === "string")).toBe(true);
      expect(outbound.some((o) => o.url.includes("dingtalk") && o.url.includes("sign="))).toBe(true);
      expect(outbound.some((o) => o.url.includes("telegram") && o.body.chat_id === "98765")).toBe(true);

      const allEvents = await orch.db.query("SELECT * FROM events");
      expect(JSON.stringify(allEvents)).not.toMatch(/feishu-push-secret|ding-push-secret|dt-cb-secret|tg-cb-secret/);
    } finally {
      await orch.close();
    }
  });

  test("角色热更新与停用拦截 + 任务流边界（无密钥 403 / 不可重跑给 concierge）+ WS concierge 流", async () => {
    const orch = await PipaLocalOrchestrator.open({
      masterSecret: SECRET,
      modelsForProject: () =>
        createScriptedTestModels((ctx) => ({
          text: ctx.systemText.includes("新总管家提示") ? "已热更新生效" : "默认回复",
        })),
    });

    try {
      const noAuthApp = createBunDaemonApp(orch);
      const noAuthRpc = rpcClient(noAuthApp, null);
      const t0 = await orch.workspace.createTask({
        projectId: "personal-ops",
        title: "待重跑任务",
      });
      const deniedRerun = await noAuthRpc("tasks.rerun", { id: t0.id });
      expect(deniedRerun.status).toBe(403);

      const app = createBunDaemonApp(orch, { masterSecret: SECRET });
      const rpc = rpcClient(app);

      // 不可重跑给 concierge 角色
      const badRole = await rpc("tasks.rerun", { id: t0.id, roleId: "concierge" });
      expect(badRole.ok).toBe(false);

      // 角色热更新立即反映到 live concierge 会话
      await rpc("concierge.send", { text: "你好", wait: true });
      await rpc("roles.upsert", {
        id: "concierge",
        name: "私人幕僚长",
        systemPrompt: "新总管家提示：始终先给结论。",
      });
      const st = await rpc<ConciergeStatus>("concierge.status");
      expect(st.result.roleName).toBe("私人幕僚长");
      const r2 = await rpc<{ answerText: string }>("concierge.send", { text: "再测一次", wait: true });
      expect(r2.result.answerText).toBe("已热更新生效");

      // 全局 SSE concierge 流
      const srv = createBunDaemonServer(orch, { masterSecret: SECRET });
      const server = Bun.serve<RunnerWsData>({
        hostname: "127.0.0.1",
        port: 0,
        fetch: srv.fetch,
        websocket: srv.websocket,
      });
      try {
        const ac = new AbortController();
        const sse = await openSseStream(
          await fetch(`http://127.0.0.1:${server.port}/api/events`, {
            headers: { authorization: `Bearer ${SECRET}` },
            signal: ac.signal,
          }),
          ac,
        );
        await rpc("concierge.send", { text: "SSE 流测试", wait: true });
        await sse.waitForMatch((f) => f.type === "chat.stream" && f.threadId === "concierge" && f.chunk.kind === "finished");
        await sse.close();
        expect(sse.frames.some((f) => f.type === "chat.stream" && f.threadId === "concierge")).toBe(true);
      } finally {
        srv.hub.close();
        server.stop(true);
      }

      // 停用总管家角色后立即拒绝继续受理消息
      await rpc("roles.upsert", { id: "concierge", enabled: false });
      const disabledSend = await rpc("concierge.send", { text: "应被拒绝", wait: true });
      expect(disabledSend.ok).toBe(false);
    } finally {
      await orch.close();
    }
  });
});
