// 页面 3：项目与自动化（Projects & Automation）
// 涵盖：Project 列表与按需呼出对话抽屉、项目级定时日程、可配置级联汇报周期面板、LLM/IM 通道配置与一键数据主权导出
import type {
  ImChannelKind,
  ImChannelProfile,
  LlmApiProtocol,
  LlmConfigSnapshot,
  Project,
  ReportCadence,
  ScheduleRecord,
  Task,
  TaskRun,
} from "@pipa/protocol";
import {
  Bell,
  CalendarClock,
  CheckCircle2,
  Cpu,
  Download,
  FileText,
  FolderPlus,
  Layers,
  MessageCircle,
  Play,
  Plus,
  Send,
  Settings2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { buildExportUrl, rpcCall } from "../lib/rpc.ts";

interface ProjectsAutomationPageProps {
  onOpenDoc: (uri: string) => void;
  onDataChanged: () => void;
}

type SectionTab = "projects" | "cadences" | "schedules" | "system";

export function ProjectsAutomationPage({
  onOpenDoc,
  onDataChanged,
}: ProjectsAutomationPageProps) {
  const [tab, setTab] = useState<SectionTab>("projects");
  const [projects, setProjects] = useState<Project[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [runs, setRuns] = useState<TaskRun[]>([]);
  const [cadences, setCadences] = useState<ReportCadence[]>([]);
  const [schedules, setSchedules] = useState<ScheduleRecord[]>([]);
  const [imChannels, setImChannels] = useState<ImChannelProfile[]>([]);
  const [llmSnap, setLlmSnap] = useState<LlmConfigSnapshot | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 新建项目
  const [newProjTitle, setNewProjTitle] = useState("");
  const [newProjSlug, setNewProjSlug] = useState("");

  // 按需呼出对话抽屉
  const [chatProject, setChatProject] = useState<Project | null>(null);
  const [chatMessages, setChatMessages] = useState<
    Array<{ id: string; role: "user" | "assistant"; text: string }>
  >([]);
  const [chatInput, setChatInput] = useState("");
  const [chatSending, setChatSending] = useState(false);

  // 新建汇报周期表单
  const [cadName, setCadName] = useState("");
  const [cadSlug, setCadSlug] = useState("");
  const [cadScheduleKind, setCadScheduleKind] = useState<"interval_days" | "calendar">("interval_days");
  const [cadIntervalDays, setCadIntervalDays] = useState(7);
  const [cadAnchorDate, setCadAnchorDate] = useState("2026-01-01");
  const [cadCalendarUnit, setCadCalendarUnit] = useState<"month" | "quarter" | "half_year" | "year">("month");
  const [cadSourceKind, setCadSourceKind] = useState<"raw_tasks" | "upstream_cadence">("raw_tasks");
  const [cadUpstreamId, setCadUpstreamId] = useState("");

  // 新建定时日程表单
  const [schedProjectId, setSchedProjectId] = useState("personal-ops");
  const [schedTitle, setSchedTitle] = useState("");
  const [schedKind, setSchedKind] = useState<"every" | "cron">("cron");
  const [schedExpr, setSchedExpr] = useState("0 9 * * *");
  const [schedPrompt, setSchedPrompt] = useState("");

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

  const loadAll = useCallback(async () => {
    const [p, t, r, c, s, im, llm] = await Promise.all([
      rpcCall<Project[]>("projects.list"),
      rpcCall<Task[]>("tasks.list"),
      rpcCall<TaskRun[]>("task_runs.list", { limit: 100 }),
      rpcCall<ReportCadence[]>("cadences.list"),
      rpcCall<ScheduleRecord[]>("schedules.list"),
      rpcCall<ImChannelProfile[]>("im.list"),
      rpcCall<LlmConfigSnapshot>("llm.list"),
    ]);
    setProjects(p);
    setTasks(t);
    setRuns(r);
    setCadences(c);
    setSchedules(s);
    setImChannels(im);
    setLlmSnap(llm);
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const openChatDrawer = async (proj: Project) => {
    setChatProject(proj);
    const res = await rpcCall<{
      messages: Array<{ id: string; role: "user" | "assistant"; text: string }>;
    }>("projects.messages", { projectId: proj.id, limit: 40 });
    setChatMessages(res.messages);
  };

  const handleSendChat = async () => {
    if (!chatProject || !chatInput.trim()) return;
    setChatSending(true);
    try {
      const text = chatInput.trim();
      setChatInput("");
      await rpcCall(
        "projects.send",
        { projectId: chatProject.id, text, wait: true },
        { mutate: true },
      );
      await openChatDrawer(chatProject);
      await loadAll();
      onDataChanged();
    } catch (err) {
      setNotice(`对话发送失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setChatSending(false);
    }
  };

  const handleCreateProject = async () => {
    if (!newProjTitle.trim()) return;
    await rpcCall(
      "projects.create",
      { title: newProjTitle.trim(), slug: newProjSlug.trim() || undefined },
      { mutate: true },
    );
    setNewProjTitle("");
    setNewProjSlug("");
    setNotice("项目已创建并初始化活简报");
    await loadAll();
    onDataChanged();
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
        : {
            kind: "calendar" as const,
            unit: cadCalendarUnit,
            fiscalStartMonth: 1,
            timezone: "Asia/Shanghai",
          };
    const sourcePolicy =
      cadSourceKind === "upstream_cadence" && cadUpstreamId
        ? { kind: "upstream_cadence" as const, upstreamCadenceId: cadUpstreamId }
        : { kind: "raw_tasks" as const };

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
    setNotice("已保存汇报周期配置");
    await loadAll();
    onDataChanged();
  };

  const handleGenerateReportNow = async (cadenceId: string) => {
    try {
      const res = await rpcCall<{ report: { docUri: string; periodKey: string } }>(
        "reports.generate",
        { cadenceId, submitForReview: true },
        { mutate: true },
      );
      setNotice(`已生成 ${res.report.periodKey}，正在打开文档审阅`);
      onDataChanged();
      onOpenDoc(res.report.docUri);
    } catch (err) {
      setNotice(`生成失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleCreateSchedule = async () => {
    if (!schedTitle.trim() || !schedExpr.trim() || !schedPrompt.trim()) return;
    await rpcCall(
      "schedules.create",
      {
        projectId: schedProjectId,
        spec: {
          title: schedTitle.trim(),
          kind: schedKind,
          expr: schedExpr.trim(),
          timezone: "Asia/Shanghai",
          wakePrompt: schedPrompt.trim(),
        },
      },
      { mutate: true },
    );
    setSchedTitle("");
    setSchedPrompt("");
    setNotice("已创建项目级定时日程（冷启动自动调度）");
    await loadAll();
  };

  const handleSaveIm = async () => {
    if (!imName.trim() || !imUrl.trim()) return;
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
    setNotice("已保存 IM 推送通道");
    await loadAll();
  };

  const handleSaveLlm = async () => {
    if (!llmName.trim() || !llmBaseUrl.trim() || !llmModel.trim()) return;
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
    setNotice("已保存 LLM 供应商并热重载");
    await loadAll();
  };

  return (
    <div className="mx-auto max-w-6xl px-4 py-6 sm:px-6">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-stone-900">项目与自动化</h1>
          <p className="mt-1 text-sm text-stone-500">
            管理 Project 容器与执行留档、自定义级联汇报周期、定时日程及数据主权导出。
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5 rounded-xl border border-stone-200 bg-white p-1 text-xs font-medium">
          {(
            [
              ["projects", "项目与任务", Layers],
              ["cadences", "汇报周期配置", CalendarClock],
              ["schedules", "定时日程", Bell],
              ["system", "模型 / IM / 导出", Settings2],
            ] as const
          ).map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 transition-colors ${
                tab === id
                  ? "bg-stone-900 text-white"
                  : "text-stone-600 hover:bg-stone-100 hover:text-stone-900"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          ))}
        </div>
      </div>

      {notice && (
        <div className="mb-4 flex items-center justify-between rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Tab 1: 项目列表 + 任务留档 */}
      {tab === "projects" && (
        <div className="space-y-6">
          <div className="rounded-2xl border border-stone-200 bg-white p-4">
            <div className="flex flex-wrap items-end gap-2.5 text-xs">
              <div className="flex-1 min-w-[180px]">
                <label className="mb-1 block font-medium text-stone-600">新建项目名称</label>
                <input
                  type="text"
                  value={newProjTitle}
                  onChange={(e) => setNewProjTitle(e.target.value)}
                  placeholder="例如：2026 核心增长专项"
                  className="w-full rounded-lg border border-stone-200 px-3 py-2"
                />
              </div>
              <div className="w-44">
                <label className="mb-1 block font-medium text-stone-600">Slug（可选）</label>
                <input
                  type="text"
                  value={newProjSlug}
                  onChange={(e) => setNewProjSlug(e.target.value)}
                  placeholder="growth-2026"
                  className="w-full rounded-lg border border-stone-200 px-3 py-2 font-mono"
                />
              </div>
              <button
                type="button"
                onClick={() => void handleCreateProject()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-stone-900 px-4 py-2 font-medium text-white hover:bg-stone-800"
              >
                <FolderPlus className="h-4 w-4" />
                创建项目
              </button>
            </div>
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            {projects.map((p) => {
              const pTasks = tasks.filter((t) => t.projectId === p.id);
              const pRuns = runs.filter((r) => r.projectId === p.id);
              return (
                <div
                  key={p.id}
                  className="flex flex-col justify-between rounded-2xl border border-stone-200 bg-white p-5 shadow-xs"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <h3 className="text-base font-semibold text-stone-900">{p.title}</h3>
                        <div className="mt-0.5 font-mono text-[11px] text-stone-400">
                          {p.slug} · goal_revision v{p.goalRevision}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => onOpenDoc(p.charterUri)}
                          className="inline-flex items-center gap-1 rounded-lg border border-stone-200 px-2.5 py-1 text-xs text-stone-700 hover:bg-stone-50"
                        >
                          <FileText className="h-3.5 w-3.5" />
                          活简报
                        </button>
                        <button
                          type="button"
                          onClick={() => void openChatDrawer(p)}
                          className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-amber-700"
                        >
                          <MessageCircle className="h-3.5 w-3.5" />
                          对话
                        </button>
                      </div>
                    </div>
                    {p.pulseText && (
                      <p className="mt-2.5 rounded-lg bg-stone-50 px-3 py-2 text-xs text-stone-700">
                        {p.pulseText}
                      </p>
                    )}

                    {/* 项目下任务与 done 拍板 */}
                    <div className="mt-4 border-t border-stone-100 pt-3">
                      <div className="mb-2 flex items-center justify-between text-xs text-stone-500">
                        <span>任务（{pTasks.length}）</span>
                        <span>L1 执行留档：{pRuns.length} 次</span>
                      </div>
                      {pTasks.length === 0 ? (
                        <p className="text-xs text-stone-400">暂无任务</p>
                      ) : (
                        <div className="space-y-1.5">
                          {pTasks.slice(0, 5).map((t) => (
                            <div
                              key={t.id}
                              className="flex items-center justify-between gap-2 rounded-lg border border-stone-100 bg-stone-50/70 px-2.5 py-1.5 text-xs"
                            >
                              <span className="truncate text-stone-800">{t.title}</span>
                              <div className="flex shrink-0 items-center gap-1.5">
                                <span className="rounded bg-stone-200 px-1.5 py-0.5 text-[10px] text-stone-700">
                                  {t.status}
                                </span>
                                {t.status !== "done" && (
                                  <button
                                    type="button"
                                    title="仅人类可确认 done"
                                    onClick={() =>
                                      void rpcCall(
                                        "tasks.update",
                                        { id: t.id, status: "done" },
                                        { mutate: true },
                                      ).then(() => loadAll())
                                    }
                                    className="inline-flex items-center gap-0.5 rounded bg-emerald-600 px-1.5 py-0.5 text-[10px] text-white hover:bg-emerald-700"
                                  >
                                    <CheckCircle2 className="h-3 w-3" />
                                    拍板 Done
                                  </button>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Tab 2: 汇报周期配置面板 */}
      {tab === "cadences" && (
        <div className="space-y-6">
          <div className="rounded-2xl border border-stone-200 bg-white p-5">
            <h2 className="text-sm font-semibold text-stone-900">
              当前级联汇报周期（全由配置驱动，支持随时增删改）
            </h2>
            <div className="mt-4 grid gap-3 md:grid-cols-3">
              {cadences.map((c) => {
                const sp = c.sourcePolicy;
                const upstream =
                  sp.kind === "upstream_cadence"
                    ? cadences.find((x) => x.id === sp.upstreamCadenceId)
                    : null;
                return (
                  <div
                    key={c.id}
                    className="flex flex-col justify-between rounded-xl border border-stone-200 bg-stone-50/70 p-4"
                  >
                    <div>
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-stone-900">{c.name}</span>
                        <span className="font-mono text-[11px] text-stone-400">{c.slug}</span>
                      </div>
                      <div className="mt-2 space-y-1 text-xs text-stone-600">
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
                    <button
                      type="button"
                      onClick={() => void handleGenerateReportNow(c.id)}
                      className="mt-4 inline-flex items-center justify-center gap-1.5 rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-stone-800"
                    >
                      <Play className="h-3.5 w-3.5" />
                      立即生成本期汇报
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="rounded-2xl border border-stone-200 bg-white p-5">
            <h3 className="text-sm font-semibold text-stone-900">新增 / 更新汇报周期</h3>
            <div className="mt-3 grid gap-3 text-xs sm:grid-cols-3">
              <input
                type="text"
                value={cadName}
                onChange={(e) => setCadName(e.target.value)}
                placeholder="周期名称（如：月度复盘）"
                className="rounded-lg border border-stone-200 px-3 py-2"
              />
              <input
                type="text"
                value={cadSlug}
                onChange={(e) => setCadSlug(e.target.value)}
                placeholder="标识 slug（如：monthly）"
                className="rounded-lg border border-stone-200 px-3 py-2 font-mono"
              />
              <select
                value={cadScheduleKind}
                onChange={(e) =>
                  setCadScheduleKind(e.target.value as "interval_days" | "calendar")
                }
                className="rounded-lg border border-stone-200 px-3 py-2"
              >
                <option value="interval_days">按天间隔 + 锚点日</option>
                <option value="calendar">自然月 / 季 / 半年 / 年</option>
              </select>

              {cadScheduleKind === "interval_days" ? (
                <>
                  <input
                    type="number"
                    min={1}
                    value={cadIntervalDays}
                    onChange={(e) => setCadIntervalDays(Number(e.target.value))}
                    placeholder="间隔天数"
                    className="rounded-lg border border-stone-200 px-3 py-2"
                  />
                  <input
                    type="date"
                    value={cadAnchorDate}
                    onChange={(e) => setCadAnchorDate(e.target.value)}
                    className="rounded-lg border border-stone-200 px-3 py-2"
                  />
                </>
              ) : (
                <select
                  value={cadCalendarUnit}
                  onChange={(e) =>
                    setCadCalendarUnit(
                      e.target.value as "month" | "quarter" | "half_year" | "year",
                    )
                  }
                  className="rounded-lg border border-stone-200 px-3 py-2"
                >
                  <option value="month">自然月</option>
                  <option value="quarter">自然季</option>
                  <option value="half_year">半年</option>
                  <option value="year">自然年</option>
                </select>
              )}

              <select
                value={cadSourceKind}
                onChange={(e) =>
                  setCadSourceKind(e.target.value as "raw_tasks" | "upstream_cadence")
                }
                className="rounded-lg border border-stone-200 px-3 py-2"
              >
                <option value="raw_tasks">数据源：原始 TaskRuns</option>
                <option value="upstream_cadence">数据源：级联上级（仅已锁版）</option>
              </select>

              {cadSourceKind === "upstream_cadence" && (
                <select
                  value={cadUpstreamId}
                  onChange={(e) => setCadUpstreamId(e.target.value)}
                  className="rounded-lg border border-stone-200 px-3 py-2"
                >
                  <option value="">选择上游周期…</option>
                  {cadences.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.slug})
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div className="mt-4">
              <button
                type="button"
                onClick={() => void handleCreateCadence()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-stone-900 px-4 py-2 text-xs font-medium text-white hover:bg-stone-800"
              >
                <Plus className="h-3.5 w-3.5" />
                保存汇报周期
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Tab 3: 项目级定时日程 */}
      {tab === "schedules" && (
        <div className="space-y-5">
          <div className="rounded-2xl border border-stone-200 bg-white p-5">
            <h3 className="text-sm font-semibold text-stone-900">新建网格锚定定时日程</h3>
            <div className="mt-3 grid gap-3 text-xs sm:grid-cols-2">
              <select
                value={schedProjectId}
                onChange={(e) => setSchedProjectId(e.target.value)}
                className="rounded-lg border border-stone-200 px-3 py-2"
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title}
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={schedTitle}
                onChange={(e) => setSchedTitle(e.target.value)}
                placeholder="日程标题（如：每日早 9 点巡检）"
                className="rounded-lg border border-stone-200 px-3 py-2"
              />
              <select
                value={schedKind}
                onChange={(e) => setSchedKind(e.target.value as "every" | "cron")}
                className="rounded-lg border border-stone-200 px-3 py-2"
              >
                <option value="cron">Cron 表达式</option>
                <option value="every">固定间隔（如 1h / 1d）</option>
              </select>
              <input
                type="text"
                value={schedExpr}
                onChange={(e) => setSchedExpr(e.target.value)}
                placeholder="0 9 * * * 或 1h"
                className="rounded-lg border border-stone-200 px-3 py-2 font-mono"
              />
              <textarea
                rows={2}
                value={schedPrompt}
                onChange={(e) => setSchedPrompt(e.target.value)}
                placeholder="到点唤醒时发给项目主管的指令…"
                className="rounded-lg border border-stone-200 px-3 py-2 sm:col-span-2"
              />
            </div>
            <button
              type="button"
              onClick={() => void handleCreateSchedule()}
              className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-stone-900 px-4 py-2 text-xs font-medium text-white hover:bg-stone-800"
            >
              <Plus className="h-3.5 w-3.5" />
              创建定时日程
            </button>
          </div>

          <div className="space-y-2">
            {schedules.length === 0 ? (
              <div className="rounded-2xl border border-stone-200 bg-white p-8 text-center text-xs text-stone-400">
                暂无活跃定时日程
              </div>
            ) : (
              schedules.map((s) => (
                <div
                  key={s.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-stone-200 bg-white p-4 text-xs"
                >
                  <div>
                    <div className="font-semibold text-stone-900">{s.title}</div>
                    <div className="mt-0.5 text-stone-500">
                      {s.target} · {s.kind} `{s.expr}` · 已运行 {s.runsCount} 次 · 下次触发：
                      {s.nextFireAt ? new Date(s.nextFireAt).toLocaleString() : "—"}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      void rpcCall(
                        "schedules.toggle",
                        {
                          projectId: s.target.replace(/^project:/, ""),
                          id: s.id,
                          status: s.status === "active" ? "paused" : "active",
                        },
                        { mutate: true },
                      ).then(() => loadAll())
                    }
                    className="rounded-lg border border-stone-200 px-3 py-1.5 text-stone-700 hover:bg-stone-50"
                  >
                    {s.status === "active" ? "暂停" : "恢复"}
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* Tab 4: LLM / IM 推送 / 一键数据主权导出 */}
      {tab === "system" && (
        <div className="space-y-6">
          {/* 一键数据主权导出 */}
          <div className="rounded-2xl border border-emerald-200 bg-emerald-50/50 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-emerald-950">
                  完全数据主权 · 一键导出 Markdown + JSON 档案包
                </h3>
                <p className="mt-1 text-xs text-emerald-800/80">
                  导出所有纯 Markdown 文档树、不可变版本历史、划词评论、任务与 TaskRun 账本、周期汇报及口径库（自动剔除密钥）。
                </p>
              </div>
              <div className="flex items-center gap-2">
                <a
                  href={buildExportUrl("tar.gz")}
                  download
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3.5 py-2 text-xs font-medium text-white hover:bg-emerald-800"
                >
                  <Download className="h-3.5 w-3.5" />
                  下载 .tar.gz 归档包
                </a>
                <a
                  href={buildExportUrl("json")}
                  download
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-300 bg-white px-3 py-2 text-xs font-medium text-emerald-900 hover:bg-emerald-50"
                >
                  下载 JSON
                </a>
              </div>
            </div>
          </div>

          <div className="grid gap-6 lg:grid-cols-2">
            {/* IM Webhook 通道配置 */}
            <div className="rounded-2xl border border-stone-200 bg-white p-5">
              <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-stone-900">
                <Bell className="h-4 w-4 text-amber-600" />
                IM Webhook 推送通道（飞书 / 钉钉 / Telegram / Webhook）
              </div>
              <div className="space-y-2.5 text-xs">
                <input
                  type="text"
                  value={imName}
                  onChange={(e) => setImName(e.target.value)}
                  placeholder="通道名称（如：个人飞书机器人）"
                  className="w-full rounded-lg border border-stone-200 px-3 py-2"
                />
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={imKind}
                    onChange={(e) => setImKind(e.target.value as ImChannelKind)}
                    className="rounded-lg border border-stone-200 px-3 py-2"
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
                    className="rounded-lg border border-stone-200 px-3 py-2"
                  />
                </div>
                <input
                  type="url"
                  value={imUrl}
                  onChange={(e) => setImUrl(e.target.value)}
                  placeholder="Webhook URL"
                  className="w-full rounded-lg border border-stone-200 px-3 py-2 font-mono"
                />
                {imKind === "telegram" && (
                  <input
                    type="text"
                    value={imChatId}
                    onChange={(e) => setImChatId(e.target.value)}
                    placeholder="Telegram Chat ID"
                    className="w-full rounded-lg border border-stone-200 px-3 py-2 font-mono"
                  />
                )}
                <button
                  type="button"
                  onClick={() => void handleSaveIm()}
                  className="rounded-lg bg-stone-900 px-3.5 py-1.5 font-medium text-white hover:bg-stone-800"
                >
                  添加推送通道
                </button>
              </div>
              {imChannels.length > 0 && (
                <div className="mt-4 space-y-2 border-t border-stone-100 pt-3 text-xs">
                  {imChannels.map((ch) => (
                    <div
                      key={ch.id}
                      className="flex items-center justify-between rounded-lg bg-stone-50 px-3 py-2"
                    >
                      <div>
                        <div className="font-medium text-stone-900">
                          {ch.name} ({ch.kind})
                        </div>
                        <div className="font-mono text-[10px] text-stone-500">
                          {ch.endpointUrl.slice(0, 42)}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          void rpcCall<{ ok: boolean; error?: string }>("im.test", {
                            id: ch.id,
                          }).then((r) =>
                            setNotice(r.ok ? "测试推送成功" : `测试推送失败：${r.error}`),
                          )
                        }
                        className="rounded border border-stone-200 bg-white px-2 py-1 text-[11px] hover:bg-stone-100"
                      >
                        测试推送
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* LLM 模型供应商配置 */}
            <div className="rounded-2xl border border-stone-200 bg-white p-5">
              <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-stone-900">
                <Cpu className="h-4 w-4 text-indigo-600" />
                LLM 模型配置（热重载，当前：{llmSnap?.activeModel ?? "未配置"}）
              </div>
              <div className="space-y-2.5 text-xs">
                <input
                  type="text"
                  value={llmName}
                  onChange={(e) => setLlmName(e.target.value)}
                  placeholder="供应商名称（如：DeepSeek / Claude 中转）"
                  className="w-full rounded-lg border border-stone-200 px-3 py-2"
                />
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={llmProtocol}
                    onChange={(e) => setLlmProtocol(e.target.value as LlmApiProtocol)}
                    className="rounded-lg border border-stone-200 px-3 py-2"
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
                    className="rounded-lg border border-stone-200 px-3 py-2 font-mono"
                  />
                </div>
                <input
                  type="url"
                  value={llmBaseUrl}
                  onChange={(e) => setLlmBaseUrl(e.target.value)}
                  placeholder="API Base URL"
                  className="w-full rounded-lg border border-stone-200 px-3 py-2 font-mono"
                />
                <input
                  type="password"
                  value={llmApiKey}
                  onChange={(e) => setLlmApiKey(e.target.value)}
                  placeholder="API Key（加密存储，永不回传明文）"
                  className="w-full rounded-lg border border-stone-200 px-3 py-2"
                />
                <button
                  type="button"
                  onClick={() => void handleSaveLlm()}
                  className="rounded-lg bg-stone-900 px-3.5 py-1.5 font-medium text-white hover:bg-stone-800"
                >
                  保存并设为默认
                </button>
              </div>
              {(llmSnap?.providers.length ?? 0) > 0 && (
                <div className="mt-4 space-y-1.5 border-t border-stone-100 pt-3 text-xs">
                  {llmSnap!.providers.map((p) => (
                    <div
                      key={p.id}
                      className="flex items-center justify-between rounded-lg bg-stone-50 px-3 py-2"
                    >
                      <div>
                        <span className="font-medium text-stone-900">{p.name}</span>
                        <span className="ml-2 font-mono text-[11px] text-stone-500">
                          {p.defaultModel}
                        </span>
                      </div>
                      {p.isDefault && (
                        <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-[10px] font-medium text-indigo-800">
                          默认
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 按需呼出的项目主管对话抽屉 */}
      {chatProject && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/30">
          <div className="flex h-full w-full max-w-md flex-col bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-stone-200 px-4 py-3">
              <div>
                <div className="text-sm font-semibold text-stone-900">{chatProject.title}</div>
                <div className="text-[11px] text-stone-500">按需呼出对话抽屉（结论自动留档文档库）</div>
              </div>
              <button
                type="button"
                onClick={() => setChatProject(null)}
                className="rounded-lg p-1 text-stone-500 hover:bg-stone-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 space-y-3 overflow-y-auto p-4 text-xs">
              {chatMessages.length === 0 ? (
                <p className="py-10 text-center text-stone-400">
                  发送指令派工或讨论，产出自动沉淀到项目文档与 TaskRun 账本。
                </p>
              ) : (
                chatMessages.map((m, idx) => (
                  <div
                    key={`${m.id}-${idx}`}
                    className={`rounded-xl px-3.5 py-2.5 whitespace-pre-wrap ${
                      m.role === "user"
                        ? "ml-8 bg-stone-900 text-white"
                        : "mr-8 border border-stone-200 bg-stone-50 text-stone-800"
                    }`}
                  >
                    {m.text}
                  </div>
                ))
              )}
            </div>
            <div className="border-t border-stone-200 p-3">
              <div className="flex gap-2">
                <input
                  type="text"
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void handleSendChat();
                    }
                  }}
                  placeholder="给项目主管发指令…"
                  className="flex-1 rounded-lg border border-stone-200 px-3 py-2 text-xs focus:border-amber-500 focus:outline-none"
                />
                <button
                  type="button"
                  disabled={chatSending || !chatInput.trim()}
                  onClick={() => void handleSendChat()}
                  className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-3 py-2 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-40"
                >
                  <Send className="h-3.5 w-3.5" />
                  发送
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
