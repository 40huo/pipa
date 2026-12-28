// 页面 4：配置工作台（Studio），基于 UIArc Pro Tabs / Button / Badge / Alert / ConfirmPopover / EmptyState
// 四个轻量页签：角色与能力 / 项目与日程（含 roleId）/ 级联汇报周期 / 模型 · IM 通道 · 数据导出
import type {
  AgentRole,
  ImChannelKind,
  ImChannelProfile,
  LlmApiProtocol,
  LlmConfigSnapshot,
  LlmProbeResult,
  Project,
  ReportCadence,
  ScheduleKind,
  ScheduleRecord,
} from "@pipa/protocol";
import {
  Bell,
  Bot,
  CalendarClock,
  Cpu,
  Download,
  FileText,
  FolderKanban,
  FolderPlus,
  Layers,
  ListTodo,
  Play,
  Plus,
  Settings2,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert } from "../components/arc/alert/alert.tsx";
import { Badge } from "../components/arc/badge/badge.tsx";
import { Button } from "../components/arc/button/button.tsx";
import { ConfirmPopover } from "../components/arc/confirm-popover/confirm-popover.tsx";
import { EmptyState } from "../components/arc/empty-state/empty-state.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/arc/tabs/tabs.tsx";
import { AgentsStudioPanel } from "../components/studio/AgentsStudioPanel.tsx";
import { buildExportUrl, rpcCall } from "../lib/rpc.ts";

interface StudioPageProps {
  roles: AgentRole[];
  onRolesChanged: () => Promise<void>;
  onOpenDoc: (uri: string) => void;
  onOpenProjectTasks: (projectId: string) => void;
  onAskConcierge: (opts?: { projectId?: string; draft?: string }) => void;
  onDataChanged: () => void;
}

type StudioTab = "agents" | "projects" | "cadences" | "system";

export function StudioPage({
  roles,
  onRolesChanged,
  onOpenDoc,
  onOpenProjectTasks,
  onAskConcierge,
  onDataChanged,
}: StudioPageProps) {
  const [tab, setTab] = useState<StudioTab>("agents");
  const [projects, setProjects] = useState<Project[]>([]);
  const [cadences, setCadences] = useState<ReportCadence[]>([]);
  const [schedules, setSchedules] = useState<ScheduleRecord[]>([]);
  const [imChannels, setImChannels] = useState<ImChannelProfile[]>([]);
  const [llmSnap, setLlmSnap] = useState<LlmConfigSnapshot | null>(null);
  const [notice, setNotice] = useState<{ tone: "success" | "info" | "danger"; text: string } | null>(
    null,
  );

  // 新建项目
  const [newProjTitle, setNewProjTitle] = useState("");
  const [newProjSlug, setNewProjSlug] = useState("");

  // 新建定时日程（支持 roleId 绑定 Worker 或唤醒全局总管家）
  const [schedProjectId, setSchedProjectId] = useState("personal-ops");
  const [schedRoleId, setSchedRoleId] = useState("");
  const [schedTitle, setSchedTitle] = useState("");
  const [schedKind, setSchedKind] = useState<ScheduleKind>("cron");
  const [schedExpr, setSchedExpr] = useState("0 9 * * *");
  const [schedPrompt, setSchedPrompt] = useState("");

  // 新建汇报周期表单
  const [cadName, setCadName] = useState("");
  const [cadSlug, setCadSlug] = useState("");
  const [cadScheduleKind, setCadScheduleKind] = useState<"interval_days" | "calendar" | "cron">(
    "interval_days",
  );
  const [cadIntervalDays, setCadIntervalDays] = useState(14);
  const [cadAnchorDate, setCadAnchorDate] = useState("2026-01-01");
  const [cadCalendarUnit, setCadCalendarUnit] = useState<"month" | "quarter" | "half_year" | "year">(
    "month",
  );
  const [cadCronExpr, setCadCronExpr] = useState("0 18 * * 5");
  const [cadSourceKind, setCadSourceKind] = useState<"raw_tasks" | "upstream_cadence">("raw_tasks");
  const [cadUpstreamId, setCadUpstreamId] = useState("");

  // IM 通道表单
  const [imName, setImName] = useState("");
  const [imKind, setImKind] = useState<ImChannelKind>("feishu");
  const [imUrl, setImUrl] = useState("");
  const [imSecret, setImSecret] = useState("");
  const [imChatId, setImChatId] = useState("");

  // LLM 供应商表单
  const [llmName, setLlmName] = useState("");
  const [llmProtocol, setLlmProtocol] = useState<LlmApiProtocol>("openai-completions");
  const [llmBaseUrl, setLlmBaseUrl] = useState("https://api.openai.com/v1");
  const [llmApiKey, setLlmApiKey] = useState("");
  const [llmModel, setLlmModel] = useState("gpt-4.1-mini");

  const pushNotice = useCallback((tone: "success" | "info" | "danger", text: string) => {
    setNotice({ tone, text });
  }, []);

  const workerRoles = useMemo(
    () => roles.filter((r) => r.kind === "worker" && r.enabled),
    [roles],
  );
  const roleMap = useMemo(
    () => new Map(roles.flatMap((r) => [[r.id, r], [r.slug, r]])),
    [roles],
  );

  const loadAll = useCallback(async () => {
    const [p, c, s, im, llm] = await Promise.all([
      rpcCall<Project[]>("projects.list"),
      rpcCall<ReportCadence[]>("cadences.list"),
      rpcCall<ScheduleRecord[]>("schedules.list"),
      rpcCall<ImChannelProfile[]>("im.list"),
      rpcCall<LlmConfigSnapshot>("llm.list"),
    ]);
    setProjects(p);
    setCadences(c);
    setSchedules(s);
    setImChannels(im);
    setLlmSnap(llm);
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleCreateProject = async () => {
    if (!newProjTitle.trim()) return;
    try {
      await rpcCall(
        "projects.create",
        { title: newProjTitle.trim(), slug: newProjSlug.trim() || undefined },
        { mutate: true },
      );
      setNewProjTitle("");
      setNewProjSlug("");
      pushNotice("success", "项目已创建并初始化活简报");
      await loadAll();
      onDataChanged();
    } catch (err) {
      pushNotice("danger", `创建项目失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleCreateSchedule = async () => {
    if (!schedTitle.trim() || !schedExpr.trim() || !schedPrompt.trim()) return;
    try {
      await rpcCall(
        "schedules.create",
        {
          projectId: schedProjectId,
          spec: {
            title: schedTitle.trim(),
            kind: schedKind,
            expr: schedExpr.trim(),
            timezone: "Asia/Shanghai",
            roleId: schedRoleId || null,
            wakePrompt: schedPrompt.trim(),
          },
        },
        { mutate: true },
      );
      setSchedTitle("");
      setSchedPrompt("");
      pushNotice(
        "success",
        schedRoleId
          ? "已创建定时日程（到点直派指定 Worker 角色）"
          : "已创建定时日程（到点唤醒全局总管家）",
      );
      await loadAll();
      onDataChanged();
    } catch (err) {
      pushNotice("danger", `创建定时日程失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleCreateCadence = async () => {
    if (!cadName.trim() || !cadSlug.trim()) return;
    const schedule =
      cadScheduleKind === "interval_days"
        ? {
            kind: "interval_days" as const,
            intervalDays: Number(cadIntervalDays) || 14,
            anchorDate: cadAnchorDate,
            timezone: "Asia/Shanghai",
          }
        : cadScheduleKind === "calendar"
          ? {
              kind: "calendar" as const,
              unit: cadCalendarUnit,
              fiscalStartMonth: 1,
              timezone: "Asia/Shanghai",
            }
          : {
              kind: "cron" as const,
              expr: cadCronExpr.trim() || "0 18 * * 5",
              timezone: "Asia/Shanghai",
            };
    const sourcePolicy =
      cadSourceKind === "upstream_cadence" && cadUpstreamId
        ? { kind: "upstream_cadence" as const, upstreamCadenceId: cadUpstreamId }
        : { kind: "raw_tasks" as const };

    try {
      await rpcCall(
        "cadences.upsert",
        {
          name: cadName.trim(),
          slug: cadSlug.trim(),
          enabled: true,
          schedule,
          projectScope: { mode: "all" },
          sourcePolicy,
        },
        { mutate: true },
      );
      setCadName("");
      setCadSlug("");
      pushNotice("success", "已保存级联汇报周期配置");
      await loadAll();
      onDataChanged();
    } catch (err) {
      pushNotice("danger", `保存周期失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleGenerateReportNow = async (cadenceId: string) => {
    try {
      const res = await rpcCall<{ report: { docUri: string; periodKey: string } }>(
        "reports.generate",
        { cadenceId, submitForReview: true },
        { mutate: true },
      );
      pushNotice("success", `已生成 ${res.report.periodKey}，正在打开文档审阅`);
      onDataChanged();
      onOpenDoc(res.report.docUri);
    } catch (err) {
      pushNotice("danger", `生成失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleDeleteCadence = async (c: ReportCadence) => {
    await rpcCall("cadences.delete", { id: c.id }, { mutate: true });
    pushNotice("info", `已删除汇报周期：${c.name}`);
    await loadAll();
    onDataChanged();
  };

  const handleSaveIm = async () => {
    if (!imName.trim() || !imUrl.trim()) return;
    try {
      await rpcCall(
        "im.upsert",
        {
          name: imName.trim(),
          kind: imKind,
          endpointUrl: imUrl.trim(),
          secret: imSecret.trim() || undefined,
          chatId: imChatId.trim() || undefined,
          enabled: true,
        },
        { mutate: true },
      );
      setImName("");
      setImUrl("");
      setImSecret("");
      setImChatId("");
      pushNotice("success", "已保存 IM 推送通道");
      await loadAll();
    } catch (err) {
      pushNotice("danger", `保存 IM 通道失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleSaveLlm = async () => {
    if (!llmName.trim() || !llmBaseUrl.trim() || !llmModel.trim()) return;
    try {
      await rpcCall(
        "llm.upsert",
        {
          name: llmName.trim(),
          protocol: llmProtocol,
          baseUrl: llmBaseUrl.trim(),
          apiKey: llmApiKey.trim() || undefined,
          models: [llmModel.trim()],
          defaultModel: llmModel.trim(),
          setAsDefault: true,
        },
        { mutate: true },
      );
      setLlmName("");
      setLlmApiKey("");
      pushNotice("success", "已保存 LLM 供应商并热重载");
      await loadAll();
    } catch (err) {
      pushNotice("danger", `保存 LLM 配置失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <div className="mx-auto max-w-6xl px-4 py-6 sm:px-6">
      <div className="mb-5">
        <h1 className="text-[20px] font-medium text-[var(--foreground)]">配置工作台（Studio）</h1>
        <p className="mt-1 text-[13px] text-[var(--text-secondary)]">
          管理个人幕僚团（角色 / Skills / MCP）、项目与角色化日程、级联汇报周期及模型与数据导出。
        </p>
      </div>

      {notice && (
        <div className="mb-4">
          <Alert tone={notice.tone} title={notice.text} onDismiss={() => setNotice(null)} />
        </div>
      )}

      <Tabs value={tab} onValueChange={(v) => setTab(v as StudioTab)}>
        <TabsList className="mb-5">
          <TabsTrigger value="agents">
            <Bot className="mr-1.5 inline h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            角色与能力
          </TabsTrigger>
          <TabsTrigger value="projects">
            <FolderKanban className="mr-1.5 inline h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            项目与日程
          </TabsTrigger>
          <TabsTrigger value="cadences">
            <CalendarClock className="mr-1.5 inline h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            汇报周期
          </TabsTrigger>
          <TabsTrigger value="system">
            <Settings2 className="mr-1.5 inline h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            模型 / IM / 导出
          </TabsTrigger>
        </TabsList>

        {/* Tab 1: 角色与能力 */}
        <TabsContent value="agents">
          <AgentsStudioPanel
            roles={roles}
            onRolesChanged={onRolesChanged}
            onNotice={pushNotice}
          />
        </TabsContent>

        {/* Tab 2: 项目与定时日程（含 roleId） */}
        <TabsContent value="projects" className="space-y-6">
          <section className="space-y-4">
            <div className="pipa-surface p-4">
              <div className="flex flex-wrap items-end gap-3 text-[13px]">
                <label className="min-w-[200px] flex-1 space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">新建项目容器</span>
                  <input
                    type="text"
                    value={newProjTitle}
                    onChange={(e) => setNewProjTitle(e.target.value)}
                    placeholder="例如：2026 核心增长专项"
                    className="pipa-field w-full"
                  />
                </label>
                <label className="w-44 space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">Slug（可选）</span>
                  <input
                    type="text"
                    value={newProjSlug}
                    onChange={(e) => setNewProjSlug(e.target.value)}
                    placeholder="growth-2026"
                    className="pipa-field pipa-mono w-full"
                  />
                </label>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!newProjTitle.trim()}
                  onClick={() => void handleCreateProject()}
                >
                  <FolderPlus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                  创建项目
                </Button>
              </div>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              {projects.map((p) => (
                <div key={p.id} className="pipa-surface flex flex-col justify-between p-4">
                  <div>
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-2">
                          <h3 className="text-[14px] font-medium text-[var(--foreground)]">
                            {p.title}
                          </h3>
                          <Badge size="sm" tone={p.status === "active" ? "success" : "neutral"}>
                            {p.status}
                          </Badge>
                        </div>
                        <div className="pipa-mono mt-0.5 text-[11px] text-[var(--text-muted)]">
                          {p.slug} · goal v{p.goalRevision}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => onOpenDoc(p.charterUri)}
                        >
                          <FileText className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                          活简报
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => onOpenProjectTasks(p.id)}
                        >
                          <ListTodo className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                          任务
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => onAskConcierge({ projectId: p.id })}
                        >
                          <Sparkles className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                          问总管家
                        </Button>
                      </div>
                    </div>
                    {p.pulseText && (
                      <p className="mt-3 rounded-[var(--radius-control)] bg-[var(--surface-muted)] px-3 py-2 text-[12px] text-[var(--text-secondary)]">
                        {p.pulseText}
                      </p>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* 定时日程（含 roleId） */}
          <section className="space-y-4 border-t border-[var(--border)] pt-6">
            <div className="flex items-center gap-2 text-[14px] font-medium text-[var(--foreground)]">
              <Bell className="h-4 w-4 text-[var(--accent)]" strokeWidth={1.75} aria-hidden="true" />
              <span>定时日程（支持绑定角色直派或唤醒全局总管家）</span>
            </div>

            <div className="pipa-surface p-5">
              <div className="grid gap-3 text-[13px] sm:grid-cols-2 lg:grid-cols-3">
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">归属项目</span>
                  <select
                    value={schedProjectId}
                    onChange={(e) => setSchedProjectId(e.target.value)}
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
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    执行角色（roleId）
                  </span>
                  <select
                    value={schedRoleId}
                    onChange={(e) => setSchedRoleId(e.target.value)}
                    className="pipa-field w-full"
                  >
                    <option value="">默认：唤醒全局总管家（concierge）</option>
                    {workerRoles.map((r) => (
                      <option key={r.id} value={r.id}>
                        直派 Worker：{r.name} ({r.slug})
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">日程标题</span>
                  <input
                    type="text"
                    value={schedTitle}
                    onChange={(e) => setSchedTitle(e.target.value)}
                    placeholder="如：每日早 9 点巡检"
                    className="pipa-field w-full"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">触发类型</span>
                  <select
                    value={schedKind}
                    onChange={(e) => setSchedKind(e.target.value as ScheduleKind)}
                    className="pipa-field w-full"
                  >
                    <option value="cron">Cron 五段表达式</option>
                    <option value="every">固定间隔（如 1h / 30m）</option>
                    <option value="at">一次性（ISO 时刻）</option>
                    <option value="idle">闲时触发（如 30m）</option>
                  </select>
                </label>

                <label className="block space-y-1 sm:col-span-2">
                  <span className="text-[12px] text-[var(--text-secondary)]">调度表达式</span>
                  <input
                    type="text"
                    value={schedExpr}
                    onChange={(e) => setSchedExpr(e.target.value)}
                    placeholder="0 9 * * * 或 1h"
                    className="pipa-field pipa-mono w-full"
                  />
                </label>

                <label className="block space-y-1 sm:col-span-2 lg:col-span-3">
                  <span className="text-[12px] text-[var(--text-secondary)]">唤醒 / 执行指令</span>
                  <textarea
                    rows={2}
                    value={schedPrompt}
                    onChange={(e) => setSchedPrompt(e.target.value)}
                    placeholder="到点后发给总管家或指定 Worker 角色的指令..."
                    className="pipa-field w-full"
                  />
                </label>
              </div>
              <div className="mt-3">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!schedTitle.trim() || !schedExpr.trim() || !schedPrompt.trim()}
                  onClick={() => void handleCreateSchedule()}
                >
                  <Plus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                  创建定时日程
                </Button>
              </div>
            </div>

            {schedules.length === 0 ? (
              <div className="pipa-surface p-8">
                <EmptyState
                  icon={<Bell className="h-5 w-5" strokeWidth={1.75} aria-hidden="true" />}
                  title="暂无活跃定时日程"
                  description="可配置 Cron、固定间隔或闲时触发日程，并选择唤醒总管家或直派 Worker。"
                />
              </div>
            ) : (
              <div className="space-y-2.5">
                {schedules.map((s) => {
                  const boundRole = s.roleId ? roleMap.get(s.roleId) : undefined;
                  const projId = s.target.replace(/^project:/, "");
                  return (
                    <div
                      key={s.id}
                      className="pipa-surface flex flex-wrap items-center justify-between gap-3 p-4 text-[13px]"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-[var(--foreground)]">{s.title}</span>
                          <Badge
                            size="sm"
                            tone={boundRole && boundRole.kind === "worker" ? "info" : "warning"}
                          >
                            <Bot className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                            {boundRole
                              ? `${boundRole.name} (${boundRole.slug})`
                              : s.roleId
                                ? s.roleId
                                : "全局总管家"}
                          </Badge>
                        </div>
                        <div className="mt-1 text-[12px] text-[var(--text-secondary)]">
                          {s.target} · {s.kind}{" "}
                          <code className="pipa-mono rounded bg-[var(--surface-muted)] px-1.5 py-0.5 text-[11px]">
                            {s.expr}
                          </code>{" "}
                          · 已运行 <span className="pipa-num">{s.runsCount}</span> 次 · 下次触发：
                          <span className="pipa-num">
                            {s.nextFireAt ? new Date(s.nextFireAt).toLocaleString("zh-CN") : "-"}
                          </span>
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() =>
                            void rpcCall<{ fired: number }>("schedules.runNow", {
                              projectId: projId,
                            }).then((res) => {
                              pushNotice("info", `已触发到点检查（本次执行 ${res.fired} 项）`);
                              return loadAll();
                            })
                          }
                        >
                          <Play className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                          触发检查
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() =>
                            void rpcCall(
                              "schedules.toggle",
                              {
                                projectId: projId,
                                id: s.id,
                                status: s.status === "active" ? "paused" : "active",
                              },
                              { mutate: true },
                            ).then(() => {
                              pushNotice(
                                "info",
                                s.status === "active"
                                  ? `已暂停日程：${s.title}`
                                  : `已恢复日程：${s.title}`,
                              );
                              return loadAll();
                            })
                          }
                        >
                          {s.status === "active" ? "暂停" : "恢复"}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </TabsContent>

        {/* Tab 3: 级联汇报周期 */}
        <TabsContent value="cadences" className="space-y-6">
          <div className="pipa-surface p-5">
            <div className="flex items-center gap-2 text-[14px] font-medium text-[var(--foreground)]">
              <Layers className="h-4 w-4 text-[var(--accent)]" strokeWidth={1.75} aria-hidden="true" />
              当前级联汇报周期（默认 双周包 → 季报 → 年报）
            </div>
            <div className="mt-4 grid gap-4 md:grid-cols-3">
              {cadences.map((c) => {
                const sp = c.sourcePolicy;
                const upstream =
                  sp.kind === "upstream_cadence"
                    ? cadences.find((x) => x.id === sp.upstreamCadenceId)
                    : null;
                return (
                  <div
                    key={c.id}
                    className="pipa-surface-muted flex flex-col justify-between p-4 text-[13px]"
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-[var(--foreground)]">{c.name}</span>
                        <div className="flex items-center gap-1">
                          <span className="pipa-mono text-[11px] text-[var(--text-muted)]">
                            {c.slug}
                          </span>
                          <ConfirmPopover
                            tone="danger"
                            title={`删除周期「${c.name}」？`}
                            description="已生成的历史汇报文档不受影响。"
                            confirmLabel="删除"
                            cancelLabel="取消"
                            onConfirm={() => handleDeleteCadence(c)}
                          >
                            <Button variant="ghost" size="sm" aria-label={`删除周期 ${c.name}`}>
                              <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                            </Button>
                          </ConfirmPopover>
                        </div>
                      </div>
                      <div className="mt-2 space-y-1 text-[12px] text-[var(--text-secondary)]">
                        <div>
                          节奏：
                          {c.schedule.kind === "interval_days"
                            ? `每 ${c.schedule.intervalDays} 天（锚点 ${c.schedule.anchorDate}）`
                            : c.schedule.kind === "calendar"
                              ? `自然周期：${c.schedule.unit}`
                              : `Cron: ${c.schedule.expr}`}
                        </div>
                        <div>
                          数据源：
                          {upstream
                            ? `仅消费「${upstream.name}」已锁版定稿`
                            : "raw_tasks（0-Token 漏档核对）"}
                        </div>
                      </div>
                    </div>
                    <div className="mt-4">
                      <Button
                        variant="primary"
                        size="sm"
                        className="w-full"
                        onClick={() => void handleGenerateReportNow(c.id)}
                      >
                        <Play className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                        立即生成本期汇报
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="pipa-surface p-5">
            <h3 className="text-[14px] font-medium text-[var(--foreground)]">新增 / 更新汇报周期</h3>
            <div className="mt-3 grid gap-3 text-[13px] sm:grid-cols-3">
              <input
                type="text"
                value={cadName}
                onChange={(e) => setCadName(e.target.value)}
                placeholder="周期名称（如：月度复盘）"
                className="pipa-field"
              />
              <input
                type="text"
                value={cadSlug}
                onChange={(e) => setCadSlug(e.target.value)}
                placeholder="标识 slug（如：monthly）"
                className="pipa-field pipa-mono"
              />
              <select
                value={cadScheduleKind}
                onChange={(e) =>
                  setCadScheduleKind(e.target.value as "interval_days" | "calendar" | "cron")
                }
                className="pipa-field"
              >
                <option value="interval_days">按天间隔 + 锚点日</option>
                <option value="calendar">自然月 / 季 / 半年 / 年</option>
                <option value="cron">Cron 表达式</option>
              </select>

              {cadScheduleKind === "interval_days" ? (
                <>
                  <input
                    type="number"
                    min={1}
                    value={cadIntervalDays}
                    onChange={(e) => setCadIntervalDays(Number(e.target.value))}
                    placeholder="间隔天数"
                    className="pipa-field pipa-num"
                  />
                  <input
                    type="date"
                    value={cadAnchorDate}
                    onChange={(e) => setCadAnchorDate(e.target.value)}
                    className="pipa-field"
                  />
                </>
              ) : cadScheduleKind === "calendar" ? (
                <select
                  value={cadCalendarUnit}
                  onChange={(e) =>
                    setCadCalendarUnit(
                      e.target.value as "month" | "quarter" | "half_year" | "year",
                    )
                  }
                  className="pipa-field"
                >
                  <option value="month">自然月</option>
                  <option value="quarter">自然季</option>
                  <option value="half_year">半年</option>
                  <option value="year">自然年</option>
                </select>
              ) : (
                <input
                  type="text"
                  value={cadCronExpr}
                  onChange={(e) => setCadCronExpr(e.target.value)}
                  placeholder="0 18 * * 5"
                  className="pipa-field pipa-mono"
                />
              )}

              <select
                value={cadSourceKind}
                onChange={(e) =>
                  setCadSourceKind(e.target.value as "raw_tasks" | "upstream_cadence")
                }
                className="pipa-field"
              >
                <option value="raw_tasks">数据源：原始 TaskRuns</option>
                <option value="upstream_cadence">数据源：级联上级（仅已锁版）</option>
              </select>

              {cadSourceKind === "upstream_cadence" && (
                <select
                  value={cadUpstreamId}
                  onChange={(e) => setCadUpstreamId(e.target.value)}
                  className="pipa-field"
                >
                  <option value="">选择上游周期...</option>
                  {cadences.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.slug})
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div className="mt-4">
              <Button
                variant="primary"
                size="sm"
                disabled={!cadName.trim() || !cadSlug.trim()}
                onClick={() => void handleCreateCadence()}
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                保存汇报周期
              </Button>
            </div>
          </div>
        </TabsContent>

        {/* Tab 4: 模型 / IM 双向通道 / 一键数据主权导出 */}
        <TabsContent value="system" className="space-y-6">
          <div className="pipa-surface p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-[14px] font-medium text-[var(--foreground)]">
                  完全数据主权 · 一键导出 Markdown + JSON 档案包
                </h3>
                <p className="mt-1 text-[12px] text-[var(--text-secondary)]">
                  导出纯 Markdown 文档树、不可变版本历史、划词评论、任务与 TaskRun 账本、汇报周期、口径库及脱敏角色/技能定义（零密钥泄露）。
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <a
                  href={buildExportUrl("tar.gz")}
                  download
                  className="inline-flex h-8 items-center gap-1.5 rounded-[var(--radius-control)] bg-[var(--accent)] px-3.5 text-[13px] font-medium text-[var(--accent-foreground)] transition-opacity hover:opacity-90"
                >
                  <Download className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                  下载 .tar.gz 归档包
                </a>
                <a
                  href={buildExportUrl("json")}
                  download
                  className="inline-flex h-8 items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 text-[13px] font-medium text-[var(--foreground)] hover:bg-[var(--surface-muted)]"
                >
                  下载 JSON
                </a>
              </div>
            </div>
          </div>

          <div className="grid gap-6 lg:grid-cols-2">
            {/* IM 双向通道 */}
            <div className="pipa-surface p-5">
              <div className="mb-1 flex items-center gap-2 text-[14px] font-medium text-[var(--foreground)]">
                <Bell className="h-4 w-4 text-[var(--accent)]" strokeWidth={1.75} aria-hidden="true" />
                IM 双向通道（飞书 / 钉钉 / Telegram / Webhook）
              </div>
              <p className="mb-3 text-[12px] text-[var(--text-muted)]">
                入站回调：<code className="pipa-mono">/hooks/feishu</code> ·{" "}
                <code className="pipa-mono">/hooks/dingtalk</code> ·{" "}
                <code className="pipa-mono">/hooks/telegram</code>（统一路由至全局总管家）
              </p>

              <div className="space-y-2.5 text-[13px]">
                <input
                  type="text"
                  value={imName}
                  onChange={(e) => setImName(e.target.value)}
                  placeholder="通道名称（如：个人飞书机器人）"
                  className="pipa-field w-full"
                />
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={imKind}
                    onChange={(e) => setImKind(e.target.value as ImChannelKind)}
                    className="pipa-field"
                  >
                    <option value="feishu">飞书 Feishu</option>
                    <option value="dingtalk">钉钉 DingTalk</option>
                    <option value="telegram">Telegram Bot</option>
                    <option value="webhook">通用 Signed Webhook</option>
                  </select>
                  <input
                    type="password"
                    value={imSecret}
                    onChange={(e) => setImSecret(e.target.value)}
                    placeholder="可选签名密钥 Secret"
                    className="pipa-field"
                  />
                </div>
                <input
                  type="url"
                  value={imUrl}
                  onChange={(e) => setImUrl(e.target.value)}
                  placeholder="Webhook URL"
                  className="pipa-field pipa-mono w-full"
                />
                {imKind === "telegram" && (
                  <input
                    type="text"
                    value={imChatId}
                    onChange={(e) => setImChatId(e.target.value)}
                    placeholder="Telegram Chat ID"
                    className="pipa-field pipa-mono w-full"
                  />
                )}
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!imName.trim() || !imUrl.trim()}
                  onClick={() => void handleSaveIm()}
                >
                  添加推送通道
                </Button>
              </div>

              {imChannels.length > 0 && (
                <div className="mt-4 space-y-2 border-t border-[var(--border-subtle)] pt-3 text-[12px]">
                  {imChannels.map((ch) => (
                    <div
                      key={ch.id}
                      className="pipa-surface-muted flex items-center justify-between gap-2 px-3 py-2"
                    >
                      <div className="min-w-0">
                        <div className="font-medium text-[var(--foreground)]">
                          {ch.name} ({ch.kind})
                        </div>
                        <div className="pipa-mono truncate text-[11px] text-[var(--text-muted)]">
                          {ch.endpointUrl}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() =>
                            void rpcCall<{ ok: boolean; error?: string }>("im.test", {
                              id: ch.id,
                            }).then((r) =>
                              pushNotice(
                                r.ok ? "success" : "danger",
                                r.ok ? "测试推送成功" : `测试推送失败：${r.error}`,
                              ),
                            )
                          }
                        >
                          测试
                        </Button>
                        <ConfirmPopover
                          tone="danger"
                          title={`删除通道「${ch.name}」？`}
                          confirmLabel="删除"
                          cancelLabel="取消"
                          onConfirm={async () => {
                            await rpcCall("im.delete", { id: ch.id }, { mutate: true });
                            pushNotice("info", `已删除通道：${ch.name}`);
                            await loadAll();
                          }}
                        >
                          <Button variant="ghost" size="sm" aria-label={`删除通道 ${ch.name}`}>
                            <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                          </Button>
                        </ConfirmPopover>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* LLM 模型供应商配置 */}
            <div className="pipa-surface p-5">
              <div className="mb-3 flex items-center gap-2 text-[14px] font-medium text-[var(--foreground)]">
                <Cpu className="h-4 w-4 text-[var(--accent)]" strokeWidth={1.75} aria-hidden="true" />
                LLM 模型配置（当前：{llmSnap?.activeModel ?? "未配置"}）
              </div>
              <div className="space-y-2.5 text-[13px]">
                <input
                  type="text"
                  value={llmName}
                  onChange={(e) => setLlmName(e.target.value)}
                  placeholder="供应商名称（如：DeepSeek / Claude 中转）"
                  className="pipa-field w-full"
                />
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={llmProtocol}
                    onChange={(e) => setLlmProtocol(e.target.value as LlmApiProtocol)}
                    className="pipa-field"
                  >
                    <option value="openai-completions">OpenAI Completions</option>
                    <option value="anthropic-messages">Anthropic Messages</option>
                    <option value="google-generative-ai">Google Gemini</option>
                    <option value="openai-responses">OpenAI Responses</option>
                  </select>
                  <input
                    type="text"
                    value={llmModel}
                    onChange={(e) => setLlmModel(e.target.value)}
                    placeholder="默认模型名"
                    className="pipa-field pipa-mono"
                  />
                </div>
                <input
                  type="url"
                  value={llmBaseUrl}
                  onChange={(e) => setLlmBaseUrl(e.target.value)}
                  placeholder="API Base URL"
                  className="pipa-field pipa-mono w-full"
                />
                <input
                  type="password"
                  value={llmApiKey}
                  onChange={(e) => setLlmApiKey(e.target.value)}
                  placeholder="API Key（加密存储，永不回传明文）"
                  className="pipa-field w-full"
                />
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!llmName.trim() || !llmBaseUrl.trim() || !llmModel.trim()}
                  onClick={() => void handleSaveLlm()}
                >
                  保存并设为默认
                </Button>
              </div>

              {(llmSnap?.providers.length ?? 0) > 0 && (
                <div className="mt-4 space-y-2 border-t border-[var(--border-subtle)] pt-3 text-[12px]">
                  {llmSnap!.providers.map((p) => (
                    <div
                      key={p.id}
                      className="pipa-surface-muted flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                    >
                      <div className="min-w-0">
                        <span className="font-medium text-[var(--foreground)]">{p.name}</span>
                        <span className="pipa-mono ml-2 text-[11px] text-[var(--text-muted)]">
                          {p.defaultModel}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {p.isDefault ? (
                          <Badge size="sm" tone="info">
                            默认
                          </Badge>
                        ) : (
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() =>
                              void rpcCall(
                                "llm.setDefault",
                                { providerId: p.id, model: p.defaultModel },
                                { mutate: true },
                              ).then(() => {
                                pushNotice("success", `已切换默认模型为：${p.name} / ${p.defaultModel}`);
                                return loadAll();
                              })
                            }
                          >
                            设为默认
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            void rpcCall<LlmProbeResult>("llm.test", {
                              id: p.id,
                              protocol: p.protocol,
                              baseUrl: p.baseUrl,
                              model: p.defaultModel,
                            }).then((r) =>
                              pushNotice(
                                r.ok ? "success" : "danger",
                                r.ok
                                  ? `连通正常（${r.latencyMs}ms）：${r.message}`
                                  : `连通失败：${r.message}`,
                              ),
                            )
                          }
                        >
                          测速
                        </Button>
                        <ConfirmPopover
                          tone="danger"
                          title={`删除供应商「${p.name}」？`}
                          confirmLabel="删除"
                          cancelLabel="取消"
                          onConfirm={async () => {
                            await rpcCall("llm.delete", { id: p.id }, { mutate: true });
                            pushNotice("info", `已删除供应商：${p.name}`);
                            await loadAll();
                          }}
                        >
                          <Button variant="ghost" size="sm" aria-label={`删除供应商 ${p.name}`}>
                            <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                          </Button>
                        </ConfirmPopover>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}
