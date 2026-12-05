import { createHmac } from "node:crypto";
import type { PipaRuntime } from "../boot.ts";
import type { NotifySettings } from "../contract.ts";
import { notifyChannelView, parseWebhookUrl, sendTestNotification } from "../notify.ts";
import { ReviewConflictError } from "../proposals.ts";

/** 修订包含地址变化但不暴露 URL 或可离线枚举的哈希。后台重启后旧修订失效。 */
export function createNotifySettings(key: string, fetchFn?: typeof fetch) {
  function get(rt: PipaRuntime): NotifySettings {
    const cfg = rt.config.notify;
    const view = notifyChannelView(cfg);
    const revision = createHmac("sha256", key).update(JSON.stringify([rt.vault, view.enabled, view.levels, cfg?.webhookUrl ?? null])).digest("hex");
    return { ...view, revision };
  }
  function check(rt: PipaRuntime, revision: unknown) {
    if (get(rt).revision !== revision) throw new ReviewConflictError();
  }
  function save(rt: PipaRuntime, input: Record<string, unknown>) {
    check(rt, input.revision);
    const { enabled, levels, webhookUrl } = input;
    const validLevel = (x: unknown): x is "info" | "ask" | "urgent" => x === "info" || x === "ask" || x === "urgent";
    if (typeof enabled !== "boolean" || !Array.isArray(levels) || levels.length < 1 || levels.length > 3 || !levels.every(validLevel)) {
      throw new Error("请指定启用状态并选择至少一个有效通知级别");
    }
    let url = rt.config.notify?.webhookUrl;
    if (webhookUrl === null) url = undefined;
    else if (webhookUrl !== undefined) {
      if (typeof webhookUrl !== "string") throw new Error("Webhook 地址必须是字符串");
      parseWebhookUrl(webhookUrl);
      url = webhookUrl.trim();
    }
    if (enabled && !url) throw new Error("启用推送前请先配置 Webhook 地址");
    const selected = [...new Set(levels)];
    rt.saveConfig({ notify: { enabled, levels: selected, ...(url ? { webhookUrl: url } : {}) } });
    rt.audit.add("human", "notify.config", { enabled, levels: selected });
    return get(rt);
  }
  async function test(rt: PipaRuntime, revision: unknown) {
    check(rt, revision);
    await sendTestNotification(rt.config.notify, rt.clock, fetchFn);
    rt.audit.add("human", "notify.test");
  }
  return { get, save, test };
}
