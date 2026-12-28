// 页面 2：轻量任务台账（Tasks），基于 UIArc Pro SegmentedControl / SearchField / Drawer / Dialog / ConfirmPopover / Button / Badge
// v3.3 收敛（遵循 docs_keep_board_toggle）：
// - 默认极简列表 + 活跃项聚焦，顶栏保留 [极简列表 | 4 列板] 切换
// - 5 槽位单行信息密度，仅 in_review 行尾直露「确认 Done」
// - 抽屉保留完整原闭环，新增「用户原话溯源」折叠块（originIntentRef 含 human/external 信任标签）与「外部事件订阅」脱敏卡片（支持二次确认退订）
import type { AgentRole, Project, Task, TaskDetail, TaskStatus } from "@pipa/protocol";
import {
  Ban,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Clock,
  Cpu,
  FileText,
  History,
  MessageSquareQuote,
  Paperclip,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Unlink,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert } from "../components/arc/alert/alert.tsx";
import { Badge } from "../components/arc/badge/badge.tsx";
import { Button } from "../components/arc/button/button.tsx";
import { Checkbox } from "../components/arc/checkbox/checkbox.tsx";
import { ConfirmPopover } from "../components/arc/confirm-popover/confirm-popover.tsx";
import { Dialog, DialogContent } from "../components/arc/dialog/dialog.tsx";
import { Drawer, DrawerContent } from "../components/arc/drawer/drawer.tsx";
import { EmptyState } from "../components/arc/empty-state/empty-state.tsx";
import { SearchField } from "../components/arc/search-field/search-field.tsx";
import SegmentedControl from "../components/arc/segmented-control/segmented-control.tsx";
import {
  formatCountdown,
  formatDateTime,
  formatDuration,
  formatIntervalSec,
  formatRelativeTime,
  formatShortDate,
  getTaskStatusMeta,
  ORIGIN_CHANNEL_LABEL,
  RUN_STATUS_META,
  WATCH_STATUS_META,
} from "../lib/format.ts";
import { rpcCall } from "../lib/rpc.ts";

interface TasksPageProps {
  projects: Project[];
  roles: AgentRole[];
  selectedTaskId: string | null;
  initialProjectFilter?: string;
  refreshKey: number;
  onSelectTask: (id: string | null) => void;
  onOpenDoc: (uri: string) => void;
  onDataChanged: () => void;
}

type ViewMode = "list" | "board";
type ListScope = "active" | "done" | "all";

const VIEW_STORAGE_KEY = "pipa_v33_tasks_view";
const ACTIVE_STATUSES = new Set<TaskStatus>(["todo", "doing", "waiting", "in_review"]);

const BOARD_COLUMNS: Array<{
  key: string;
  title: string;
  statuses: TaskStatus[];
}> = [
  { key: "todo", title: "待办", statuses: ["todo"] },
  { key: "active", title: "执行中 / 等待", statuses: ["doing", "waiting"] },
  { key: "in_review", title: "待审", statuses: ["in_review"] },
  { key: "done", title: "已完成", statuses: ["done"] },
];

function getTaskRowSubtitle(t: Task): { text: string; danger?: boolean; mono?: boolean } | null {
  if (t.status === "waiting" && t.waitReason === "failed" && t.lastFailureSummary) {
    return { text: `受阻：${t.lastFailureSummary}`, danger: true };
  }
  if (t.status === "waiting" && (t.waitReason === "watch_url" || (t.activeWatchCount ?? 0) > 0)) {
    const count = t.activeWatchCount ?? 1;
    const nextHint = t.nextWatchAt ? ` · 下次检查 ${formatCountdown(t.nextWatchAt)}` : "";
    const extra = t.waitSummary ? ` · ${t.waitSummary}` : "";
    return { text: `监听 ${count} 项外部事件${nextHint}${extra}`, mono: true };
  }
  if (t.waitSummary) {
    return { text: t.waitSummary };
  }
  if (t.note) {
    return { text: `备注：${t.note}` };
  }
  return null;
}

export function TasksPage({
  projects,
  roles,
  selectedTaskId,
  initialProjectFilter = "",
  refreshKey,
  onSelectTask,
  onOpenDoc,
  onDataChanged,
}: TasksPageProps) {
  // 默认极简列表态（支持保留 4 列板按需切换）
  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    try {
      const saved = localStorage.getItem(VIEW_STORAGE_KEY);
      if (saved === "board" || saved === "list") return saved;
    } catch {
      // 忽略存储限制
    }
    return "list";
  });
  const [listScope, setListScope] = useState<ListScope>("active");
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<{ tone: "info" | "success" | "danger"; text: string } | null>(
    null,
  );

  // 筛选器
  const [projectFilter, setProjectFilter] = useState(initialProjectFilter);
  const [roleFilter, setRoleFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState<"" | TaskStatus>("");
  const [showCancelled, setShowCancelled] = useState(false);
  const [keyword, setKeyword] = useState("");

  // 新建任务弹层
  const [showCreate, setShowCreate] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newProjectId, setNewProjectId] = useState("personal-ops");
  const [newRoleId, setNewRoleId] = useState("");
  const [newRequestText, setNewRequestText] = useState("");
  const [newNote, setNewNote] = useState("");
  const [creating, setCreating] = useState(false);

  // 轻量详情抽屉
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [originExpanded, setOriginExpanded] = useState(false);
  const [drawerFeedback, setDrawerFeedback] = useState<{
    tone: "success" | "danger" | "info";
    text: string;
  } | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [rerunRoleId, setRerunRoleId] = useState("");
  const [rerunInstruction, setRerunInstruction] = useState("");
  const [drawerBusy, setDrawerBusy] = useState<"note" | "rerun" | "done" | string | null>(null);

  useEffect(() => {
    setProjectFilter(initialProjectFilter);
  }, [initialProjectFilter]);

  const handleViewModeChange = (next: ViewMode) => {
    setViewMode(next);
    try {
      localStorage.setItem(VIEW_STORAGE_KEY, next);
    } catch {
      // 忽略存储限制
    }
  };

  const workerRoles = useMemo(
    () => roles.filter((r) => r.kind === "worker" && r.enabled),
    [roles],
  );
  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const roleMap = useMemo(
    () => new Map(roles.flatMap((r) => [[r.id, r], [r.slug, r]])),
    [roles],
  );

  const loadTasks = useCallback(async () => {
    setLoading(true);
    try {
      const params: Record<string, unknown> = { limit: 200 };
      if (projectFilter) params.projectId = projectFilter;
      if (roleFilter) params.roleId = roleFilter;
      if (viewMode === "list" && statusFilter) params.status = statusFilter;
      const list = await rpcCall<Task[]>("tasks.list", params);
      setTasks(list);
    } catch (err) {
      setNotice({
        tone: "danger",
        text: `加载任务失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setLoading(false);
    }
  }, [projectFilter, roleFilter, statusFilter, viewMode]);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks, refreshKey]);

  const loadTaskDetail = useCallback(
    async (taskId: string) => {
      setLoadingDetail(true);
      setDrawerFeedback(null);
      try {
        const res = await rpcCall<TaskDetail | null>("tasks.get", { id: taskId });
        setDetail(res);
        if (res) {
          setNoteDraft(res.task.note || "");
          const preferredRole =
            (res.task.roleId &&
              workerRoles.find((w) => w.id === res.task.roleId || w.slug === res.task.roleId)?.id) ||
            workerRoles[0]?.id ||
            "";
          setRerunRoleId(preferredRole);
        }
      } catch (err) {
        setDrawerFeedback({
          tone: "danger",
          text: `加载详情失败：${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        setLoadingDetail(false);
      }
    },
    [workerRoles],
  );

  useEffect(() => {
    setOriginExpanded(false);
    if (selectedTaskId) {
      void loadTaskDetail(selectedTaskId);
    } else {
      setDetail(null);
    }
  }, [selectedTaskId, loadTaskDetail]);

  const filteredTasks = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return tasks.filter((t) => {
      if (viewMode === "list" && !statusFilter) {
        if (listScope === "active" && !ACTIVE_STATUSES.has(t.status)) return false;
        if (listScope === "done" && t.status !== "done") return false;
        if (listScope === "all" && !showCancelled && t.status === "cancelled") return false;
      } else if (!showCancelled && statusFilter !== "cancelled" && t.status === "cancelled") {
        return false;
      }
      if (!q) return true;
      return (
        t.title.toLowerCase().includes(q) ||
        t.note.toLowerCase().includes(q) ||
        t.requestText.toLowerCase().includes(q) ||
        (t.waitSummary ?? "").toLowerCase().includes(q) ||
        (t.lastFailureSummary ?? "").toLowerCase().includes(q) ||
        t.id.toLowerCase().includes(q)
      );
    });
  }, [tasks, keyword, showCancelled, statusFilter, viewMode, listScope]);

  const handleCreateTask = async () => {
    if (!newTitle.trim()) return;
    setCreating(true);
    try {
      const created = await rpcCall<Task>(
        "tasks.create",
        {
          projectId: newProjectId || "personal-ops",
          title: newTitle.trim(),
          status: "todo",
          roleId: newRoleId || null,
          requestText: newRequestText.trim() || newTitle.trim(),
          note: newNote.trim() || undefined,
        },
        { mutate: true },
      );
      setShowCreate(false);
      setNewTitle("");
      setNewRequestText("");
      setNewNote("");
      setNotice({ tone: "success", text: `已创建任务：${created.title}` });
      await loadTasks();
      onDataChanged();
      onSelectTask(created.id);
    } catch (err) {
      setNotice({
        tone: "danger",
        text: `创建任务失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setCreating(false);
    }
  };

  const handleSaveNote = async () => {
    if (!detail) return;
    setDrawerBusy("note");
    setDrawerFeedback(null);
    try {
      await rpcCall("tasks.update", { id: detail.task.id, note: noteDraft }, { mutate: true });
      setDrawerFeedback({ tone: "success", text: "已保存人工备注" });
      await Promise.all([loadTaskDetail(detail.task.id), loadTasks()]);
      onDataChanged();
    } catch (err) {
      setDrawerFeedback({
        tone: "danger",
        text: `保存备注失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setDrawerBusy(null);
    }
  };

  const handleRerun = async () => {
    if (!detail) return;
    setDrawerBusy("rerun");
    setDrawerFeedback(null);
    try {
      const updated = await rpcCall<TaskDetail>(
        "tasks.rerun",
        {
          id: detail.task.id,
          roleId: rerunRoleId || undefined,
          note: noteDraft,
          instruction: rerunInstruction.trim() || undefined,
        },
        { mutate: true },
      );
      setDetail(updated);
      setRerunInstruction("");
      setDrawerFeedback({ tone: "success", text: "已完成换角 / 退回重跑，已追加不可变 TaskRun 留档" });
      await loadTasks();
      onDataChanged();
    } catch (err) {
      setDrawerFeedback({
        tone: "danger",
        text: `重跑失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setDrawerBusy(null);
    }
  };

  const handleComplete = async (taskId: string, note?: string) => {
    setDrawerBusy("done");
    setDrawerFeedback(null);
    try {
      await rpcCall(
        "tasks.complete",
        { id: taskId, note: note !== undefined ? note : undefined },
        { mutate: true },
      );
      setNotice({ tone: "success", text: "已人工确认 Done，完工归期日已锁定并关闭关联日程与外部订阅" });
      setDrawerFeedback({ tone: "success", text: "已人工确认完成（Done）" });
      await loadTasks();
      if (selectedTaskId === taskId) {
        await loadTaskDetail(taskId);
      }
      onDataChanged();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setDrawerFeedback({ tone: "danger", text: `确认完成失败：${msg}` });
      setNotice({ tone: "danger", text: `确认完成失败：${msg}` });
    } finally {
      setDrawerBusy(null);
    }
  };

  const handleCancelConfirmed = async () => {
    if (!detail) return;
    await rpcCall(
      "tasks.update",
      { id: detail.task.id, status: "cancelled", note: noteDraft },
      { mutate: true },
    );
    setDrawerFeedback({ tone: "info", text: "任务已取消，关联外部订阅已退订，历史执行记录永久保留" });
    await Promise.all([loadTaskDetail(detail.task.id), loadTasks()]);
    onDataChanged();
  };

  const handleCancelWatch = async (watchId: string) => {
    if (!detail) return;
    setDrawerBusy(`watch:${watchId}`);
    setDrawerFeedback(null);
    try {
      await rpcCall("watches.cancel", { id: watchId }, { mutate: true });
      setDrawerFeedback({ tone: "info", text: "已退订外部事件监听" });
      await Promise.all([loadTaskDetail(detail.task.id), loadTasks()]);
      onDataChanged();
    } catch (err) {
      setDrawerFeedback({
        tone: "danger",
        text: `退订失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setDrawerBusy(null);
    }
  };

  const isTerminal = detail?.task.status === "done" || detail?.task.status === "cancelled";

  return (
    <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6">
      {/* 顶栏标题 + [极简列表 | 4 列板] 切换 + 新建任务 */}
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[20px] font-medium text-[var(--foreground)]">任务台账</h1>
          <p className="mt-1 text-[13px] text-[var(--text-secondary)]">
            默认极简列表自动流转，仅在需你决策或成果验收时浮出 Now；重跑不覆盖留档，汇报按 task_id 去重计 1 次成果。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            label="任务视图切换"
            value={viewMode}
            onValueChange={(v) => handleViewModeChange(v as ViewMode)}
            options={[
              { value: "list", label: "极简列表" },
              { value: "board", label: "4 列板" },
            ]}
          />
          <Button
            variant="secondary"
            size="sm"
            loading={loading}
            aria-label="刷新任务列表"
            onClick={() => void loadTasks()}
          >
            <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              setNewProjectId(projectFilter || projects[0]?.id || "personal-ops");
              setNewRoleId(workerRoles[0]?.id || "");
              setShowCreate(true);
            }}
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            新建任务
          </Button>
        </div>
      </div>

      {/* 筛选栏 */}
      <div className="pipa-surface mb-5 flex flex-wrap items-center gap-2.5 p-3">
        {viewMode === "list" && !statusFilter && (
          <SegmentedControl
            label="任务范围筛选"
            value={listScope}
            onValueChange={(v) => setListScope(v as ListScope)}
            options={[
              { value: "active", label: "活跃" },
              { value: "done", label: "已完成" },
              { value: "all", label: "全部" },
            ]}
          />
        )}

        <div className="min-w-[200px] flex-1">
          <SearchField
            label="搜索任务"
            value={keyword}
            onValueChange={setKeyword}
            placeholder="搜索标题、需求、阻塞原因或备注..."
          />
        </div>

        <select
          aria-label="按项目筛选"
          value={projectFilter}
          onChange={(e) => setProjectFilter(e.target.value)}
          className="pipa-field text-[13px]"
        >
          <option value="">全部项目</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.title}
            </option>
          ))}
        </select>

        <select
          aria-label="按角色筛选"
          value={roleFilter}
          onChange={(e) => setRoleFilter(e.target.value)}
          className="pipa-field text-[13px]"
        >
          <option value="">全部角色</option>
          {roles.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name} ({r.slug})
            </option>
          ))}
        </select>

        {viewMode === "list" && (
          <select
            aria-label="按精确状态筛选"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as "" | TaskStatus)}
            className="pipa-field text-[13px]"
          >
            <option value="">按范围筛选</option>
            <option value="todo">待办</option>
            <option value="doing">执行中</option>
            <option value="waiting">等待中</option>
            <option value="in_review">待审</option>
            <option value="done">已完成</option>
            <option value="cancelled">已取消</option>
          </select>
        )}

        {(viewMode === "board" || listScope === "all") && (
          <div className="ml-auto flex items-center pl-1">
            <Checkbox
              label="显示已取消"
              checked={showCancelled}
              onCheckedChange={(v) => setShowCancelled(Boolean(v))}
            />
          </div>
        )}
      </div>

      {notice && (
        <div className="mb-4">
          <Alert tone={notice.tone} title={notice.text} onDismiss={() => setNotice(null)} />
        </div>
      )}

      {/* 视图 1（默认）：极简列表（5 槽位单行信息密度，仅 in_review 行尾直露「确认 Done」） */}
      {viewMode === "list" && (
        <div className="pipa-surface overflow-hidden">
          {filteredTasks.length === 0 ? (
            <div className="p-8">
              <EmptyState
                icon={<ClipboardList className="h-5 w-5" strokeWidth={1.75} aria-hidden="true" />}
                title={listScope === "active" && !statusFilter ? "当前没有活跃任务" : "暂无符合条件的任务"}
                description={
                  listScope === "active" && !statusFilter
                    ? "可切换到「已完成」回看历史成果，或通过总管家随口交代新事项。"
                    : "可放宽上方项目、角色或状态筛选条件，或直接新建一条轻量任务。"
                }
              />
            </div>
          ) : (
            <div className="divide-y divide-[var(--border-subtle)]">
              {filteredTasks.map((t) => {
                const stMeta = getTaskStatusMeta(t);
                const proj = projectMap.get(t.projectId);
                const role = t.roleId ? roleMap.get(t.roleId) : undefined;
                const subtitle = getTaskRowSubtitle(t);
                return (
                  <div
                    key={t.id}
                    className={`flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-[13px] transition-colors hover:bg-[var(--surface-muted)]/60 ${
                      selectedTaskId === t.id ? "bg-[var(--accent-subtle)]" : ""
                    }`}
                  >
                    {/* 槽位 1（状态）+ 槽位 2（标题与单行副文） */}
                    <button
                      type="button"
                      onClick={() => onSelectTask(t.id)}
                      className="flex min-w-0 flex-1 items-center gap-3 text-left"
                    >
                      <Badge size="sm" tone={stMeta.tone} dot className="shrink-0">
                        {stMeta.label}
                      </Badge>
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium text-[var(--foreground)]">
                          {t.title}
                        </div>
                        {subtitle && (
                          <div
                            className={`mt-0.5 truncate text-[12px] ${
                              subtitle.danger
                                ? "text-[var(--danger)]"
                                : subtitle.mono
                                  ? "pipa-mono text-[11px] text-[var(--text-muted)]"
                                  : "text-[var(--text-secondary)]"
                            }`}
                          >
                            {subtitle.text}
                          </div>
                        )}
                      </div>
                    </button>

                    {/* 槽位 3（项目+角色）+ 槽位 4（相对时间）+ 槽位 5（克制行尾操作） */}
                    <div className="flex flex-wrap items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                      <Badge size="sm" tone="neutral">
                        {proj?.title ?? t.projectId}
                      </Badge>
                      <Badge size="sm" tone="neutral" outline>
                        <Bot className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                        {role?.name ?? "未指定"}
                      </Badge>
                      <span
                        className="pipa-num hidden text-[var(--text-muted)] sm:inline"
                        title={formatDateTime(t.updatedAt)}
                      >
                        {formatRelativeTime(t.updatedAt)}
                      </span>
                      {t.docUri && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => onOpenDoc(t.docUri)}
                        >
                          打开文档
                        </Button>
                      )}
                      {t.status === "in_review" && (
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={() => void handleComplete(t.id)}
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                          确认 Done
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 视图 2（按需切换）：极简 4 列看板 */}
      {viewMode === "board" && (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          {BOARD_COLUMNS.map((col) => {
            const colTasks = filteredTasks.filter((t) => col.statuses.includes(t.status));
            return (
              <div
                key={col.key}
                className="pipa-surface-muted flex min-h-[380px] flex-col p-3"
              >
                <div className="mb-3 flex items-center justify-between px-1">
                  <span className="text-[13px] font-medium text-[var(--foreground)]">
                    {col.title}
                  </span>
                  <Badge size="sm" tone="neutral">
                    <span className="pipa-num">{colTasks.length}</span>
                  </Badge>
                </div>

                <div className="flex-1 space-y-2.5">
                  {colTasks.length === 0 ? (
                    <div className="rounded-[var(--radius-control)] border border-dashed border-[var(--border)] bg-[var(--surface)]/50 py-8 text-center text-[12px] text-[var(--text-muted)]">
                      暂无任务
                    </div>
                  ) : (
                    colTasks.map((t) => {
                      const proj = projectMap.get(t.projectId);
                      const role = t.roleId ? roleMap.get(t.roleId) : undefined;
                      const stMeta = getTaskStatusMeta(t);
                      const subtitle = getTaskRowSubtitle(t);
                      const active = selectedTaskId === t.id;
                      return (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() => onSelectTask(t.id)}
                          className={`w-full rounded-[var(--radius-control)] border bg-[var(--surface)] p-3.5 text-left transition-colors ${
                            active
                              ? "border-[var(--accent)]"
                              : "border-[var(--border)] hover:border-[var(--border-strong)]"
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <span className="line-clamp-2 text-[13px] font-medium text-[var(--foreground)]">
                              {t.title}
                            </span>
                            {t.status === "waiting" && (
                              <Badge size="sm" tone={stMeta.tone} className="shrink-0">
                                {stMeta.label}
                              </Badge>
                            )}
                          </div>

                          {subtitle && (
                            <p
                              className={`mt-2 line-clamp-2 rounded-[8px] bg-[var(--surface-muted)] px-2 py-1 text-[12px] ${
                                subtitle.danger
                                  ? "text-[var(--danger)]"
                                  : "text-[var(--text-secondary)]"
                              }`}
                            >
                              {subtitle.text}
                            </p>
                          )}

                          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-1.5 text-[11px] text-[var(--text-secondary)]">
                            <span className="truncate rounded-[6px] bg-[var(--surface-muted)] px-1.5 py-0.5">
                              {proj?.title ?? t.projectId}
                            </span>
                            {role && (
                              <span className="inline-flex items-center gap-1">
                                <Bot className="h-3 w-3 text-[var(--accent)]" strokeWidth={1.75} aria-hidden="true" />
                                {role.name}
                              </span>
                            )}
                          </div>

                          <div className="mt-2 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                            <span className="pipa-mono">{t.id.slice(0, 10)}</span>
                            <span className="pipa-num" title={formatDateTime(t.updatedAt)}>
                              {formatRelativeTime(t.updatedAt)}
                            </span>
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* 4 列板模式下展示已取消任务 */}
      {viewMode === "board" && showCancelled && (
        <div className="pipa-surface mt-4 p-4">
          <div className="mb-2 text-[12px] font-medium text-[var(--text-secondary)]">
            已取消任务（
            <span className="pipa-num">
              {filteredTasks.filter((t) => t.status === "cancelled").length}
            </span>
            ）
          </div>
          <div className="flex flex-wrap gap-2">
            {filteredTasks
              .filter((t) => t.status === "cancelled")
              .map((t) => (
                <Button
                  key={t.id}
                  variant="secondary"
                  size="sm"
                  onClick={() => onSelectTask(t.id)}
                >
                  {t.title}
                </Button>
              ))}
          </div>
        </div>
      )}

      {/* 轻量任务抽屉（UIArc Pro Drawer） */}
      <Drawer open={Boolean(selectedTaskId)} onOpenChange={(next) => !next && onSelectTask(null)}>
        <DrawerContent
          side="right"
          title={detail?.task.title ?? "任务详情"}
          description={
            detail
              ? `${projectMap.get(detail.task.projectId)?.title ?? detail.task.projectId} · 角色：${(detail.task.roleId && roleMap.get(detail.task.roleId)?.name) ?? "未指派"} · ${detail.task.id}`
              : "读取任务与不可变 TaskRuns 留档..."
          }
          className="!w-full !max-w-[560px]"
        >
          <div className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto pr-1 text-[13px]">
            {drawerFeedback && (
              <Alert
                tone={drawerFeedback.tone}
                title={drawerFeedback.text}
                onDismiss={() => setDrawerFeedback(null)}
              />
            )}

            {loadingDetail && !detail ? (
              <div className="py-12 text-center text-[var(--text-muted)]">正在读取任务详情...</div>
            ) : detail ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge size="md" tone={getTaskStatusMeta(detail.task).tone} dot>
                      {getTaskStatusMeta(detail.task).label}
                    </Badge>
                    {detail.task.outcomeAt && (
                      <Badge size="sm" tone="success" outline>
                        归期 {formatShortDate(detail.task.outcomeAt)}
                      </Badge>
                    )}
                  </div>
                  {detail.task.docUri && (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        onOpenDoc(detail.task.docUri);
                        onSelectTask(null);
                      }}
                    >
                      <FileText className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                      打开交付文档
                    </Button>
                  )}
                </div>

                {/* 等待/受阻摘要提示 */}
                {(detail.task.lastFailureSummary || detail.task.waitSummary) && (
                  <Alert
                    tone={detail.task.waitReason === "failed" ? "danger" : "info"}
                    title={
                      detail.task.waitReason === "failed"
                        ? "最近受阻原因"
                        : "当前等待状态说明"
                    }
                  >
                    {detail.task.lastFailureSummary || detail.task.waitSummary}
                  </Alert>
                )}

                {/* 原始需求 + 用户原话溯源（originIntentRef 折叠块） */}
                <section className="pipa-surface-muted space-y-2.5 p-3.5">
                  <div className="text-[12px] font-medium text-[var(--text-secondary)]">
                    任务需求摘要
                  </div>
                  <p className="whitespace-pre-wrap leading-relaxed text-[var(--foreground)]">
                    {detail.task.requestText || "无详细需求说明"}
                  </p>
                  {detail.task.docUri && (
                    <div className="pipa-mono truncate text-[11px] text-[var(--text-muted)]">
                      {detail.task.docUri}
                    </div>
                  )}

                  {detail.originIntentRef && (
                    <div className="border-t border-[var(--border-subtle)] pt-2.5">
                      <button
                        type="button"
                        aria-expanded={originExpanded}
                        onClick={() => setOriginExpanded((v) => !v)}
                        className="flex w-full flex-wrap items-center justify-between gap-2 text-left text-[12px]"
                      >
                        <span className="inline-flex items-center gap-1.5 font-medium text-[var(--foreground)]">
                          {originExpanded ? (
                            <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" aria-hidden="true" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" aria-hidden="true" />
                          )}
                          <MessageSquareQuote className="h-3.5 w-3.5 text-[var(--accent)]" aria-hidden="true" />
                          用户原话溯源
                        </span>
                        <span className="flex flex-wrap items-center gap-1.5">
                          <Badge size="sm" tone="neutral">
                            {ORIGIN_CHANNEL_LABEL[detail.originIntentRef.channel]}
                          </Badge>
                          {detail.originIntentRef.actorKind === "human" ? (
                            <Badge size="sm" tone="success" outline>
                              <ShieldCheck className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                              人类原话 (human)
                            </Badge>
                          ) : (
                            <Badge size="sm" tone="warning" outline>
                              <ShieldAlert className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                              外部输入 (external · 非权威指令)
                            </Badge>
                          )}
                        </span>
                      </button>

                      {originExpanded && (
                        <div className="mt-2.5 space-y-2 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-3 text-[12px]">
                          <p className="whitespace-pre-wrap leading-relaxed text-[var(--foreground)]">
                            {detail.originIntentRef.excerpt}
                            {detail.originIntentRef.truncated && (
                              <span className="ml-1 text-[var(--text-muted)]">（已截断）</span>
                            )}
                          </p>

                          {detail.originIntentRef.attachmentRefs &&
                            detail.originIntentRef.attachmentRefs.length > 0 && (
                              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                                <Paperclip className="h-3 w-3 text-[var(--text-muted)]" aria-hidden="true" />
                                {detail.originIntentRef.attachmentRefs.map((att, idx) =>
                                  att.kind === "bb" ? (
                                    <Button
                                      key={`${att.ref}-${idx}`}
                                      variant="secondary"
                                      size="sm"
                                      onClick={() => {
                                        onOpenDoc(att.ref);
                                        onSelectTask(null);
                                      }}
                                    >
                                      <FileText className="h-3 w-3" aria-hidden="true" />
                                      <span className="pipa-mono text-[11px]">
                                        {att.name || att.ref}
                                      </span>
                                    </Button>
                                  ) : (
                                    <Badge key={`${att.ref}-${idx}`} size="sm" tone="neutral" outline>
                                      <span className="pipa-mono">
                                        {att.name || att.ref}
                                        {att.mime ? ` (${att.mime})` : ""}
                                      </span>
                                    </Badge>
                                  ),
                                )}
                              </div>
                            )}

                          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-1.5 text-[11px] text-[var(--text-muted)]">
                            <span className="pipa-mono">msg={detail.originIntentRef.messageId}</span>
                            <span className="pipa-num">
                              {formatDateTime(detail.originIntentRef.createdAt)}
                            </span>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </section>

                {/* 外部事件订阅卡片（watch_url 脱敏展示 + 二次确认退订） */}
                {detail.activeWatches && detail.activeWatches.length > 0 && (
                  <section className="pipa-surface space-y-2.5 p-4">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-[var(--foreground)]">
                        <Radio className="h-3.5 w-3.5 text-[var(--info)]" strokeWidth={1.75} aria-hidden="true" />
                        外部事件订阅（0-Token 自动轮询）
                      </span>
                      <Badge size="sm" tone="info">
                        <span className="pipa-num">
                          {detail.activeWatches.filter((w) => w.status === "active").length} 活跃
                        </span>
                      </Badge>
                    </div>

                    <div className="space-y-2">
                      {detail.activeWatches.map((w) => {
                        const wMeta = WATCH_STATUS_META[w.status];
                        const watchBusy = drawerBusy === `watch:${w.id}`;
                        return (
                          <div
                            key={w.id}
                            className="pipa-surface-muted space-y-1.5 p-3 text-[12px]"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                <Badge size="sm" tone={wMeta.tone} dot>
                                  {wMeta.label}
                                </Badge>
                                <span
                                  className="pipa-mono truncate font-medium text-[var(--foreground)]"
                                  title={w.displayTarget}
                                >
                                  {w.displayTarget}
                                </span>
                              </div>
                              {w.status === "active" && (
                                <ConfirmPopover
                                  tone="danger"
                                  title="确认退订此外部事件监听？"
                                  description="退订后将停止 0-Token 自动轮询，该任务不再因此 URL 变化自动唤醒。"
                                  confirmLabel="确认退订"
                                  cancelLabel="保留监听"
                                  onConfirm={() => handleCancelWatch(w.id)}
                                >
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    loading={watchBusy}
                                    disabled={drawerBusy !== null && !watchBusy}
                                  >
                                    <Unlink className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                                    退订
                                  </Button>
                                </ConfirmPopover>
                              )}
                            </div>

                            <div className="text-[var(--text-secondary)]">
                              条件：<span className="pipa-mono text-[11px]">{w.conditionSummary}</span>
                            </div>

                            <div className="pipa-num flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--text-muted)]">
                              <span>{formatIntervalSec(w.intervalSec)}</span>
                              {w.status === "active" && w.nextCheckAt && (
                                <span>下次检查：{formatCountdown(w.nextCheckAt)}</span>
                              )}
                              {w.lastCheckedAt && (
                                <span>
                                  上次检查：{formatRelativeTime(w.lastCheckedAt)}
                                  {w.lastCheckOutcome ? ` (${w.lastCheckOutcome})` : ""}
                                </span>
                              )}
                              <span>到期：{formatDateTime(w.expiresAt)}</span>
                              {(w.consecutiveFailures ?? 0) > 0 && (
                                <span className="text-[var(--danger)]">
                                  连续失败 {w.consecutiveFailures} 次
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                )}

                {/* 人工备注 + 换角色重跑 + 一键 Done */}
                <section className="pipa-surface space-y-3 p-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-medium text-[var(--foreground)]">
                      人工备注 / 退回意见
                    </span>
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={drawerBusy === "note"}
                      disabled={drawerBusy !== null && drawerBusy !== "note"}
                      onClick={() => void handleSaveNote()}
                    >
                      <Save className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                      保存备注
                    </Button>
                  </div>

                  <textarea
                    rows={3}
                    value={noteDraft}
                    onChange={(e) => setNoteDraft(e.target.value)}
                    placeholder="填写验收意见或交接备注（退回重跑时自动带入新角色上下文）..."
                    className="pipa-field w-full"
                  />

                  {!isTerminal && (
                    <div className="pipa-surface-muted space-y-2.5 p-3">
                      <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--foreground)]">
                        <RotateCcw className="h-3.5 w-3.5 text-[var(--accent)]" strokeWidth={1.75} aria-hidden="true" />
                        退回补充 / 换角色重跑（保留原 taskId 与全部留档）
                      </div>
                      <div className="grid gap-2.5 sm:grid-cols-2">
                        <label className="space-y-1 text-[12px] text-[var(--text-secondary)]">
                          <span>目标 Worker 角色</span>
                          <select
                            value={rerunRoleId}
                            onChange={(e) => setRerunRoleId(e.target.value)}
                            className="pipa-field w-full"
                          >
                            {workerRoles.map((r) => (
                              <option key={r.id} value={r.id}>
                                {r.name} ({r.slug})
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="space-y-1 text-[12px] text-[var(--text-secondary)]">
                          <span>本轮补充指令（可选）</span>
                          <input
                            type="text"
                            value={rerunInstruction}
                            onChange={(e) => setRerunInstruction(e.target.value)}
                            placeholder="例如：补充竞品价格对比表"
                            className="pipa-field w-full"
                          />
                        </label>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        <span className="text-[11px] text-[var(--text-muted)]">
                          重跑需 daemon 开启 PIPA_MASTER_SECRET 鉴权
                        </span>
                        <Button
                          variant="secondary"
                          size="sm"
                          loading={drawerBusy === "rerun"}
                          disabled={(drawerBusy !== null && drawerBusy !== "rerun") || !rerunRoleId}
                          onClick={() => void handleRerun()}
                        >
                          <Sparkles className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                          留备注并重跑
                        </Button>
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-3">
                    {!isTerminal ? (
                      <>
                        <ConfirmPopover
                          tone="danger"
                          title="确认取消此任务？"
                          description="取消后将自动退订关联外部监听，但不会删除任何已产生的文档与 TaskRuns 执行留档。"
                          confirmLabel="确认取消"
                          cancelLabel="返回"
                          onConfirm={() => handleCancelConfirmed()}
                        >
                          <Button variant="ghost" size="sm">
                            <Ban className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                            取消任务
                          </Button>
                        </ConfirmPopover>

                        <Button
                          variant="primary"
                          size="sm"
                          loading={drawerBusy === "done"}
                          disabled={drawerBusy !== null && drawerBusy !== "done"}
                          onClick={() => void handleComplete(detail.task.id, noteDraft)}
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                          人工一键确认 Done
                        </Button>
                      </>
                    ) : (
                      <span className="text-[12px] text-[var(--text-muted)]">
                        {detail.task.status === "done"
                          ? "该任务已由人工确认完成，已纳入对应周期汇报台账。"
                          : "该任务已取消，历史执行记录永久保留。"}
                      </span>
                    )}
                  </div>
                </section>

                {/* L1 不可变 TaskRuns 时间线 */}
                <section className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-[var(--foreground)]">
                      <History className="h-3.5 w-3.5 text-[var(--text-muted)]" strokeWidth={1.75} aria-hidden="true" />
                      不可变执行留档（TaskRuns · <span className="pipa-num">{detail.runs.length}</span>）
                    </span>
                    <span className="text-[11px] text-[var(--text-muted)]">追加落盘，永不覆盖</span>
                  </div>

                  {detail.runs.length === 0 ? (
                    <div className="pipa-surface-muted p-6 text-center text-[12px] text-[var(--text-muted)]">
                      暂无执行记录，可在上方发起换角重跑或通过总管家派工。
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {[...detail.runs].reverse().map((run, idx) => {
                        const rMeta = RUN_STATUS_META[run.status];
                        const runRole = run.roleId ? roleMap.get(run.roleId) : undefined;
                        const runNum = detail.runs.length - idx;
                        return (
                          <div key={run.id} className="pipa-surface p-3.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="pipa-mono text-[12px] font-medium text-[var(--foreground)]">
                                  #{runNum}
                                </span>
                                <Badge size="sm" tone={rMeta.tone}>
                                  {rMeta.label}
                                </Badge>
                                <Badge size="sm" tone="neutral">
                                  <Bot className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                                  {runRole?.name ?? run.roleId ?? "默认"}
                                </Badge>
                                <Badge size="sm" tone="neutral" outline>
                                  <Cpu className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                                  <span className="pipa-mono">
                                    {run.runtimeId}@{run.nodeId}
                                  </span>
                                </Badge>
                              </div>
                              <span className="pipa-num inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
                                <Clock className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                                {formatDuration(run.startedAt, run.endedAt)}
                              </span>
                            </div>

                            <p className="mt-2 whitespace-pre-wrap leading-relaxed text-[var(--foreground)]">
                              {run.summary || run.requestText}
                            </p>

                            {(run.artifactUris.length > 0 || run.evidenceRefs.length > 0) && (
                              <div className="mt-2.5 flex flex-wrap gap-1.5">
                                {run.artifactUris.map((uri) => (
                                  <Button
                                    key={uri}
                                    variant="secondary"
                                    size="sm"
                                    onClick={() => {
                                      onOpenDoc(uri);
                                      onSelectTask(null);
                                    }}
                                  >
                                    <FileText className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                                    <span className="pipa-mono text-[11px]">{uri}</span>
                                  </Button>
                                ))}
                                {run.evidenceRefs.map((ref) => (
                                  <Button
                                    key={`${ref.uri}@${ref.rev}`}
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => {
                                      onOpenDoc(ref.uri);
                                      onSelectTask(null);
                                    }}
                                  >
                                    <span className="pipa-mono text-[11px]">
                                      {ref.uri} v{ref.rev}
                                    </span>
                                  </Button>
                                ))}
                              </div>
                            )}

                            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2 text-[11px] text-[var(--text-muted)]">
                              <span className="pipa-num">
                                {formatDateTime(run.startedAt)} · 归期 {formatShortDate(run.outcomeAt)}
                              </span>
                              {(run.usage.inputTokens || run.usage.outputTokens || run.usage.costUsd) && (
                                <span className="pipa-mono">
                                  in {run.usage.inputTokens ?? 0} / out {run.usage.outputTokens ?? 0}
                                  {run.usage.costUsd ? ` · $${run.usage.costUsd.toFixed(4)}` : ""}
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              </>
            ) : (
              <div className="py-10 text-center text-[var(--text-muted)]">未找到该任务</div>
            )}
          </div>
        </DrawerContent>
      </Drawer>

      {/* 新建任务弹窗（UIArc Pro Dialog） */}
      <Dialog open={showCreate} onOpenChange={setShowCreate}>
        <DialogContent
          title="新建轻量任务"
          description="创建后可由总管家派工，或在任务抽屉中指定 Worker 执行。"
        >
          <div className="space-y-3 text-[13px]">
            <label className="block space-y-1">
              <span className="text-[12px] text-[var(--text-secondary)]">任务标题</span>
              <input
                type="text"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="例如：调研 Q2 竞品定价变化"
                className="pipa-field w-full"
              />
            </label>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block space-y-1">
                <span className="text-[12px] text-[var(--text-secondary)]">归属项目</span>
                <select
                  value={newProjectId}
                  onChange={(e) => setNewProjectId(e.target.value)}
                  className="pipa-field w-full"
                >
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block space-y-1">
                <span className="text-[12px] text-[var(--text-secondary)]">指派角色（可选）</span>
                <select
                  value={newRoleId}
                  onChange={(e) => setNewRoleId(e.target.value)}
                  className="pipa-field w-full"
                >
                  <option value="">暂不指定</option>
                  {workerRoles.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label className="block space-y-1">
              <span className="text-[12px] text-[var(--text-secondary)]">任务说明</span>
              <textarea
                rows={3}
                value={newRequestText}
                onChange={(e) => setNewRequestText(e.target.value)}
                placeholder="描述目标与期望交付物..."
                className="pipa-field w-full"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-[12px] text-[var(--text-secondary)]">人工备注（可选）</span>
              <input
                type="text"
                value={newNote}
                onChange={(e) => setNewNote(e.target.value)}
                placeholder="补充背景或验收口径"
                className="pipa-field w-full"
              />
            </label>

            <div className="flex justify-end gap-2 pt-2">
              <Button variant="secondary" size="sm" onClick={() => setShowCreate(false)}>
                取消
              </Button>
              <Button
                variant="primary"
                size="sm"
                loading={creating}
                disabled={!newTitle.trim()}
                onClick={() => void handleCreateTask()}
              >
                创建任务
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
