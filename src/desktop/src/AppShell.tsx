import { keymap, Text, View } from "nsh";
import {
  activeSection,
  connError,
  connStatus,
  initializeApp,
  isSetupRequired,
  paletteOpen,
  setAppTransport,
  sidebarOpen,
  snapshot,
  toggleSidebar,
} from "./client/store";
import type { PipaTransport } from "./client/transport";
import { CommandPalette } from "./components/CommandPalette";
import { Sidebar } from "./components/Sidebar";
import { TitleBar } from "./components/TitleBar";
import { ChatScreen } from "./screens/ChatScreen";
import { DecisionsScreen } from "./screens/DecisionsScreen";
import { SchedulesScreen } from "./screens/SchedulesScreen";
import { ManagementScreen } from "./screens/ManagementScreen";
import { ReviewScreen } from "./screens/ReviewScreen";
import { SettingsScreen } from "./screens/SettingsScreen";
import { SetupScreen } from "./screens/SetupScreen";
import { TasksScreen } from "./screens/TasksScreen";
import { Button, colors, Toaster } from "./ui";

export function PipaDesktopShell(props: { transport?: PipaTransport; autoLaunchDaemon?: boolean }) {
  if (props.transport) {
    setAppTransport(props.transport);
  }
  const connect = () => void initializeApp({ autoLaunchDaemon: props.autoLaunchDaemon ?? !props.transport }).catch(() => {
    // 连接异常由 connStatus/connError 呈现，不阻塞壳层挂载。
  });
  connect();

  keymap.bind("mod+k", () => paletteOpen.set(!paletteOpen()));
  keymap.bind("mod+b", () => toggleSidebar());
  keymap.bind("mod+1", () => activeSection.set("chat"));
  keymap.bind("mod+2", () => activeSection.set("decisions"));
  keymap.bind("mod+3", () => activeSection.set("tasks"));
  keymap.bind("mod+4", () => activeSection.set("schedules"));
  keymap.bind("mod+5", () => activeSection.set("settings"));
  keymap.bind("mod+6", () => activeSection.set("review"));
  keymap.bind("mod+7", () => activeSection.set("management"));

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <If when={snapshot() !== null} else={<StartupPanel reconnect={connect} />}>
        <If
          when={!isSetupRequired()}
          else={
            <View style={{ flex: 1 }}>
              <TitleBar hideSidebarToggle hideWorkspaceActions />
              <SetupScreen />
            </View>
          }
        >
          <View style={{ flex: 1, flexDirection: "row" }}>
            <If when={sidebarOpen()}>
              <Sidebar />
            </If>

            <View style={{ flex: 1, minWidth: 0, flexDirection: "column" }}>
              <TitleBar />
              <View style={{ flex: 1, minHeight: 0 }}>
                <If when={activeSection() === "chat"}>
                  <ChatScreen />
                </If>
                <If when={activeSection() === "decisions"}>
                  <DecisionsScreen />
                </If>
                <If when={activeSection() === "tasks"}>
                  <TasksScreen />
                </If>
                <If when={activeSection() === "schedules"}>
                  <SchedulesScreen />
                </If>
                <If when={activeSection() === "management"}>
                  <ManagementScreen />
                </If>
                <If when={activeSection() === "review"}>
                  <ReviewScreen />
                </If>
                <If when={activeSection() === "settings"}>
                  <SettingsScreen />
                </If>
              </View>
            </View>
          </View>
        </If>
      </If>

      <If when={snapshot() !== null && !isSetupRequired()}><CommandPalette /></If>
      <Toaster />
    </View>
  );
}

function StartupPanel(props: { reconnect: () => void }) {
  return (
    <View style={{ flex: 1 }}>
      <TitleBar hideSidebarToggle hideWorkspaceActions />
      <View style={{ flex: 1, justifyContent: "center", alignItems: "center", gap: 12, padding: 28 }}>
        <Text style={{ color: colors.text, fontSize: 16 }}>
          {connStatus() === "error" ? "无法连接后台服务" : "正在连接后台服务…"}
        </Text>
        <If when={connStatus() === "error" || connStatus() === "reconnecting"}>
          <Text style={{ color: colors.muted }}>{connError() ?? "等待后台服务恢复"}</Text>
          <Button testID="startup-retry-btn" label="重连后台" onPress={props.reconnect} />
        </If>
      </View>
    </View>
  );
}
