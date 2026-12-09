import { type JSX, keymap, Text, View } from "nsh";
import { isAvailable as hasWindow, titleBar } from "nsh/desktop";
import {
  activeSection,
  type AppSection,
  connStatus,
  daemonStatus,
  initializeApp,
  paletteOpen,
  sidebarOpen,
  snapshot,
  toggleSidebar,
} from "../client/store";
import { Button, colors, isTerminal, Kbd, Status, ToolButton, type Tone, WindowTitleBar } from "../ui";

const SECTION_TITLE: Record<AppSection, string> = {
  chat: "对话",
  decisions: "待决事项",
  tasks: "任务工作台",
  schedules: "定时日程",
  settings: "设置",
  review: "规则与审计",
  management: "角色管理",
};

function connectionIndicator(): { label: string; tone: Tone } {
  switch (connStatus()) {
    case "connected":
      return {
        label: daemonStatus()?.setup ? "等待初始化" : "后台已连接",
        tone: daemonStatus()?.setup ? "warn" : "up",
      };
    case "connecting":
    case "reconnecting":
      return { label: "正在重连", tone: "warn" };
    case "error":
      return { label: "连接异常", tone: "danger" };
    default:
      return { label: "未连接", tone: "neutral" };
  }
}

export function TitleBar(props: { action?: JSX.Element; hideSidebarToggle?: boolean; hideWorkspaceActions?: boolean }) {
  const barHeight = () => (isTerminal ? 32 : hasWindow ? titleBar().height || 44 : 44);
  const leftPad = () => (isTerminal ? 10 : props.hideSidebarToggle || !sidebarOpen() ? Math.max(14, (hasWindow ? titleBar().left : 0) + 12) : 14);
  const conn = () => connectionIndicator();
  const cmdHint = keymap.label("mod+k");
  const vaultName = () => {
    const v = snapshot()?.vault ?? daemonStatus()?.vault;
    if (!v) return null;
    const parts = v.split("/").filter(Boolean);
    return parts[parts.length - 1] ?? v;
  };

  return (
    <WindowTitleBar
      style={{
        backgroundColor: colors.inset,
        borderBottomWidth: 1,
        borderBottomColor: colors.line,
      }}
    >
      <View
        style={{
          flex: 1,
          height: barHeight(),
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: isTerminal ? 8 : 10,
          paddingLeft: leftPad(),
          paddingRight: isTerminal ? 10 : 14,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
          <If when={!props.hideSidebarToggle}>
            <ToolButton
              testID="sidebar-toggle-btn"
              icon="sidebar"
              label={sidebarOpen() ? "收起侧栏" : "展开侧栏"}
              on={sidebarOpen()}
              onPress={toggleSidebar}
            />
          </If>
          <Text style={{ fontSize: 13, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>
            {SECTION_TITLE[activeSection()]}
          </Text>
          <If when={vaultName()}>
            <Text style={{ fontSize: 12, color: colors.faint, numberOfLines: 1 }}>/ {vaultName()}</Text>
          </If>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <Status label={conn().label} tone={conn().tone} />
          <If when={!props.hideWorkspaceActions && (connStatus() === "error" || connStatus() === "disconnected")}>
            <Button
              testID="titlebar-reconnect-btn"
              label="重连"
              icon="refresh"
              variant="secondary"
              size="small"
              onPress={() => void initializeApp({ autoLaunchDaemon: true })}
            />
          </If>
          <If when={!props.hideWorkspaceActions}>
            <Button
              testID="command-palette-trigger"
              label="命令"
              icon="search"
              variant="secondary"
              size="small"
              onPress={() => paletteOpen.set(true)}
            />
            <If when={cmdHint}>
              <Kbd label={cmdHint!} />
            </If>
          </If>
          {props.action}
        </View>
      </View>
    </WindowTitleBar>
  );
}
