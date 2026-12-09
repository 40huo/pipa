import { Key, matchesKey, visibleWidth, wrapTextWithAnsi } from "../../../host.ts";
import { openTextViewer, plainViewerText, transcriptText } from "../viewer.ts";
import { STATUS_LABEL, STATUSES, type StateSnapshot, type TaskDetail, type TaskView } from "../../../contract.ts";
import {
  fitLine,
  formatStatusTag,
  renderSectionHeader,
  statusGlyph,
  uiColor,
  type ClickRegion,
  type SidebarTabContext,
  type SidebarTabView,
} from "./types.ts";

export type TaskFilterKey = "active" | "review" | "candidate" | "all";

const FILTERS: { key: TaskFilterKey; label: string }[] = [
  { key: "active", label: "活跃" },
  { key: "review", label: "待审" },
  { key: "candidate", label: "候选" },
  { key: "all", label: "全部" },
];

const GROUP_ORDER = ["review", "running", "blocked", "waiting", "ready", "failed", "candidate", "done", "dropped"] as const;

interface TaskListRow {
  row: number;
  task: TaskView;
}

function matchesFilter(task: TaskView, filter: TaskFilterKey): boolean {
  switch (filter) {
    case "active":
      return !["done", "dropped", "candidate"].includes(task.status);
    case "review":
      return task.status === "review";
    case "candidate":
      return task.status === "candidate";
    case "all":
      return true;
  }
}

/**
 * 侧边栏 Tab 2：任务分组列表、详情预览与快捷操作（新建 / 改状态 / 派工 / 中止 / 跳转盯盘）。
 */
export class TasksTab implements SidebarTabView {
  readonly id = "tasks" as const;
  readonly label = "任务";

  private readonly ctx: SidebarTabContext;
  private filter: TaskFilterKey = "active";
  private selectedId?: string;
  private listRows: TaskListRow[] = [];
  private clickRegions: ClickRegion[] = [];

  private detailTaskId?: string;
  private detail?: TaskDetail;
  private detailLoading = false;
  private detailError?: string;
  private busyAction = false;
  private detailGeneration = 0;
  private detailRequest?: Promise<void>;
  private detailDirty = false;
  private suspended = false;
  private viewerAbort?: AbortController;

  constructor(ctx: SidebarTabContext) {
    this.ctx = ctx;
  }

  badge(snapshot: StateSnapshot | undefined): string | undefined {
    if (!snapshot) return undefined;
    const review = snapshot.tasks.filter((t) => t.status === "review").length;
    if (review > 0) return `${review}审`;
    const active = snapshot.tasks.filter((t) => !["done", "dropped", "candidate"].includes(t.status)).length;
    return active > 0 ? String(active) : undefined;
  }

  getSelectedRow(): number | undefined {
    if (this.detailTaskId) return undefined;
    return this.listRows.find((r) => r.task.id === this.selectedId)?.row;
  }

  /** 从外部（例如总览页点击任务）直达指定任务详情。 */
  openTask(taskId: string): void {
    this.detailGeneration++;
    this.detailRequest = undefined;
    this.detailTaskId = taskId;
    this.detail = undefined;
    this.detailError = undefined;
    void this.loadDetail(taskId);
    this.ctx.requestRender();
  }

  onSnapshot(): void {
    if (this.detailTaskId) {
      void this.loadDetail(this.detailTaskId, true);
    }
  }

  private loadDetail(taskId: string, silent = false): Promise<void> {
    if (this.suspended) return Promise.resolve();
    this.detailDirty = true;
    if (this.detailRequest) return this.detailRequest;
    const generation = this.detailGeneration;
    if (!silent) this.detailLoading = true;
    const request = Promise.resolve().then(async () => {
      while (generation === this.detailGeneration && this.detailDirty) {
        this.detailDirty = false;
        try {
          const data = await this.ctx.client.tasks.get(taskId);
          if (generation !== this.detailGeneration) return;
          if (this.detailDirty) continue;
          this.detail = data;
          this.detailError = undefined;
        } catch (error) {
          if (generation !== this.detailGeneration) return;
          if (this.detailDirty) continue;
          this.detailError = error instanceof Error ? error.message : String(error);
        }
      }
    }).finally(() => {
      if (this.detailRequest !== request) return;
      this.detailRequest = undefined;
      this.detailLoading = false;
      this.ctx.requestRender();
    });
    this.detailRequest = request;
    this.ctx.requestRender();
    return request;
  }

  suspend(): void {
    this.viewerAbort?.abort();
    this.viewerAbort = undefined;
    this.suspended = true;
    this.detailGeneration++;
    this.detailRequest = undefined;
    this.detailLoading = false;
  }

  /** 切换 Vault 时清理旧工作区的选中项与详情缓存，避免旧任务残留在新界面。 */
  resetForVaultSwitch(): void {
    this.suspend();
    this.detailTaskId = undefined;
    this.detail = undefined;
    this.detailError = undefined;
    this.selectedId = undefined;
    this.listRows = [];
  }

  resume(): void {
    this.suspended = false;
  }

  private orderedFilteredTasks(): TaskView[] {
    const snap = this.ctx.getSnapshot();
    if (!snap) return [];
    const filtered = snap.tasks.filter((t) => matchesFilter(t, this.filter));
    const byStatus = new Map<string, TaskView[]>();
    for (const t of filtered) {
      const key = t.status || "other";
      const list = byStatus.get(key) ?? [];
      list.push(t);
      byStatus.set(key, list);
    }
    const orderedStatuses = [
      ...GROUP_ORDER.filter((s) => byStatus.has(s)),
      ...[...byStatus.keys()].filter((s) => !GROUP_ORDER.includes(s as (typeof GROUP_ORDER)[number])),
    ];
    const out: TaskView[] = [];
    for (const status of orderedStatuses) {
      const group = byStatus.get(status)!;
      group.sort((a, b) => (b.updated ?? "").localeCompare(a.updated ?? ""));
      out.push(...group);
    }
    return out;
  }

  private selectedTask(tasks = this.orderedFilteredTasks()): TaskView | undefined {
    const task = tasks.find((t) => t.id === this.selectedId) ?? tasks[0];
    this.selectedId = task?.id;
    return task;
  }

  private currentTask(): TaskView | undefined {
    const snap = this.ctx.getSnapshot();
    if (this.detailTaskId) {
      return snap?.tasks.find((t) => t.id === this.detailTaskId);
    }
    return this.selectedTask();
  }

  renderBody(width: number): readonly string[] {
    this.clickRegions = [];
    if (this.detailTaskId) {
      return this.renderDetail(width);
    }
    return this.renderList(width);
  }

  private renderList(width: number): readonly string[] {
    const theme = this.ctx.getTheme();
    const snap = this.ctx.getSnapshot();
    const lines: string[] = [];
    const nextRows: TaskListRow[] = [];

    // 筛选栏（支持点击或按 f 切换）
    let cursor = 1;
    const filterParts: string[] = [];
    for (const f of FILTERS) {
      const active = f.key === this.filter;
      const label = active ? `[${f.label}]` : f.label;
      const styled = active
        ? uiColor.bold(theme, uiColor.fg(theme, "accent", label))
        : uiColor.fg(theme, "dim", label);
      const w = visibleWidth(label);
      this.clickRegions.push({
        row: 0,
        startX: cursor,
        endX: cursor + w - 1,
        action: () => {
          this.filter = f.key;
          this.selectedId = undefined;
          this.ctx.requestRender();
        },
      });
      filterParts.push(styled);
      cursor += w + 1;
    }
    lines.push(fitLine(` ${filterParts.join(" ")}`, width));

    if (!snap) {
      this.listRows = [];
      lines.push(fitLine(uiColor.fg(theme, "dim", " 正在加载任务…"), width));
      return lines;
    }

    const filtered = snap.tasks.filter((t) => matchesFilter(t, this.filter));
    if (filtered.length === 0) {
      this.listRows = [];
      lines.push(fitLine("", width));
      lines.push(fitLine(uiColor.fg(theme, "dim", " 该筛选下暂无任务（按 n 新建）"), width));
      return lines;
    }

    const byStatus = new Map<string, TaskView[]>();
    for (const t of filtered) {
      const key = t.status || "other";
      const list = byStatus.get(key) ?? [];
      list.push(t);
      byStatus.set(key, list);
    }

    const orderedStatuses = [
      ...GROUP_ORDER.filter((s) => byStatus.has(s)),
      ...[...byStatus.keys()].filter((s) => !GROUP_ORDER.includes(s as (typeof GROUP_ORDER)[number])),
    ];

    this.selectedTask(this.orderedFilteredTasks());
    for (const status of orderedStatuses) {
      const group = byStatus.get(status)!;
      group.sort((a, b) => (b.updated ?? "").localeCompare(a.updated ?? ""));
      lines.push(renderSectionHeader(STATUS_LABEL[status] ?? status, String(group.length), width, theme));
      for (const task of group) {
        const row = lines.length;
        nextRows.push({ row, task });
        const selected = task.id === this.selectedId;
        const prefix = selected ? uiColor.fg(theme, "accent", "▸") : " ";
        const glyph = statusGlyph(task.status, theme);
        const prio = task.priority === "high" ? uiColor.fg(theme, "error", "!") : "";
        const shortId = uiColor.fg(theme, "muted", task.id.slice(-7));
        const raw = `${prefix}${glyph}${prio} ${shortId} ${task.title}`;
        const fitted = fitLine(raw, width);
        lines.push(selected ? uiColor.bg(theme, "selectedBg", fitted) : fitted);
      }
    }

    this.listRows = nextRows;
    if (this.listRows.length === 0) this.selectedId = undefined;

    return lines;
  }

  private renderDetail(width: number): readonly string[] {
    const theme = this.ctx.getTheme();
    const lines: string[] = [];
    const taskId = this.detailTaskId!;
    const taskView = this.currentTask();

    const backText = ` ← 返回列表 · ${taskId}`;
    this.clickRegions.push({
      row: 0,
      startX: 0,
      endX: width - 1,
      action: () => this.closeDetail(),
    });
    lines.push(fitLine(uiColor.bold(theme, uiColor.fg(theme, "accent", backText)), width));
    lines.push(fitLine(uiColor.fg(theme, "borderMuted", "─".repeat(width)), width));

    if (this.detailLoading && !this.detail) {
      lines.push(fitLine(uiColor.fg(theme, "dim", " 正在读取任务笔记…"), width));
      return lines;
    }
    if (this.detailError && !this.detail) {
      lines.push(fitLine(uiColor.fg(theme, "error", ` 读取失败：${this.detailError}`), width));
      return lines;
    }

    if (this.detailError) lines.push(fitLine(uiColor.fg(theme, "warning", ` 刷新失败：${this.detailError} · r 重试`), width));
    const meta = this.detail?.meta ?? {};
    const title = String(meta.title ?? taskView?.title ?? taskId);
    const status = String(meta.status ?? taskView?.status ?? "");
    const role = meta.role ? String(meta.role) : taskView?.role;
    const priority = meta.priority ? String(meta.priority) : taskView?.priority;
    const planned = meta.planned ? String(meta.planned) : taskView?.planned;
    const blockedBy = Array.isArray(meta.blocked_by)
      ? meta.blocked_by.filter((x): x is string => typeof x === "string")
      : taskView?.blockedBy ?? [];

    for (const w of wrapTextWithAnsi(uiColor.bold(theme, title), Math.max(10, width - 2))) {
      lines.push(fitLine(` ${w}`, width));
    }
    lines.push(fitLine(` ${formatStatusTag(status, theme)}${priority ? uiColor.fg(theme, "muted", ` · ${priority}`) : ""}${role ? uiColor.fg(theme, "muted", ` · ${role}`) : ""}`, width));
    if (planned) {
      lines.push(fitLine(uiColor.fg(theme, "dim", ` 计划：${planned}`), width));
    }
    if (blockedBy.length > 0) {
      lines.push(fitLine(uiColor.fg(theme, "warning", ` 等待：${blockedBy.join(", ")}`), width));
    }

    const tokens = meta.tokens as { input?: number; output?: number; cost?: number } | undefined;
    if (tokens && (tokens.input || tokens.output || tokens.cost)) {
      const costStr = typeof tokens.cost === "number" ? ` · $${tokens.cost.toFixed(4)}` : "";
      lines.push(fitLine(uiColor.fg(theme, "dim", ` 用量：in ${tokens.input ?? 0} / out ${tokens.output ?? 0}${costStr}`), width));
    }

    if (this.detail?.running) {
      const jumpRow = lines.length;
      this.clickRegions.push({
        row: jumpRow,
        startX: 0,
        endX: width - 1,
        action: () => this.ctx.openWorker(taskId),
      });
      lines.push(fitLine(uiColor.fg(theme, "accent", " ● Worker 运行中（按 w 或点此实时盯盘）"), width));
    }

    // 产物文件列表
    if (this.detail && this.detail.artifacts.length > 0) {
      lines.push(fitLine("", width));
      lines.push(renderSectionHeader("产物 · a 查看全部", String(this.detail.artifacts.length), width, theme));
      for (const file of this.detail.artifacts.slice(0, 12)) {
        this.clickRegions.push({ row: lines.length, action: () => { void this.inspect(taskId, "artifact", file); } });
        lines.push(fitLine(uiColor.fg(theme, "accent", `  · ${plainViewerText(file)}`), width));
      }
      if (this.detail.artifacts.length > 12) {
        lines.push(fitLine(uiColor.fg(theme, "dim", `  … 其余 ${this.detail.artifacts.length - 12} 个文件`), width));
      }
    }

    // 正文摘要
    const body = (this.detail?.body ?? "").trim();
    if (body) {
      lines.push(fitLine("", width));
      this.clickRegions.push({ row: lines.length, action: () => { void this.inspect(taskId, "body"); } });
      lines.push(renderSectionHeader("笔记正文 · v 查看全文", undefined, width, theme));
      const bodyLines = body.split("\n").slice(0, 40);
      for (const raw of bodyLines) {
        const wrapped = wrapTextWithAnsi(raw, Math.max(10, width - 2));
        if (wrapped.length === 0) {
          lines.push(fitLine("", width));
        } else {
          for (const w of wrapped) {
            const styled = raw.startsWith("#") ? uiColor.bold(theme, uiColor.fg(theme, "accent", w)) : uiColor.fg(theme, "text", w);
            lines.push(fitLine(` ${styled}`, width));
          }
        }
      }
    }

    // 最近派工记录
    if (this.detail && this.detail.assignments.length > 0) {
      lines.push(fitLine("", width));
      lines.push(renderSectionHeader("派工记录", String(this.detail.assignments.length), width, theme));
      for (const a of this.detail.assignments.slice(0, 5)) {
        const fail = a.failureReason ? ` (${a.failureReason})` : "";
        const when = (a.startedAt ?? a.createdAt).slice(5, 16);
        lines.push(fitLine(uiColor.fg(theme, "dim", `  ${a.status} · ${a.role} · ${when}${fail}`), width));
      }
    }

    return lines;
  }

  renderFooter(width: number): readonly string[] {
    const theme = this.ctx.getTheme();
    const hint = this.detailTaskId
      ? "s 状态 · d 派工 · x 中止 · w 盯盘 · Esc 返回"
      : "Enter 详情 · f 筛选 · n 新建 · s 状态 · d 派工";
    const inspectHint = this.detailTaskId ? [fitLine(` ${uiColor.fg(theme, "dim", "v 全文 · a 产物 · h 完整执行记录")}`, width)] : [];
    return [...inspectHint, fitLine(` ${uiColor.fg(theme, "dim", hint)}`, width)];
  }

  private closeDetail(): void {
    this.detailGeneration++;
    this.detailRequest = undefined;
    this.detailTaskId = undefined;
    this.detail = undefined;
    this.detailError = undefined;
    this.ctx.requestRender();
  }

  handleInput(data: string): boolean {
    if (this.busyAction || this.viewerAbort) return true;

    if (this.detailTaskId) {
      if (data === "v" || data === "a" || data === "h") {
        void this.inspect(this.detailTaskId, data === "v" ? "body" : data === "a" ? "artifact" : "history");
        return true;
      }
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.backspace)) {
        this.closeDetail();
        return true;
      }
      if (data === "s") {
        void this.promptChangeStatus(this.detailTaskId);
        return true;
      }
      if (data === "d") {
        void this.promptDispatch(this.detailTaskId);
        return true;
      }
      if (data === "x") {
        void this.promptAbort(this.detailTaskId);
        return true;
      }
      if (data === "w") {
        this.ctx.openWorker(this.detailTaskId);
        return true;
      }
      if (data === "r") {
        void this.ctx.refreshSnapshot();
        void this.loadDetail(this.detailTaskId);
        return true;
      }
      return false;
    }

    if (matchesKey(data, Key.up) || data === "k") {
      this.moveSelection(-1);
      return true;
    }
    if (matchesKey(data, Key.down) || data === "j") {
      this.moveSelection(1);
      return true;
    }
    if (matchesKey(data, Key.enter)) {
      const task = this.currentTask();
      if (task) this.openTask(task.id);
      return true;
    }
    if (data === "f") {
      const idx = FILTERS.findIndex((f) => f.key === this.filter);
      this.filter = FILTERS[(idx + 1) % FILTERS.length].key;
      this.selectedId = undefined;
      return true;
    }
    if (data === "n") {
      void this.promptCreateTask();
      return true;
    }
    if (data === "s") {
      const task = this.currentTask();
      if (task) void this.promptChangeStatus(task.id);
      return true;
    }
    if (data === "d") {
      const task = this.currentTask();
      if (task) void this.promptDispatch(task.id);
      return true;
    }
    if (data === "x") {
      const task = this.currentTask();
      if (task) void this.promptAbort(task.id);
      return true;
    }
    if (data === "w") {
      const task = this.currentTask();
      if (task) this.ctx.openWorker(task.id);
      return true;
    }
    if (data === "r") {
      void this.ctx.refreshSnapshot();
      return true;
    }
    return false;
  }

  handleBodyClick(row: number, x: number): boolean {
    if (this.busyAction || this.viewerAbort) return true;
    for (const region of this.clickRegions) {
      if (
        region.row === row &&
        x >= (region.startX ?? 0) &&
        x <= (region.endX ?? Number.MAX_SAFE_INTEGER)
      ) {
        region.action();
        return true;
      }
    }
    if (!this.detailTaskId) {
      const idx = this.listRows.findIndex((r) => r.row === row);
      if (idx >= 0) {
        this.selectedId = this.listRows[idx].task.id;
        this.openTask(this.listRows[idx].task.id);
        return true;
      }
    }
    return false;
  }

  private async inspect(taskId: string, kind: "body" | "artifact" | "history", file?: string): Promise<void> {
    const ui = this.ctx.getUiContext();
    if (!ui?.hasUI || this.viewerAbort || this.suspended) return;
    const controller = new AbortController();
    this.viewerAbort = controller;
    const signal = controller.signal;
    try {
      if (kind === "artifact" && !file) {
        const detail = await this.ctx.client.tasks.get(taskId);
        if (signal.aborted) return;
        if (!detail.artifacts.length) { this.ctx.notify("这个任务暂无产物", "info"); return; }
        // 显示名经过终端清理，但选择结果必须映射回原始路径，不能读另一个文件。
        const labels = detail.artifacts.map((path, i) => `${i + 1}. ${plainViewerText(path).replaceAll("\n", " ")}`);
        const picked = await ui.ui.select(`${taskId} · 选择产物（只读）`, labels);
        if (!picked || signal.aborted) return;
        file = detail.artifacts[labels.indexOf(picked)];
        if (!file) return;
      }
      const path = file;
      await openTextViewer(ui, `${taskId} · ${kind === "body" ? "任务全文" : kind === "history" ? "完整执行记录（当前会话快照）" : path}`, async () => {
        if (kind === "body") return (await this.ctx.client.tasks.get(taskId)).body;
        if (kind === "history") return transcriptText(await this.ctx.client.tasks.transcript(taskId)) || "暂无执行记录";
        const preview = await this.ctx.client.tasks.artifact(taskId, path!);
        return preview.kind === "text" ? preview.text : `${preview.path}\n大小：${preview.size} 字节\n\n${preview.reason}\n\n仅提供安全文本预览，不执行或自动打开文件。`;
      }, signal);
    } catch (error) {
      if (!signal.aborted) this.ctx.notify(`查看失败：${plainViewerText(error instanceof Error ? error.message : String(error))}`, "error");
    } finally {
      if (this.viewerAbort === controller) this.viewerAbort = undefined;
    }
  }

  private moveSelection(delta: number): void {
    const tasks = this.orderedFilteredTasks();
    const current = this.selectedTask(tasks);
    if (!current) return;
    const idx = tasks.findIndex((t) => t.id === current.id);
    this.selectedId = tasks[(idx + delta + tasks.length) % tasks.length]!.id;
  }

  private async runAction(fn: () => Promise<void>): Promise<void> {
    if (this.busyAction) return;
    this.busyAction = true;
    try {
      await fn();
    } catch (error) {
      this.ctx.notify(String((error as Error)?.message ?? error), "error");
    } finally {
      this.busyAction = false;
      this.ctx.requestRender();
    }
  }

  private async promptCreateTask(): Promise<void> {
    const uiCtx = this.ctx.getUiContext();
    if (!uiCtx?.hasUI) return;
    await this.runAction(async () => {
      const title = await uiCtx.ui.input("新建任务标题", "输入任务标题后回车");
      if (!title?.trim()) return;
      const instructions = await uiCtx.ui.input("补充说明 / 派工指令（可选，留空跳过）", "");
      const dispatch = await uiCtx.ui.confirm("立即派工？", `创建「${title.trim()}」后是否立即派给默认 Worker 执行？`);
      const res = await this.ctx.client.tasks.create({
        title: title.trim(),
        ...(instructions?.trim() ? { instructions: instructions.trim() } : {}),
        dispatch,
      });
      this.ctx.notify(`已创建任务 ${res.id}${dispatch ? " 并派工" : ""}`, "info");
      await this.ctx.refreshSnapshot();
      this.openTask(res.id);
    });
  }

  private async promptChangeStatus(taskId: string): Promise<void> {
    const uiCtx = this.ctx.getUiContext();
    if (!uiCtx?.hasUI) return;
    await this.runAction(async () => {
      const options = STATUSES.map((s) => `${s} — ${STATUS_LABEL[s] ?? s}`);
      const picked = await uiCtx.ui.select(`修改 ${taskId} 状态`, options);
      if (!picked) return;
      const nextStatus = picked.split(" — ")[0]?.trim();
      if (!nextStatus) return;
      await this.ctx.client.tasks.setStatus(taskId, nextStatus);
      this.ctx.notify(`${taskId} 已更新为 ${STATUS_LABEL[nextStatus] ?? nextStatus}`, "info");
      await this.ctx.refreshSnapshot();
      if (this.detailTaskId === taskId) await this.loadDetail(taskId, true);
    });
  }

  private async promptDispatch(taskId: string): Promise<void> {
    const uiCtx = this.ctx.getUiContext();
    if (!uiCtx?.hasUI) return;
    await this.runAction(async () => {
      const roles = this.ctx.getSnapshot()?.system.roles ?? [];
      let role: string | undefined;
      if (roles.length > 0) {
        const items = [
          "默认角色（由任务/系统决定）",
          ...roles.map((r) => (r.description ? `${r.name} — ${r.description}` : r.name)),
        ];
        const picked = await uiCtx.ui.select(`为 ${taskId} 选择执行角色`, items);
        if (!picked) return;
        if (!picked.startsWith("默认角色")) {
          role = picked.split(" — ")[0]?.trim();
        }
      }
      const instructions = await uiCtx.ui.input(
        `派工指令（${taskId}，留空按笔记执行）`,
        "请先读任务笔记，继续完成它。",
      );
      if (instructions === undefined) return;
      await this.ctx.client.tasks.dispatch(taskId, {
        ...(role ? { role } : {}),
        ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
      });
      this.ctx.notify(`已派工 ${taskId}`, "info");
      await this.ctx.refreshSnapshot();
      if (this.detailTaskId === taskId) await this.loadDetail(taskId, true);
    });
  }

  private async promptAbort(taskId: string): Promise<void> {
    const uiCtx = this.ctx.getUiContext();
    if (!uiCtx?.hasUI) return;
    await this.runAction(async () => {
      const ok = await uiCtx.ui.confirm(`中止 ${taskId}？`, "确定要中止当前正在运行的 Worker 吗？");
      if (!ok) return;
      await this.ctx.client.tasks.abort(taskId);
      this.ctx.notify(`已中止 ${taskId}`, "info");
      await this.ctx.refreshSnapshot();
      if (this.detailTaskId === taskId) await this.loadDetail(taskId, true);
    });
  }
}
