import { effect, mount, Notifications, platform } from "nsh";
import { Application, isAvailable as desktopAvailable, Menu, Tray, Window, type WindowRef } from "nsh/desktop";
import trayIcon from "./assets/tray.svg";
import { PipaDesktopShell } from "./src/AppShell";
import {
  activeSection,
  confirmStopBackgroundDaemon,
  connStatus,
  newScheduleModalOpen,
  openDecisionById,
  paletteOpen,
  pendingCount,
  runningCount,
  savedPlacement,
  saveWindowPlacement,
  stoppingBackground,
  toggleSidebar,
} from "./src/client/store";
import { colors } from "./src/ui";

function App() {
  if (platform.idiom === "terminal") {
    return <PipaDesktopShell />;
  }

  let mainWindow: WindowRef | null = null;
  let restoredPlacement = false;

  const showMainWindow = () => {
    const win = Window.get("main") ?? mainWindow;
    if (win) {
      win.show();
      win.focus();
    }
  };

  if (desktopAvailable) {
    Application.setQuitMode("explicit");

    Application.on("reopen", () => {
      showMainWindow();
    });

    Application.on("quitRequest", () => {
      Application.quit();
    });

    effect(() => {
      const pending = pendingCount();
      const running = runningCount();
      Tray.set({
        icon: trayIcon,
        tooltip: `pipa · ${pending} 待决 / ${running} 运行中`,
        title: [
          {
            text: ` ${pending}待决`,
            color: pending > 0 ? colors.warn : colors.muted,
          },
          {
            text: ` · ${running}运行`,
            color: running > 0 ? colors.accent : colors.muted,
          },
        ],
        menu: [
          { label: "打开主窗口", onSelect: () => showMainWindow() },
          {
            label: `待决事项 (${pending})`,
            onSelect: () => {
              showMainWindow();
              activeSection.set("decisions");
            },
          },
          {
            label: "新建定时日程",
            onSelect: () => {
              showMainWindow();
              activeSection.set("schedules");
              newScheduleModalOpen.set(true);
            },
          },
          { type: "separator" },
          {
            label: "退出前台界面",
            shortcut: "mod+q",
            onSelect: () => Application.quit(),
          },
          {
            label: "停止后台服务",
            disabled: connStatus() !== "connected" || stoppingBackground(),
            onSelect: () => {
              showMainWindow();
              void confirmStopBackgroundDaemon();
            },
          },
        ],
      });
    });

    Menu.setApplicationMenu([
      {
        label: "pipa",
        submenu: [
          { role: "about" },
          { type: "separator" },
          {
            label: "偏好设置…",
            shortcut: "mod+,",
            onSelect: () => {
              showMainWindow();
              activeSection.set("settings");
            },
          },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "showAll" },
          { type: "separator" },
          { label: "退出前台", role: "quit" },
        ],
      },
      {
        label: "编辑",
        submenu: [
          { role: "undo" },
          { role: "redo" },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
        ],
      },
      {
        label: "视图",
        submenu: [
          { label: "快速命令面板", shortcut: "mod+k", onSelect: () => paletteOpen.set(true) },
          { label: "切换侧边栏", shortcut: "mod+b", onSelect: () => toggleSidebar() },
          { type: "separator" },
          { label: "对话", shortcut: "mod+1", onSelect: () => activeSection.set("chat") },
          { label: "待决事项", shortcut: "mod+2", onSelect: () => activeSection.set("decisions") },
          { label: "任务工作台", shortcut: "mod+3", onSelect: () => activeSection.set("tasks") },
          { label: "定时日程", shortcut: "mod+4", onSelect: () => activeSection.set("schedules") },
          { label: "设置", shortcut: "mod+5", onSelect: () => activeSection.set("settings") },
          { label: "规则与审计", shortcut: "mod+6", onSelect: () => activeSection.set("review") },
          { label: "角色管理", shortcut: "mod+7", onSelect: () => activeSection.set("management") },
        ],
      },
      {
        label: "窗口",
        submenu: [
          { role: "minimize" },
          { role: "zoom" },
          { type: "separator" },
          { label: "关闭窗口（保持后台运行）", role: "close" },
        ],
      },
    ]);
  }

  try {
    Notifications.on("press", ({ id }) => {
      showMainWindow();
      if (id) void openDecisionById(id);
    });
  } catch {
    // 非通知能力环境忽略。
  }

  effect(() => {
    const p = savedPlacement();
    if (!restoredPlacement && p && mainWindow) {
      restoredPlacement = true;
      mainWindow.setPlacement(p);
    }
  });

  return (
    <Window
      id="main"
      title="pipa"
      titleBar={{ style: "hidden", height: 44 }}
      defaultSize={{ width: 1160, height: 740 }}
      minSize={{ width: 880, height: 600 }}
      closeOnPress={false}
      onClosePress={() => mainWindow?.hide()}
      onBoundsChange={() => {
        const st = mainWindow?.state();
        if (st?.placement) saveWindowPlacement(st.placement);
      }}
      ref={(ref) => {
        mainWindow = ref;
        const p = savedPlacement();
        if (!restoredPlacement && p) {
          restoredPlacement = true;
          ref.setPlacement(p);
        }
      }}
    >
      <PipaDesktopShell />
    </Window>
  );
}

mount(() => <App />);
