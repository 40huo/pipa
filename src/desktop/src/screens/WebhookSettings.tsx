import { batch, cleanup, effect, signal, Text, untracked, View } from "nsh";
import { connStatus, daemonStatus, getTransport } from "../client/store";
import type { NotifyLevel, NotifySettings } from "../client/types";
import { Button, Card, CheckboxRow, colors, Field, Toggle } from "../ui";

const LEVELS = [{ id: "info", label: "普通" }, { id: "ask", label: "待决" }, { id: "urgent", label: "紧急" }] as const;

export function WebhookSettings() {
  const config = signal<NotifySettings | null>(null);
  const enabled = signal(false);
  const levels = signal<NotifyLevel[]>([]);
  const url = signal("");
  const busy = signal(false);
  const stale = signal(false);
  const message = signal("");
  let generation = 0;
  let lastVault: string | undefined;
  let lastInstance: string | undefined;
  let lastTransport: ReturnType<typeof getTransport> | undefined;
  let wasOnline = false;
  const online = () => connStatus() === "connected" && !!daemonStatus()?.vaultId;
  const editable = () => online() && !busy() && !stale() && config() !== null;
  const changed = () => {
    const saved = config();
    return !!saved && (!!url().trim() || enabled() !== saved.enabled ||
      levels().length !== saved.levels.length || levels().some(level => !saved.levels.includes(level)));
  };

  function apply(saved: NotifySettings) {
    batch(() => {
      config.set(saved);
      enabled.set(saved.enabled);
      levels.set(saved.levels);
      url.set("");
      stale.set(false);
    });
  }

  async function run(action: "read" | "save" | "clear" | "test") {
    const status = daemonStatus();
    const id = status?.vaultId;
    const transport = getTransport();
    const saved = config();
    if (!id || !online() || busy() || id !== lastVault || status.instanceId !== lastInstance || transport !== lastTransport) return;
    if (action !== "read" && (!saved || stale())) return;
    const turn = ++generation;
    const current = () => turn === generation && daemonStatus()?.vaultId === id &&
      daemonStatus()?.instanceId === status.instanceId && getTransport() === transport;
    busy.set(true);
    message.set("");
    try {
      if (action === "read") {
        const next = await transport.notifyGet(id);
        if (current()) apply(next);
      } else if (saved && action === "test") {
        await transport.notifyTest(id, saved.revision);
        if (current()) message.set("Webhook 测试已发送");
      } else if (saved) {
        const replacement = url().trim();
        const next = await transport.notifySave(id, {
          revision: saved.revision,
          enabled: action === "clear" ? false : enabled(),
          levels: levels(),
          ...(action === "clear" ? { webhookUrl: null } : replacement ? { webhookUrl: replacement } : {}),
        });
        if (current()) {
          apply(next);
          message.set(action === "clear" ? "Webhook 地址已清除" : "Webhook 设置已保存");
        }
      }
    } catch (error) {
      if (current()) {
        stale.set(true);
        message.set(`${error instanceof Error ? error.message : String(error)}。请重新读取已保存设置。`);
      }
    } finally {
      if (current()) busy.set(false);
    }
  }

  effect(() => {
    const status = daemonStatus();
    const id = status?.vaultId;
    const t = getTransport();
    const ready = online();
    untracked(() => {
      const switched = id !== lastVault || t !== lastTransport || status?.instanceId !== lastInstance;
      const reconnected = ready && !wasOnline;
      wasOnline = ready;
      if (switched) {
        lastVault = id;
        lastTransport = t;
        lastInstance = status?.instanceId;
        generation++;
        batch(() => { config.set(null); url.set(""); busy.set(false); stale.set(false); message.set(""); });
      }
      if (ready && (switched || (reconnected && !changed()))) void run("read");
    });
  });
  cleanup(() => { generation++; });

  return <Card title="Webhook 通知" subtitle="后台发送，与 macOS 系统通知独立。地址仅保存在本机；请只填写你信任的接收端。">
    <View style={{ gap: 10 }}>
      <Text style={{ color: colors.muted }}>{config()?.webhookConfigured ? `已配置 · ${config()?.webhookHost ?? "已保存"}` : config() ? "未配置" : "尚未读取设置"}</Text>
      <If when={config()}>
        <Field testID="webhook-url" masked value={url()} disabled={!editable()} onChange={url.set}
          accessibilityLabel="Webhook 地址" placeholder={config()?.webhookConfigured ? "留空保留现有地址" : "输入 Webhook 地址"} />
        <Toggle testID="webhook-enabled" label="启用后台推送" value={enabled()} disabled={!editable()} onChange={enabled.set} />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
          <Each of={LEVELS}>{level => <CheckboxRow label={level().label} checked={levels().includes(level().id)} disabled={!editable()}
            onChange={on => levels.set(on ? [...levels(), level().id] : levels().filter(id => id !== level().id))} />}</Each>
        </View>
      </If>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Button testID="webhook-save" label="保存设置" disabled={!editable() || !changed() || !levels().length || (enabled() && !config()?.webhookConfigured && !url().trim())} onPress={() => void run("save")} />
        <Button testID="webhook-test" label="发送 Webhook 测试" variant="secondary" disabled={!editable() || !config()?.webhookConfigured || changed()} onPress={() => void run("test")} />
        <Button testID="webhook-clear" label="清除地址并停用" variant="secondary" disabled={!editable() || !config()?.webhookConfigured} onPress={() => void run("clear")} />
        <Button label="重新读取（丢弃草稿）" variant="secondary" disabled={!online() || busy()} onPress={() => void run("read")} />
      </View>
      <If when={message()}><Text style={{ color: colors.muted }}>{message()}</Text></If>
    </View>
  </Card>;
}
