import {
  activeSection,
  appearance,
  initializeApp,
  newScheduleModalOpen,
  newTaskModalOpen,
  openDecisionById,
  paletteOpen,
  selectTask,
  setAppearance,
  snapshot,
  toggleSidebar,
} from "../client/store";
import { CommandPaletteModal, type PaletteItem } from "../ui";

export function CommandPalette() {
  const items = (): PaletteItem[] => {
    const snap = snapshot();
    const list: PaletteItem[] = [
      {
        id: "nav-chat",
        group: "导航",
        label: "前往：对话 (Router)",
        icon: "chat",
        shortcut: "mod+1",
        checked: activeSection() === "chat",
        keywords: ["chat", "router", "对话"],
        onSelect: () => activeSection.set("chat"),
      },
      {
        id: "nav-decisions",
        group: "导航",
        label: "前往：待决事项",
        icon: "inbox",
        shortcut: "mod+2",
        checked: activeSection() === "decisions",
        keywords: ["decisions", "inbox", "待决"],
        onSelect: () => activeSection.set("decisions"),
      },
      {
        id: "nav-tasks",
        group: "导航",
        label: "前往：任务工作台",
        icon: "tasks",
        shortcut: "mod+3",
        checked: activeSection() === "tasks",
        keywords: ["tasks", "workers", "任务"],
        onSelect: () => activeSection.set("tasks"),
      },
      {
        id: "nav-schedules",
        group: "导航",
        label: "前往：定时日程",
        icon: "clock",
        shortcut: "mod+4",
        checked: activeSection() === "schedules",
        keywords: ["schedules", "cron", "日程"],
        onSelect: () => activeSection.set("schedules"),
      },
      {
        id: "nav-settings",
        group: "导航",
        label: "前往：设置与后台服务",
        icon: "settings",
        shortcut: "mod+5",
        checked: activeSection() === "settings",
        keywords: ["settings", "daemon", "设置"],
        onSelect: () => activeSection.set("settings"),
      },
      { id: "nav-review", group: "导航", label: "前往：规则与审计", icon: "file", shortcut: "mod+6", checked: activeSection() === "review", keywords: ["runbook", "memory", "audit", "提案"], onSelect: () => activeSection.set("review") },
      { id: "nav-management", group: "导航", label: "前往：角色与来源", icon: "folder", shortcut: "mod+7", checked: activeSection() === "management", keywords: ["roles", "connectors", "角色", "采集"], onSelect: () => activeSection.set("management") },
      {
        id: "act-new-task",
        group: "操作",
        label: "新建任务",
        icon: "plus",
        keywords: ["new task", "创建任务"],
        onSelect: () => {
          activeSection.set("tasks");
          newTaskModalOpen.set(true);
        },
      },
      {
        id: "act-new-schedule",
        group: "操作",
        label: "新建定时日程",
        icon: "clock",
        keywords: ["new schedule", "创建日程"],
        onSelect: () => {
          activeSection.set("schedules");
          newScheduleModalOpen.set(true);
        },
      },
      {
        id: "act-toggle-sidebar",
        group: "操作",
        label: "切换侧边栏显隐",
        icon: "sidebar",
        shortcut: "mod+b",
        onSelect: () => toggleSidebar(),
      },
      {
        id: "act-reconnect",
        group: "操作",
        label: "重新连接后台服务",
        icon: "refresh",
        onSelect: () => void initializeApp({ autoLaunchDaemon: true }),
      },
      {
        id: "act-theme-cycle",
        group: "外观",
        label: appearance() === "dark" ? "切换到浅色纸白外观" : "切换到深色石墨外观",
        icon: appearance() === "dark" ? "sun" : "moon",
        onSelect: () => setAppearance(appearance() === "dark" ? "light" : "dark"),
      },
    ];

    for (const dec of snap?.decisions ?? []) {
      if (dec.status !== "pending") continue;
      list.push({
        id: `dec-${dec.id}`,
        group: "待决事项",
        label: dec.question,
        detail: dec.taskId ? `关联任务：${dec.taskId}` : dec.kind,
        note: dec.level,
        icon: "inbox",
        onSelect: () => void openDecisionById(dec.id),
      });
    }

    for (const t of (snap?.tasks ?? []).slice(0, 12)) {
      list.push({
        id: `task-${t.id}`,
        group: "任务",
        label: `${t.id} · ${t.title}`,
        note: t.status,
        icon: "tasks",
        onSelect: () => void selectTask(t.id),
      });
    }

    return list;
  };

  return (
    <CommandPaletteModal
      open={paletteOpen()}
      onClose={() => paletteOpen.set(false)}
      items={items()}
    />
  );
}
