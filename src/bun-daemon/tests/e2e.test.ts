import { describe, expect, test } from "bun:test";
import { createScriptedTestModels } from "@pipa/runtime";
import { createBunDaemonApp } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

function lastNonSystem(messages: ReadonlyArray<{ role: string; content?: unknown }>) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role !== "system") return messages[i];
  }
  return undefined;
}

describe("Milestone 0 端到端闭环：跨项目黑板联动 + BTC 夜间定时活人感 + JSON-RPC", () => {
  test("项目 A 写入统一黑板 -> 自动唤醒订阅的项目 B 主管更新脉冲", async () => {
    const projectBWakes: string[] = [];

    const orch = await PipaLocalOrchestrator.open({
      modelsForProject: () =>
        createScriptedTestModels((ctx) => {
          const last = lastNonSystem(ctx.messages);
          if (last?.role === "user") {
            const text = typeof last.content === "string" ? last.content : "";
            if (text.includes("先订阅")) {
              return {
                toolCalls: [
                  {
                    id: "b-sub",
                    name: "watch_bb",
                    arguments: {
                      action: "subscribe",
                      project_id: "proj-b",
                      pattern: "tag:pricing",
                      reason: "紧盯竞品定价调整方案",
                    },
                  },
                ],
              };
            }
            if (text.includes("记录最新的 Q4 竞品定价")) {
              return {
                toolCalls: [
                  {
                    id: "a-write",
                    name: "bb_write",
                    arguments: {
                      uri: "bb://knowledge/q4-pricing.md",
                      body: "# Q4 竞品定价更新\n\n对手降价 20%。",
                      tags: ["pricing", "q4"],
                      if_version: "new",
                    },
                  },
                ],
              };
            }
            if (text.includes("跨项目文档变更") && text.includes("project:proj-b")) {
              projectBWakes.push(text);
              return {
                toolCalls: [
                  {
                    id: "b-read",
                    name: "bb_read",
                    arguments: { uri: "bb://knowledge/q4-pricing.md" },
                  },
                  {
                    id: "b-pulse",
                    name: "manage_project",
                    arguments: {
                      action: "update",
                      id: "proj-b",
                      pulse_text: "已感知竞品 Q4 降价 20%，正在重算我方定价方案",
                    },
                  },
                ],
              };
            }
          }
          return { text: "已处理完毕。" };
        }),
    });

    await orch.workspace.createProject({ id: "proj-a", slug: "proj-a", title: "竞品情报" });
    await orch.workspace.createProject({ id: "proj-b", slug: "proj-b", title: "产品定价" });

    // 1. 项目 B 主管订阅 tag:pricing
    const unitB = await orch.getOrOpenProject("proj-b");
    await unitB.runtime.enqueue({
      idempotencyKey: "sub-b",
      text: "请先订阅所有 pricing 标签的黑板更新",
      wait: true,
    });

    // 2. 项目 A 主管往统一黑板写入新事实
    const unitA = await orch.getOrOpenProject("proj-a");
    await unitA.runtime.enqueue({
      idempotencyKey: "write-a",
      text: "记录最新的 Q4 竞品定价",
      wait: true,
    });

    // 等待项目 B 被跨项目事件自动唤醒并执行完毕
    await orch.waitAllIdle();
    expect(projectBWakes).toHaveLength(1);
    expect(projectBWakes[0]).toContain("bb://knowledge/q4-pricing.md");

    const projB = await orch.workspace.getProject("proj-b");
    expect(projB?.pulseText).toBe("已感知竞品 Q4 降价 20%，正在重算我方定价方案");

    // 3. 验证 JSON-RPC HTTP 接口（now.snapshot + bb.search）
    const app = createBunDaemonApp(orch);
    const rpcRes = await app.request("/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "1", method: "now.snapshot" }),
    });
    const json = (await rpcRes.json()) as { ok: boolean; result: { projects: Array<{ id: string }> } };
    expect(json.ok).toBe(true);
    expect(json.result.projects.some((p) => p.id === "proj-b")).toBe(true);

    await orch.close();
  });

  test("完整 BTC 夜间 03:00–10:00 端到端唤醒：凌晨异常强推 + 10:00 收官复盘", async () => {
    let fakeNow = Date.parse("2026-12-11T22:10:00+08:00");
    let tickNum = 0;

    const orch = await PipaLocalOrchestrator.open({
      now: () => fakeNow,
      modelsForProject: () =>
        createScriptedTestModels((ctx) => {
          const sys = ctx.systemText;
          const last = lastNonSystem(ctx.messages);
          if (last?.role !== "user") {
            return { text: "本轮监控处理完毕。" };
          }

          // 第 1 次用户对话：建立 03:00–10:00 每小时日程
          if (ctx.lastUserText.includes("[TRIGGER] human.msg")) {
            return {
              toolCalls: [
                {
                  id: "create-btc-sched",
                  name: "schedule",
                  arguments: {
                    action: "create",
                    title: "每小时监控 BTC 走势",
                    kind: "every",
                    expr: "1h",
                    timezone: "Asia/Shanghai",
                    start_at: "2026-12-12T03:00:00+08:00",
                    end_at: "2026-12-12T10:00:00+08:00",
                    wake_prompt: "检查 BTC 走势并记录，异常强推，最后一次复盘",
                  },
                },
              ],
            };
          }

          // 定时触发唤醒：记录每次 BTC 走势；第 2 次（04:00）模拟急跌强推；第 8 次（10:00 is_final=true）早安复盘
          tickNum++;
          const isFinal = ctx.lastUserText.includes("is_final=true");
          const calls: Array<{ id: string; name: string; arguments: Record<string, any> }> = [
            {
              id: `btc-log-${tickNum}`,
              name: "bb_write",
              arguments: {
                uri: `bb://knowledge/btc-tick-${tickNum}.md`,
                body: `Tick ${tickNum}: BTC snapshot`,
                tags: ["btc"],
                if_version: "new",
              },
            },
            {
              id: `btc-end-${tickNum}`,
              name: "no_reply_needed",
              arguments: { reason: "nothing_to_add" },
            },
          ];
          if (tickNum === 2) {
            calls.push({
              id: "btc-alert",
              name: "notify",
              arguments: {
                title: "BTC 夜间急跌预警",
                body: "04:00 单小时下跌 7.2%",
                urgency: "critical",
              },
            });
          } else if (isFinal) {
            calls.push({
              id: "btc-summary",
              name: "notify",
              arguments: {
                title: "早安！BTC 夜间监控已收官",
                body: "03:00–10:00 共 8 次监控完成，已整理复盘。",
                urgency: "normal",
              },
            });
          }
          return { toolCalls: calls };
        }),
    });

    // 本用例覆盖旧版 notify critical/normal 分级推送语义：显式为测试角色开启 notify
    const cRole = await orch.agents.getRole("concierge");
    if (cRole) {
      await orch.agents.upsertRole({
        id: cRole.id,
        builtinTools: [...new Set([...cRole.builtinTools, "notify"])],
      });
    }
    const unit = await orch.getOrOpenProject("personal-ops");
    await orch.recordUserActivity(fakeNow);
    await unit.runtime.enqueue({
      idempotencyKey: "user-btc",
      text: "今晚3点开始到明早10点，每小时监控btc走势并汇报",
      triggerHeader: "human.msg",
      wait: true,
    });

    const startMs = Date.parse("2026-12-12T03:00:00+08:00");
    for (let i = 0; i < 8; i++) {
      fakeNow = startMs + i * 3_600_000;
      if (i === 1 || i === 7) {
        await orch.recordUserActivity(fakeNow);
      }
      await orch.tickAlarms(fakeNow);
      await orch.waitAllIdle();
    }

    expect(tickNum).toBe(8);
    expect(orch.pushedNotifications).toHaveLength(2);
    expect(orch.pushedNotifications[0]?.urgency).toBe("critical");
    expect(orch.pushedNotifications[0]?.title).toContain("急跌预警");
    expect(orch.pushedNotifications[1]?.urgency).toBe("normal");
    expect(orch.pushedNotifications[1]?.title).toContain("收官");
    expect(unit.alarmHost.armedAt).toBeNull();

    await orch.close();
  });
});
