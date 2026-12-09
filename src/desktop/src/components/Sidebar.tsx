import { Scroll, Text, View } from "nsh";
import { isAvailable as hasWindow, titleBar } from "nsh/desktop";
import { PipaPlatform } from "pipa-native";
import {
  activeSection,
  type AppearancePref,
  appearance,
  type AppSection,
  confirmStopBackgroundDaemon,
  connStatus,
  pendingCount,
  runningCount,
  selectTask,
  setAppearance,
  sidebarOpen,
  snapshot,
  stoppingBackground,
} from "../client/store";
import {
  ActionMenu,
  type ActionMenuItem,
  alpha,
  Badge,
  colors,
  focusRing,
  Icon,
  type IconName,
  isTerminal,
  Logo,
  PopupTrigger,
  Press,
  radius,
  scrollbarTheme,
  WindowTitleBar,
} from "../ui";

export const SIDEBAR_WIDTH = isTerminal ? 196 : 232;

interface NavEntry {
  id: AppSection;
  label: string;
  icon: IconName;
  badge?: () => number;
  tone?: () => "warn" | "accent" | "neutral";
}

const NAV_ITEMS: NavEntry[] = [
  { id: "chat", label: "对话", icon: "chat" },
  {
    id: "decisions",
    label: "待决",
    icon: "inbox",
    badge: () => pendingCount(),
    tone: () => (pendingCount() > 0 ? "warn" : "neutral"),
  },
  {
    id: "tasks",
    label: "任务",
    icon: "tasks",
    badge: () => runningCount(),
    tone: () => (runningCount() > 0 ? "accent" : "neutral"),
  },
  { id: "schedules", label: "日程", icon: "clock" },
  { id: "review", label: "规则与审计", icon: "file" },
  { id: "management", label: "角色管理", icon: "folder" },
  { id: "settings", label: "设置", icon: "settings" },
];

export function Sidebar() {
  const barHeight = () => (isTerminal ? 32 : hasWindow ? titleBar().height || 44 : 44);
  const leftClearance = () => (isTerminal ? 10 : Math.max(14, (hasWindow ? titleBar().left : 0) + 6));
  const activeWorkers = () => (snapshot()?.assignments ?? []).filter((a) => a.status === "running");
  const vaultPath = () => snapshot()?.vault ?? "";
  const vaultShort = () => {
    const v = vaultPath();
    if (!v) return "未绑定 Vault";
    const parts = v.split("/").filter(Boolean);
    return parts[parts.length - 1] ?? v;
  };

  const quickMenu = (): ActionMenuItem[] => [
    ...(isTerminal
      ? []
      : [
          {
            id: "finder",
            label: "在 Finder 中显示 Vault",
            icon: "folder" as const,
            disabled: !vaultPath(),
            onSelect: () => {
              const v = vaultPath();
              if (v) void PipaPlatform.revealInFinder(v);
            },
          },
        ]),
    {
      id: "theme-system",
      label: "外观：跟随系统",
      icon: "monitor",
      checked: appearance() === "system",
      separatorBefore: !isTerminal,
      onSelect: () => setAppearance("system" satisfies AppearancePref),
    },
    {
      id: "theme-dark",
      label: "外观：深色石墨",
      icon: "moon",
      checked: appearance() === "dark",
      onSelect: () => setAppearance("dark"),
    },
    {
      id: "theme-light",
      label: "外观：浅色纸白",
      icon: "sun",
      checked: appearance() === "light",
      onSelect: () => setAppearance("light"),
    },
    {
      id: "stop-daemon",
      label: "停止后台服务",
      icon: "stop",
      danger: true,
      separatorBefore: true,
      disabled: connStatus() !== "connected" || stoppingBackground(),
      onSelect: () => void confirmStopBackgroundDaemon(),
    },
  ];

  return (
    <View
      style={{
        width: SIDEBAR_WIDTH,
        backgroundColor: colors.sidebar,
        borderRightWidth: 1,
        borderRightColor: colors.sidebarBorder,
        flexDirection: "column",
      }}
    >
      <WindowTitleBar>
        <View
          style={{
            height: barHeight(),
            paddingLeft: leftClearance(),
            paddingRight: 12,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: isTerminal ? "flex-start" : "flex-end",
            gap: 8,
            borderBottomWidth: 1,
            borderBottomColor: colors.line,
          }}
        >
          <Logo size={18} />
          <Text style={{ fontSize: 13, fontWeight: "600", color: colors.text }}>pipa</Text>
        </View>
      </WindowTitleBar>

      <Scroll style={{ flex: 1 }} scrollbar={scrollbarTheme}>
        <View style={{ padding: 10, gap: 4 }}>
          <Text style={{ fontSize: 11, fontWeight: "600", color: colors.faint, paddingHorizontal: 8, paddingVertical: 4 }}>
            工作区
          </Text>
          <Each of={NAV_ITEMS}>
            {(item) => {
              const selected = () => activeSection() === item().id;
              const count = () => item().badge?.() ?? 0;
              return (
                <Press
                  testID={`nav-${item().id}`}
                  onPress={() => activeSection.set(item().id)}
                  hoverStyle={selected() ? undefined : { backgroundColor: alpha(colors.text, 0.05) }}
                  style={{
                    height: 30,
                    paddingHorizontal: 8,
                    borderRadius: radius.control,
                    borderCurve: "continuous",
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    backgroundColor: selected() ? colors.sidebarSelected : "transparent",
                    borderWidth: 1,
                    borderColor: selected() ? colors.border : "transparent",
                  }}
                >
                  <Icon
                    name={item().icon}
                    size={14}
                    tint={selected() ? colors.accent : colors.muted}
                  />
                  <Text
                    style={{
                      flex: 1,
                      fontSize: 13,
                      fontWeight: selected() ? "600" : "400",
                      color: selected() ? colors.text : colors.muted,
                    }}
                  >
                    {item().label}
                  </Text>
                  <If when={count() > 0}>
                    <Badge label={String(count())} tone={item().tone?.() ?? "neutral"} />
                  </If>
                </Press>
              );
            }}
          </Each>

          <If when={activeWorkers().length > 0}>
            <View style={{ marginTop: 14, gap: 4 }}>
              <Text style={{ fontSize: 11, fontWeight: "600", color: colors.faint, paddingHorizontal: 8, paddingVertical: 4 }}>
                运行中的 Worker
              </Text>
              <Each of={activeWorkers()}>
                {(worker) => (
                  <Press
                    onPress={() => void selectTask(worker().taskId)}
                    hoverStyle={{ backgroundColor: alpha(colors.text, 0.05) }}
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 6,
                      borderRadius: radius.control,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 8,
                    }}
                  >
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 3,
                        backgroundColor: colors.accent,
                      }}
                    />
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={{ fontSize: 12, fontWeight: "500", color: colors.text, numberOfLines: 1 }}>
                        {worker().taskId}
                      </Text>
                      <Text style={{ fontSize: 11, color: colors.muted, numberOfLines: 1 }}>{worker().role}</Text>
                    </View>
                  </Press>
                )}
              </Each>
            </View>
          </If>
        </View>
      </Scroll>

      <View
        style={{
          padding: 10,
          borderTopWidth: 1,
          borderTopColor: colors.line,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        }}
      >
        <Icon name="folder" size={14} tint={colors.muted} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ fontSize: 12, fontWeight: "500", color: colors.text, numberOfLines: 1 }}>{vaultShort()}</Text>
          <Text style={{ fontSize: 10.5, color: colors.faint, numberOfLines: 1 }}>{vaultPath() || "等待选择目录"}</Text>
        </View>
        <ActionMenu
          items={quickMenu()}
          placement="top"
          align="end"
          trigger={
            <PopupTrigger
              testID="sidebar-quick-menu"
              icon="chevron-up"
              label={isTerminal ? "菜单" : ""}
              accessibilityLabel="工作区操作菜单"
              variant="ghost"
              size={isTerminal ? "small" : undefined}
              iconSize={isTerminal ? undefined : 24}
            />
          }
        />
      </View>
    </View>
  );
}
