import { Key, matchesKey, truncateToWidth } from "../../../host.ts";
import type { StateSnapshot, TaskView } from "../../../web/contract.ts";
import {
  fitLine,
  formatElapsedSince,
  renderSectionHeader,
  statusGlyph,
  uiColor,
  type SidebarTabContext,
  type SidebarTabView,
} from "./types.ts";

interface SelectableRow {
  row: number;
  id: string;
  action: () => void;
}

const FOCUS_STATUS_ORDER = ["review", "running", "blocked", "waiting", "ready", "failed"] as const;

function sortFocusTasks(tasks: readonly TaskView[], today: string): TaskView[] {
  const rank = (status: string) => {
    const idx = FOCUS_STATUS_ORDER.indexOf(status as (typeof FOCUS_STATUS_ORDER)[number]);
    return idx === -1 ? 99 : idx;
  };
  return tasks
    .filter((t) => !["done", "dropped", "candidate"].includes(t.status))
    .sort((a, b) => {
      const ra = rank(a.status);
      const rb = rank(b.status);
      if (ra !== rb) return ra - rb;
      const aToday = a.planned === today ? 0 : 1;
      const bToday = b.planned === today ? 0 : 1;
      if (aToday !== bToday) return aToday - bToday;
      return (b.updated ?? "").localeCompare(a.updated ?? "");
    });
}

/**
 * 侧边栏 Tab 1：今日总览（运行中 Worker 槽位 + 待决提问入口 + 今日重点任务）。
 */
export class OverviewTab implements SidebarTabView {
  readonly id = "overview" as const;
  readonly label = "总览";

  private readonly ctx: SidebarTabContext;
  private selectedId?: string;
  private lastWidth = 40;
  private items: SelectableRow[] = [];
  private readonly liveToolByTask = new Map<string, string>();
  private readonly unsubs: (() => void)[] = [];

  constructor(ctx: SidebarTabContext) {
    this.ctx = ctx;
    this.unsubs.push(
      ctx.client.on("worker_tool", (ev) => {
        if (ev.end) {
          this.liveToolByTask.delete(ev.taskId);
        } else {
          this.liveToolByTask.set(ev.taskId, ev.name);
        }
        ctx.requestRender();
      }),
      ctx.client.on("assignment", (a) => {
        if (a.status !== "running") this.liveToolByTask.delete(a.taskId);
        ctx.requestRender();
      }),
    );
  }

  badge(snapshot: StateSnapshot | undefined): string | undefined {
    if (!snapshot) return undefined;
    const pending = snapshot.decisions.filter((d) => d.status === "pending").length;
    if (pending > 0) return `${pending}!`;
    const running = snapshot.assignments.filter((a) => a.status === "running").length;
    return running > 0 ? String(running) : undefined;
  }

  getSelectedRow(): number | undefined {
    return this.items.find((item) => item.id === this.selectedId)?.row;
  }

  renderBody(width: number): readonly string[] {
    this.lastWidth = width;
    const theme = this.ctx.getTheme();
    const snap = this.ctx.getSnapshot();
    const lines: string[] = [];
    const nextItems: SelectableRow[] = [];

    if (!snap) {
      this.items = [];
      return [fitLine(uiColor.fg(theme, "dim", " 正在加载内核状态…"), width)];
    }

    const running = snap.assignments.filter((a) => a.status === "running");
    const pending = snap.decisions.filter((d) => d.status === "pending");
    const focusTasks = sortFocusTasks(snap.tasks, snap.today);
    const ids = [
      ...running.map((a) => `worker:${a.taskId}`),
      ...pending.map((d) => `decision:${d.id}`),
      ...focusTasks.map((t) => `task:${t.id}`),
    ];
    if (!this.selectedId || !ids.includes(this.selectedId)) this.selectedId = ids[0];

    const pushRow = (text: string, selectable?: { id: string; action: () => void }) => {
      const row = lines.length;
      if (selectable) {
        nextItems.push({ row, id: selectable.id, action: selectable.action });
        const selected = selectable.id === this.selectedId;
        const prefix = selected ? uiColor.fg(theme, "accent", "▸") : " ";
        const raw = `${prefix}${text}`;
        const fitted = fitLine(raw, width);
        lines.push(selected ? uiColor.bg(theme, "selectedBg", fitted) : fitted);
      } else {
        lines.push(fitLine(text, width));
      }
    };

    // 1. 运行中 Workers
    lines.push(renderSectionHeader("Workers", `${running.length}/${snap.system.maxWorkers}`, width, theme));
    if (running.length === 0) {
      pushRow(uiColor.fg(theme, "dim", "  空闲中"));
    } else {
      const taskById = new Map(snap.tasks.map((t) => [t.id, t]));
      for (const a of running) {
        const task = taskById.get(a.taskId);
        const elapsed = formatElapsedSince(a.startedAt);
        const liveTool = this.liveToolByTask.get(a.taskId);
        const toolTag = liveTool ? ` · ${liveTool}` : "";
        const title = task?.title ? ` ${task.title}` : "";
        const line = `${uiColor.fg(theme, "accent", "●")} ${uiColor.bold(theme, a.taskId)} ${uiColor.fg(theme, "muted", a.role)}${elapsed ? uiColor.fg(theme, "dim", ` ${elapsed}`) : ""}${uiColor.fg(theme, "dim", toolTag)}`;
        pushRow(line, {
          id: `worker:${a.taskId}`,
          action: () => this.ctx.openWorker(a.taskId),
        });
        if (title) {
          pushRow(uiColor.fg(theme, "dim", `   ${truncateToWidth(title.trim(), Math.max(8, width - 4), "…")}`));
        }
      }
    }
    lines.push(fitLine("", width));

    // 2. 待决提问（有待决时高亮展示）
    if (pending.length > 0) {
      lines.push(renderSectionHeader("待你决定", String(pending.length), width, theme));
      for (const d of pending) {
        const preview = d.question.replace(/\s+/g, " ").trim();
        const tag = d.taskId ? `${d.taskId} ` : "";
        const line = `${uiColor.fg(theme, "warning", "◆")} ${uiColor.fg(theme, "warning", tag)}${preview}`;
        pushRow(line, {
          id: `decision:${d.id}`,
          action: () => {
            void this.ctx.openAsk(d.id);
          },
        });
      }
      lines.push(fitLine("", width));
    }

    // 3. 今日重点任务
    const candidateCount = snap.tasks.filter((t) => t.status === "candidate").length;
    const doneToday = snap.tasks.filter((t) => t.status === "done" && (t.updated?.startsWith(snap.today) || t.planned === snap.today)).length;
    lines.push(renderSectionHeader("活跃任务", `${focusTasks.length} 项`, width, theme));

    if (focusTasks.length === 0) {
      pushRow(uiColor.fg(theme, "dim", "  暂无待办或进行中任务"));
    } else {
      for (const t of focusTasks) {
        const glyph = statusGlyph(t.status, theme);
        const prio = t.priority === "high" ? uiColor.fg(theme, "error", "!") : "";
        const line = `${glyph}${prio} ${uiColor.fg(theme, "muted", t.id.slice(-7))} ${t.title}`;
        pushRow(line, {
          id: `task:${t.id}`,
          action: () => this.ctx.openTask(t.id),
        });
      }
    }

    lines.push(fitLine("", width));
    const summaryParts: string[] = [];
    if (candidateCount > 0) summaryParts.push(`候选 ${candidateCount}`);
    if (doneToday > 0) summaryParts.push(`今日完成 ${doneToday}`);
    if (snap.schedules.length > 0) summaryParts.push(`日程 ${snap.schedules.filter((s) => !s.disabled).length}`);
    if (summaryParts.length > 0) {
      pushRow(uiColor.fg(theme, "dim", ` ${summaryParts.join(" · ")}`));
    }

    this.items = nextItems;

    return lines;
  }

  renderFooter(width: number): readonly string[] {
    const theme = this.ctx.getTheme();
    return [fitLine(` ${uiColor.fg(theme, "dim", "Enter 打开 · r 刷新 · Alt+A 待决")}`, width)];
  }

  handleInput(data: string): boolean {
    // 输入可能先于下一帧到达，动作也要基于最新快照保持同一 ID。
    this.renderBody(this.lastWidth);
    const selectedIdx = this.items.findIndex((item) => item.id === this.selectedId);
    if (matchesKey(data, Key.up) || data === "k") {
      if (this.items.length > 0) {
        this.selectedId = this.items[(selectedIdx - 1 + this.items.length) % this.items.length]!.id;
      }
      return true;
    }
    if (matchesKey(data, Key.down) || data === "j") {
      if (this.items.length > 0) {
        this.selectedId = this.items[(selectedIdx + 1) % this.items.length]!.id;
      }
      return true;
    }
    if (matchesKey(data, Key.enter)) {
      const target = this.items.find((item) => item.id === this.selectedId);
      if (target) target.action();
      return true;
    }
    if (data === "r") {
      void this.ctx.refreshSnapshot();
      return true;
    }
    return false;
  }

  handleBodyClick(row: number): boolean {
    const idx = this.items.findIndex((item) => item.row === row);
    if (idx < 0) return false;
    this.selectedId = this.items[idx].id;
    this.items[idx].action();
    return true;
  }

  dispose(): void {
    for (const off of this.unsubs) off();
    this.unsubs.length = 0;
  }
}
