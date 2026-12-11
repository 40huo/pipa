// 全端响应式主壳（Desktop AppKit/Web 三栏布局 ⇄ Mobile iOS/Android 底部 Tab 栏 + 设置中心）
import { keymap, platform, Text, View } from "nsh";
import {
  activeScheduleCount,
  activeTab,
  bootstrapApp,
  connStatus,
  llmConfig,
  onlineEdgeNodes,
  openSettings,
  outboxCount,
  pendingGateCount,
  serverInfo,
  setTransport,
} from "./client/store";
import type { PipaV2Transport } from "./client/transport";
import type { AppTab } from "./client/types";
import { Badge, colors, Icon, type IconName, Logo, Press, radius, Status, Toaster } from "./ui";
import { BlackboardView } from "./views/BlackboardView";
import { LiveView } from "./views/LiveView";
import { NowView } from "./views/NowView";
import { ProjectsView } from "./views/ProjectsView";
import { SchedulesView } from "./views/SchedulesView";
import { SettingsDialog } from "./views/SettingsDialog";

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

  keymap.bind("mod+1", () => activeTab.set("now"));
  keymap.bind("mod+2", () => activeTab.set("projects"));
  keymap.bind("mod+3", () => activeTab.set("schedules"));
  keymap.bind("mod+4", () => activeTab.set("blackboard"));
  keymap.bind("mod+5", () => activeTab.set("live"));
  keymap.bind("mod+,", () => openSettings("llm"));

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
              onPress={() => openSettings(llmConfig().activeProviderId ? "llm" : "llm")}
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
                  connStatus() !== "connected"
                    ? connStatus() === "error"
                      ? "连接异常 · 设置"
                      : "连接中..."
                    : llmConfig().activeProviderId
                      ? serverInfo()?.defaultModel ?? "模型已就绪"
                      : "配置模型 API"
                }
                tone={
                  connStatus() === "error"
                    ? "down"
                    : !llmConfig().activeProviderId
                      ? "warn"
                      : "up"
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
            onPress={() => openSettings("llm")}
            style={{ alignItems: "center", gap: 3, paddingHorizontal: 8, paddingVertical: 4 }}
          >
            <Icon name="settings" size={18} tint={colors.muted} />
            <Text style={{ fontSize: 11, color: colors.muted }}>设置</Text>
          </Press>
        </View>
      </If>

      <SettingsDialog />
      <Toaster />
    </View>
  );
}
