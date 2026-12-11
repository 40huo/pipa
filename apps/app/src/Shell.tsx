// 全端响应式主壳（Desktop AppKit/Web 三栏布局 ⇄ Mobile iOS/Android 底部 Tab 栏 + 连接与 Edge 节点设置面板）
import { keymap, platform, signal, Text, View } from "nsh";
import {
  activeScheduleCount,
  activeTab,
  applyConnectionConfig,
  authToken,
  bootstrapApp,
  connError,
  connStatus,
  endpointUrl,
  flushOutboxNow,
  onlineEdgeNodes,
  outboxCount,
  pendingGateCount,
  serverInfo,
  setTransport,
  settingsOpen,
} from "./client/store";
import type { PipaV2Transport } from "./client/transport";
import type { AppTab } from "./client/types";
import {
  Badge,
  Button,
  colors,
  Dialog,
  Field,
  Icon,
  type IconName,
  Logo,
  Press,
  radius,
  Status,
  Toaster,
} from "./ui";
import { BlackboardView } from "./views/BlackboardView";
import { LiveView } from "./views/LiveView";
import { NowView } from "./views/NowView";
import { ProjectsView } from "./views/ProjectsView";
import { SchedulesView } from "./views/SchedulesView";

const TABS: Array<{ id: AppTab; label: string; icon: IconName; badge?: () => number }> = [
  { id: "now", label: "Now", icon: "inbox", badge: () => pendingGateCount() },
  { id: "projects", label: "项目", icon: "chat" },
  { id: "schedules", label: "定时", icon: "clock", badge: () => activeScheduleCount() },
  { id: "blackboard", label: "黑板", icon: "brain" },
  { id: "live", label: "Live", icon: "monitor" },
];

export function PipaV2Shell(props: { transport?: PipaV2Transport; compact?: boolean }) {
  if (props.transport) {
    setTransport(props.transport);
  }
  void bootstrapApp();

  const isCompact = props.compact ?? platform.idiom === "phone";
  const draftEndpoint = signal(endpointUrl());
  const draftToken = signal(authToken());

  const openSettings = () => {
    draftEndpoint.set(endpointUrl());
    draftToken.set(authToken());
    settingsOpen.set(true);
  };

  keymap.bind("mod+1", () => activeTab.set("now"));
  keymap.bind("mod+2", () => activeTab.set("projects"));
  keymap.bind("mod+3", () => activeTab.set("schedules"));
  keymap.bind("mod+4", () => activeTab.set("blackboard"));
  keymap.bind("mod+5", () => activeTab.set("live"));
  keymap.bind("mod+,", openSettings);

  return (
    <View
      style={{
        flex: 1,
        flexDirection: isCompact ? "column" : "row",
        backgroundColor: colors.background,
      }}
    >
      {/* Desktop 左侧导航栏 */}
      <If when={!isCompact}>
        <View
          style={{
            width: 210,
            borderRightWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.sidebar,
            padding: 14,
            gap: 14,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 18 }}>
            <Logo size={20} />
            <Text style={{ fontSize: 15, fontWeight: "700", color: colors.text }}>pipa v2</Text>
          </View>

          <View style={{ gap: 4, flex: 1 }}>
            {TABS.map((t) => (
              <Press
                testID={`nav-${t.id}`}
                onPress={() => activeTab.set(t.id)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  borderRadius: radius.control,
                  backgroundColor: activeTab() === t.id ? colors.raised : "transparent",
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Icon
                    name={t.icon}
                    size={16}
                    tint={activeTab() === t.id ? colors.accent : colors.muted}
                  />
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: activeTab() === t.id ? "600" : "400",
                      color: colors.text,
                    }}
                  >
                    {t.label}
                  </Text>
                </View>
                <If when={(t.badge?.() ?? 0) > 0}>
                  <Badge
                    label={String(t.badge?.() ?? 0)}
                    tone={t.id === "now" ? "warn" : "accent"}
                  />
                </If>
              </Press>
            ))}
          </View>

          <View style={{ gap: 8 }}>
            <If when={onlineEdgeNodes().length > 0}>
              <Text style={{ fontSize: 11, color: colors.muted }}>
                {`Edge 在线: ${onlineEdgeNodes().join(", ")}`}
              </Text>
            </If>
            <If when={outboxCount() > 0}>
              <Badge label={`待补发 ${outboxCount()}`} tone="warn" />
            </If>
            <Press
              testID="open-settings-btn"
              onPress={openSettings}
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: 8,
                paddingVertical: 7,
                borderRadius: radius.control,
                backgroundColor: colors.raised,
              }}
            >
              <Status
                label={
                  connStatus() === "connected"
                    ? "已连接 · 连接设置"
                    : connStatus() === "error"
                      ? "连接异常 · 设置"
                      : "连接中..."
                }
                tone={
                  connStatus() === "connected"
                    ? "up"
                    : connStatus() === "error"
                      ? "down"
                      : "warn"
                }
              />
              <Icon name="settings" size={14} tint={colors.muted} />
            </Press>
          </View>
        </View>
      </If>

      {/* 主内容区 */}
      <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
        <If when={activeTab() === "now"}>
          <NowView />
        </If>
        <If when={activeTab() === "projects"}>
          <ProjectsView compact={isCompact} />
        </If>
        <If when={activeTab() === "schedules"}>
          <SchedulesView />
        </If>
        <If when={activeTab() === "blackboard"}>
          <BlackboardView compact={isCompact} />
        </If>
        <If when={activeTab() === "live"}>
          <LiveView />
        </If>
      </View>

      {/* Mobile 底部导航栏 */}
      <If when={isCompact}>
        <View
          style={{
            flexDirection: "row",
            borderTopWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface,
            paddingVertical: 8,
            paddingHorizontal: 6,
            justifyContent: "space-around",
          }}
        >
          {TABS.map((t) => (
            <Press
              testID={`nav-${t.id}`}
              onPress={() => activeTab.set(t.id)}
              style={{ alignItems: "center", gap: 3, paddingHorizontal: 8, paddingVertical: 4 }}
            >
              <Icon
                name={t.icon}
                size={18}
                tint={activeTab() === t.id ? colors.accent : colors.muted}
              />
              <Text
                style={{
                  fontSize: 11,
                  color: activeTab() === t.id ? colors.accent : colors.muted,
                }}
              >
                {t.label}
              </Text>
            </Press>
          ))}
          <Press
            testID="open-settings-btn"
            onPress={openSettings}
            style={{ alignItems: "center", gap: 3, paddingHorizontal: 8, paddingVertical: 4 }}
          >
            <Icon name="settings" size={18} tint={colors.muted} />
            <Text style={{ fontSize: 11, color: colors.muted }}>设置</Text>
          </Press>
        </View>
      </If>

      {/* 连接与 Edge 节点设置弹窗 */}
      <Dialog
        testID="settings-dialog"
        open={settingsOpen()}
        onClose={() => settingsOpen.set(false)}
        title="连接与节点设置"
        description="无缝切换本机 Bun Daemon 与 Cloudflare Workers Serverless 后端"
        footer={
          <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
            <Button
              testID="settings-flush-outbox-btn"
              label={`补发离线队列 (${outboxCount()})`}
              variant="secondary"
              size="small"
              onPress={() => void flushOutboxNow()}
            />
            <Button
              testID="settings-close-btn"
              label="关闭"
              variant="ghost"
              size="small"
              onPress={() => settingsOpen.set(false)}
            />
            <Button
              testID="settings-apply-btn"
              label="保存并重连"
              variant="accent"
              size="small"
              onPress={() => void applyConnectionConfig(draftEndpoint(), draftToken())}
            />
          </View>
        }
      >
        <View style={{ gap: 12 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
            <Badge
              label={`后端: ${serverInfo()?.runtime ?? "未检测"}`}
              tone={connStatus() === "connected" ? "up" : "warn"}
            />
            <Badge label={`模型: ${serverInfo()?.defaultModel ?? "-"}`} tone="neutral" />
            <Badge
              label={`Edge 节点: ${onlineEdgeNodes().length > 0 ? onlineEdgeNodes().join(", ") : "无在线节点"}`}
              tone={onlineEdgeNodes().length > 0 ? "accent" : "neutral"}
            />
          </View>

          <If when={Boolean(connError())}>
            <Text style={{ fontSize: 12, color: colors.down }}>{connError() ?? ""}</Text>
          </If>

          <View style={{ flexDirection: "row", gap: 6 }}>
            <Button
              testID="preset-local-btn"
              label="本机 Bun (7421)"
              size="small"
              variant="secondary"
              onPress={() => draftEndpoint.set("http://127.0.0.1:7421")}
            />
            <Button
              testID="preset-cf-btn"
              label="Cloudflare Workers"
              size="small"
              variant="secondary"
              onPress={() => draftEndpoint.set("https://pipa-v2.workers.dev")}
            />
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ fontSize: 12, color: colors.muted }}>后端地址（Endpoint）</Text>
            <Field
              testID="settings-endpoint-input"
              value={draftEndpoint()}
              onChange={(v) => draftEndpoint.set(v)}
              placeholder="http://127.0.0.1:7421 或 https://..."
            />
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ fontSize: 12, color: colors.muted }}>鉴权令牌（Bearer Token，可选）</Text>
            <Field
              testID="settings-token-input"
              value={draftToken()}
              masked
              onChange={(v) => draftToken.set(v)}
              placeholder="MASTER_SECRET"
            />
          </View>
        </View>
      </Dialog>

      <Toaster />
    </View>
  );
}
