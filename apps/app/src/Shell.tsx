// 全端响应式主壳（Desktop AppKit/Web 三栏布局 ⇄ Mobile iOS/Android 底部 Tab 栏）
import { keymap, platform, Text, View } from "nsh";
import {
  activeScheduleCount,
  activeTab,
  bootstrapApp,
  connStatus,
  pendingGateCount,
  setTransport,
} from "./client/store";
import type { PipaV2Transport } from "./client/transport";
import type { AppTab } from "./client/types";
import { Badge, colors, Icon, type IconName, Logo, Press, radius, Toaster } from "./ui";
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

  keymap.bind("mod+1", () => activeTab.set("now"));
  keymap.bind("mod+2", () => activeTab.set("projects"));
  keymap.bind("mod+3", () => activeTab.set("schedules"));
  keymap.bind("mod+4", () => activeTab.set("blackboard"));
  keymap.bind("mod+5", () => activeTab.set("live"));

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

          <Text style={{ fontSize: 11, color: colors.muted }}>
            {connStatus() === "connected" ? "已连接 · 云端/本地同构" : "连接中..."}
          </Text>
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
              style={{ alignItems: "center", gap: 3, paddingHorizontal: 10, paddingVertical: 4 }}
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
        </View>
      </If>

      <Toaster />
    </View>
  );
}
