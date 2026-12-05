import { describe, expect, test } from "bun:test";
import { Bus } from "../src/bus.ts";
import { Clock } from "../src/clock.ts";
import type { NotifyChannelConfig } from "../src/config.ts";
import { attachNotifyChannel, notifyChannelView, parseWebhookUrl, sendTestNotification } from "../src/notify.ts";

const clock = new Clock("UTC");

describe("推送通道", () => {
  test("URL 校验仅允许 http / https，只读视图不暴露敏感路径或令牌", () => {
    expect(() => parseWebhookUrl("file:///etc/passwd")).toThrow("http 或 https");
    expect(() => parseWebhookUrl("not-a-url")).toThrow("格式不合法");
    const view = notifyChannelView({ enabled: true, webhookUrl: "https://hooks.example.com/secret-token-12345", levels: ["urgent"] });
    expect(view).toEqual({ enabled: true, webhookConfigured: true, webhookHost: "hooks.example.com", levels: ["urgent"] });
    expect(JSON.stringify(view)).not.toContain("secret-token-12345");
  });

  test("总线通知按配置级别转发到 Webhook，未启用或未命中级别静默跳过", async () => {
    const bus = new Bus();
    const sent: { url: string; body: Record<string, unknown> }[] = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    let cfg: NotifyChannelConfig | undefined = { enabled: true, webhookUrl: "https://hooks.example.com/push", levels: ["ask", "urgent"] };
    const off = attachNotifyChannel(bus, () => cfg, clock, fakeFetch);

    bus.emit("notification", { level: "info", title: "忽略", text: "普通信息" });
    bus.emit("notification", { level: "ask", title: "请筛选", text: "晨报就绪", decisionId: "D-1" });
    cfg = { enabled: false, webhookUrl: "https://hooks.example.com/push", levels: ["ask", "urgent"] };
    bus.emit("notification", { level: "urgent", title: "已关闭", text: "不应发送" });
    await new Promise((r) => setTimeout(r, 10));
    off();

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://hooks.example.com/push");
    expect(sent[0].body).toMatchObject({ title: "请筛选", text: "晨报就绪", level: "ask", decisionId: "D-1" });
  });

  test("sendTestNotification 成功与非 2xx 报错清晰可读", async () => {
    const okFetch = (async () => new Response("ok", { status: 200 })) as unknown as typeof fetch;
    await expect(sendTestNotification({ enabled: false, webhookUrl: "https://hooks.example.com/test" }, clock, okFetch)).resolves.toBeUndefined();

    const failFetch = (async () => new Response("bad", { status: 502 })) as unknown as typeof fetch;
    await expect(sendTestNotification({ enabled: true, webhookUrl: "https://hooks.example.com/test" }, clock, failFetch)).rejects.toThrow("HTTP 502");
    let redirect: RequestRedirect | undefined;
    const networkFailure = (async (_url: unknown, init?: RequestInit) => {
      redirect = init?.redirect;
      throw new Error("网络错误包含 /private-fixture");
    }) as unknown as typeof fetch;
    await expect(sendTestNotification({ enabled: false, webhookUrl: "https://hooks.example.com/private-fixture" }, clock, networkFailure)).rejects.toThrow(/^Webhook 连接失败或超时，请检查地址与网络$/);
    expect(redirect).toBe("manual");
  });
});
