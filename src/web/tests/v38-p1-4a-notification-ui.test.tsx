import { expect, test } from "bun:test";
import type { NotificationPolicy } from "@pipa/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import {
  isQuietHoursWindowActive,
  isValidHhMm,
  NotificationPolicyPanel,
} from "../src/components/studio/NotificationPolicyPanel.tsx";
import { createTypingYieldController } from "../src/lib/typing-yield.ts";

const activeQuietPolicy: NotificationPolicy = {
  quietHoursEnabled: true,
  quietHoursStart: "23:00",
  quietHoursEnd: "08:00",
  quietHoursTimezone: "Asia/Shanghai",
  suppressImWhenWebActive: true,
  typingYieldTtlMs: 15_000,
  updatedAt: 1000,
};

test("isValidHhMm 与 isQuietHoursWindowActive 正确判定跨午夜时段", () => {
  expect(isValidHhMm("23:00")).toBe(true);
  expect(isValidHhMm("08:30")).toBe(true);
  expect(isValidHhMm("24:00")).toBe(false);
  expect(isValidHhMm("12:60")).toBe(false);
  expect(isValidHhMm("8:00")).toBe(false);

  expect(isQuietHoursWindowActive(activeQuietPolicy, Date.parse("2027-01-02T23:15:00+08:00"))).toBe(true);
  expect(isQuietHoursWindowActive(activeQuietPolicy, Date.parse("2027-01-03T07:59:00+08:00"))).toBe(true);
  expect(isQuietHoursWindowActive(activeQuietPolicy, Date.parse("2027-01-03T08:00:00+08:00"))).toBe(false);
  expect(
    isQuietHoursWindowActive(
      { ...activeQuietPolicy, quietHoursEnabled: false },
      Date.parse("2027-01-02T23:15:00+08:00"),
    ),
  ).toBe(false);
});

test("NotificationPolicyPanel 渲染免打扰开关、跨午夜时段、打字礼让 TTL 与 Web 在场抑制开关", () => {
  const qc = new QueryClient();
  const html = renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <NotificationPolicyPanel
        policy={activeQuietPolicy}
        isLoading={false}
        onNotice={() => {}}
      />
    </QueryClientProvider>,
  );

  expect(html).toContain("通知与免打扰策略");
  expect(html).toContain("启用全局免打扰时段（Quiet Hours）");
  expect(html).toContain("23:00");
  expect(html).toContain("08:00");
  expect(html).toContain("Asia/Shanghai");
  expect(html).toContain("打字礼让 TTL（秒）");
  expect(html).toContain("Web 活跃时抑制重复 IM 推送");
  expect(html).toContain("ActionGate 审批");
  expect(html).toContain("保存策略");
});

test("createTypingYieldController 节流发送、清空即停、停输入定时停止与 dispose 清理", async () => {
  let fakeNow = 1000;
  const sent: Array<{ typing: boolean; ttlMs: number }> = [];
  const ctrl = createTypingYieldController({
    now: () => fakeNow,
    heartbeatIntervalMs: 5_000,
    idleStopMs: 40,
    ttlMs: 15_000,
    send: (typing, ttlMs) => sent.push({ typing, ttlMs }),
  });

  // 首次输入立即上报 true，节流窗口内不重复发
  ctrl.onInput(true);
  fakeNow += 2_000;
  ctrl.onInput(true);
  expect(sent).toEqual([{ typing: true, ttlMs: 15_000 }]);
  expect(ctrl.isTyping()).toBe(true);

  // 超过节流窗口再次上报心跳
  fakeNow += 4_000;
  ctrl.onInput(true);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual({ typing: true, ttlMs: 15_000 });

  // 清空输入框立即发送 false
  ctrl.onInput(false);
  expect(sent).toHaveLength(3);
  expect(sent[2]).toEqual({ typing: false, ttlMs: 15_000 });
  expect(ctrl.isTyping()).toBe(false);

  // 停止输入超过 idleStopMs 后自动发送 false
  ctrl.onInput(true);
  await new Promise((r) => setTimeout(r, 70));
  expect(ctrl.isTyping()).toBe(false);
  expect(sent.at(-1)).toEqual({ typing: false, ttlMs: 15_000 });

  // dispose 时若正在打字则补发 false
  ctrl.onInput(true);
  ctrl.dispose();
  expect(ctrl.isTyping()).toBe(false);
  expect(sent.at(-1)).toEqual({ typing: false, ttlMs: 15_000 });
});
