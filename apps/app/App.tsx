// Pipa v2 全端唯一入口：同一份 TSX 原生编译 Web / macOS (AppKit + MenuBar) / iOS (UIKit) / Android
import { effect, mount } from "nsh";
import { Application, isAvailable as desktopAvailable, Tray, Window } from "nsh/desktop";
import trayIcon from "./assets/tray.svg";
import { activeScheduleCount, activeTab, pendingGateCount } from "./src/client/store";
import { PipaV2Shell } from "./src/Shell";
import { colors } from "./src/ui";

function App() {
  if (!desktopAvailable) {
    return <PipaV2Shell />;
  }

  Application.setQuitMode("explicit");

  effect(() => {
    const pending = pendingGateCount();
    const activeScheds = activeScheduleCount();
    Tray.set({
      icon: trayIcon,
      tooltip: `pipa v2 · ${pending} 待拍板 / ${activeScheds} 定时监控`,
      title: [
        { text: ` ${pending}待审`, color: pending > 0 ? colors.warn : colors.muted },
        { text: ` · ${activeScheds}定时`, color: activeScheds > 0 ? colors.accent : colors.muted },
      ],
      menu: [
        {
          label: `待拍板 (${pending})`,
          onSelect: () => {
            Window.get("main")?.show();
            activeTab.set("now");
          },
        },
        {
          label: `定时日程 (${activeScheds})`,
          onSelect: () => {
            Window.get("main")?.show();
            activeTab.set("schedules");
          },
        },
        { type: "separator" },
        { label: "退出 pipa", shortcut: "mod+q", onSelect: () => Application.quit() },
      ],
    });
  });

  return (
    <Window
      id="main"
      title="pipa"
      defaultSize={{ width: 1160, height: 740 }}
      minSize={{ width: 880, height: 600 }}
      titleBar={{ style: "hidden", height: 44 }}
    >
      <PipaV2Shell />
    </Window>
  );
}

mount(() => <App />);
