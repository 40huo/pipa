// Studio 配置分区页（/studio/$tab · 侧栏直达 5 个一级入口，顶栏 44px 展示标题/副说明/专属操作）
import type {
  ImChannelKind,
  LlmApiProtocol,
  LlmProbeResult,
  LlmProviderUpsertInput,
  ScheduleKind,
} from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, Download, Play, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardDescription,
  CardFooter,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Frame, FramePanel } from "@/components/ui/frame";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { toastManager } from "@/components/ui/toast";
import { InboxCollectorsPanel } from "../components/InboxCollectorsPanel.tsx";
import { SecretInput } from "../components/SecretInput.tsx";
import { StatusDot } from "../components/StatusDot.tsx";
import { AgentsStudioPanel } from "../components/studio/AgentsStudioPanel.tsx";
import { WakeupList } from "../components/WakeupList.tsx";
import { formatDateTime } from "../lib/format.ts";
import { api, qk, v34Rpc } from "../lib/query.ts";
import { buildExportUrl, rpcCall } from "../lib/rpc.ts";

export type StudioTab = "agents" | "automations" | "models" | "integrations" | "system";

const STUDIO_SECTIONS: Record<StudioTab, { title: string; description: string }> = {
  agents: {
    title: "角色与能力",
    description: "管理总管家、Worker 角色、Skills、MCP 与无密钥能力包",
  },
  automations: {
    title: "自动化",
    description: "条件唤醒 · 定时采集 · 汇报模板",
  },
  models: {
    title: "模型与节点",
    description: "管理 LLM 供应商与 Runtime 执行节点",
  },
  integrations: {
    title: "外部通道",
    description: "管理飞书、钉钉、Telegram 与 Webhook 推送通道",
  },
  system: {
    title: "系统与导出",
    description: "查看运行时信息并导出全量 Markdown 与 JSON 数据",
  },
};

const PRESET_DESCRIPTIONS: Record<string, string> = {
  cascade: "内置双周包 → 季度报 → 年度总结三级级联汇总链，逐级锁版引用。",
  weekly: "每周生成一次工作周报，自动聚合本周执行记录与交付物。",
  daily: "每日定时汇总当日进展、待审成果与次日关注点。",
  custom: "插入一个停用的单周期模板草稿，方便按自定义规则修改。",
};

const PROTOCOL_ITEMS = [
  { value: "openai-completions", label: "OpenAI 兼容" },
  { value: "anthropic-messages", label: "Anthropic Messages" },
  { value: "google-generative-ai", label: "Google Gemini" },
  { value: "openai-responses", label: "OpenAI Responses" },
];

const SCHEDULE_KIND_ITEMS: Array<{ value: ScheduleKind; label: string }> = [
  { value: "every", label: "固定间隔 (every)" },
  { value: "cron", label: "Cron 表达式" },
  { value: "at", label: "指定时间 (at)" },
  { value: "idle", label: "闲时触发 (idle)" },
];

const IM_KIND_ITEMS = [
  { value: "feishu", label: "飞书" },
  { value: "dingtalk", label: "钉钉" },
  { value: "telegram", label: "Telegram" },
  { value: "webhook", label: "通用 Webhook" },
];

export function StudioPage({ activeTab }: { activeTab: StudioTab }) {
  const qc = useQueryClient();
  const sectionMeta = STUDIO_SECTIONS[activeTab];

  const rolesQuery = useQuery({ queryKey: qk.roles(), queryFn: api.roles });
  const projectsQuery = useQuery({ queryKey: qk.projects(), queryFn: api.projects });
  const tasksQuery = useQuery({ queryKey: qk.tasks(), queryFn: () => api.tasks() });
  const wakeupsQuery = useQuery({ queryKey: qk.wakeups(), queryFn: () => api.wakeups() });
  const cadencesQuery = useQuery({ queryKey: qk.cadences(), queryFn: api.cadences });
  const presetsQuery = useQuery({ queryKey: qk.cadencePresets(), queryFn: api.cadencePresets });
  const schedulesQuery = useQuery({ queryKey: qk.schedules(), queryFn: api.schedules });
  const llmQuery = useQuery({ queryKey: qk.llm(), queryFn: api.llm });
  const runtimesQuery = useQuery({ queryKey: qk.runtimes(), queryFn: api.runtimes });
  const imQuery = useQuery({ queryKey: qk.im(), queryFn: api.im });
  const settingsQuery = useQuery({ queryKey: qk.settings(), queryFn: api.settings });

  const showNotice = (tone: "success" | "info" | "danger", msg: string) => {
    toastManager.add({
      title: msg,
      type: tone === "danger" ? "error" : tone,
    });
  };

  // === Automations ===
  const [wakeupCreateOpen, setWakeupCreateOpen] = useState(false);
  const [collectorCreateOpen, setCollectorCreateOpen] = useState(false);
  const [schedDialogOpen, setSchedDialogOpen] = useState(false);

  const wakeupStats = useMemo(() => {
    const list = wakeupsQuery.data ?? [];
    return {
      active: list.filter((w) => w.status === "active").length,
      condition: list.filter((w) => w.status === "active" && w.kind === "condition").length,
      timed: list.filter((w) => w.status === "active" && w.kind !== "condition").length,
      fired: list.filter((w) => w.firedCount > 0 || w.status === "fired").length,
    };
  }, [wakeupsQuery.data]);
  const [schedTitle, setSchedTitle] = useState("");
  const [schedKind, setSchedKind] = useState<ScheduleKind>("every");
  const [schedExpr, setSchedExpr] = useState("1h");
  const [schedProjectId, setSchedProjectId] = useState("personal-ops");
  const [schedRoleId, setSchedRoleId] = useState("concierge");
  const [schedPrompt, setSchedPrompt] = useState("");

  const projectItems = useMemo(
    () => (projectsQuery.data ?? []).map((p) => ({ value: p.id, label: p.title })),
    [projectsQuery.data],
  );
  const roleItems = useMemo(
    () => [
      { value: "concierge", label: "总管家（默认）" },
      ...(rolesQuery.data ?? [])
        .filter((r) => r.kind !== "concierge")
        .map((r) => ({ value: r.id, label: r.name })),
    ],
    [rolesQuery.data],
  );

  const createScheduleMutation = useMutation({
    mutationFn: () =>
      rpcCall(
        "schedules.create",
        {
          projectId: schedProjectId || "personal-ops",
          spec: {
            title: schedTitle.trim(),
            kind: schedKind,
            expr: schedExpr.trim(),
            timezone: "Asia/Shanghai",
            roleId: schedRoleId === "concierge" ? null : schedRoleId,
            wakePrompt: schedPrompt.trim() || schedTitle.trim(),
          },
        },
        { mutate: true },
      ),
    onSuccess: () => {
      setSchedDialogOpen(false);
      setSchedTitle("");
      setSchedPrompt("");
      void qc.invalidateQueries({ queryKey: qk.schedules() });
      showNotice("success", "已创建定时日程");
    },
    onError: (err) => showNotice("danger", err instanceof Error ? err.message : String(err)),
  });

  // === Models ===
  const [llmDialogOpen, setLlmDialogOpen] = useState(false);
  const [llmName, setLlmName] = useState("");
  const [llmProtocol, setLlmProtocol] = useState<LlmApiProtocol>("openai-completions");
  const [llmBaseUrl, setLlmBaseUrl] = useState("https://api.openai.com/v1");
  const [llmModels, setLlmModels] = useState("gpt-4.1-mini");
  const [llmApiKey, setLlmApiKey] = useState("");
  const [llmDefault, setLlmDefault] = useState(true);

  const saveLlmMutation = useMutation({
    mutationFn: () => {
      const models = llmModels
        .split(/[\n,，]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const payload: LlmProviderUpsertInput = {
        name: llmName.trim(),
        protocol: llmProtocol,
        baseUrl: llmBaseUrl.trim(),
        apiKey: llmApiKey.trim() || undefined,
        models,
        defaultModel: models[0] ?? "",
        setAsDefault: llmDefault,
      };
      return rpcCall("llm.upsert", payload as unknown as Record<string, unknown>, { mutate: true });
    },
    onSuccess: () => {
      setLlmDialogOpen(false);
      setLlmName("");
      setLlmApiKey("");
      void qc.invalidateQueries({ queryKey: qk.llm() });
      showNotice("success", "模型供应商已保存");
    },
    onError: (err) => showNotice("danger", err instanceof Error ? err.message : String(err)),
  });

  // === Integrations ===
  const [imDialogOpen, setImDialogOpen] = useState(false);
  const [imName, setImName] = useState("");
  const [imKind, setImKind] = useState<ImChannelKind>("feishu");
  const [imUrl, setImUrl] = useState("");
  const [imSecret, setImSecret] = useState("");

  const saveImMutation = useMutation({
    mutationFn: () =>
      rpcCall(
        "im.upsert",
        {
          name: imName.trim(),
          kind: imKind,
          endpointUrl: imUrl.trim(),
          secret: imSecret.trim() || undefined,
          enabled: true,
        },
        { mutate: true },
      ),
    onSuccess: () => {
      setImDialogOpen(false);
      setImName("");
      setImUrl("");
      setImSecret("");
      void qc.invalidateQueries({ queryKey: qk.im() });
      showNotice("success", "推送通道已保存");
    },
    onError: (err) => showNotice("danger", err instanceof Error ? err.message : String(err)),
  });

  const installedCadenceIds = new Set((cadencesQuery.data ?? []).map((c) => c.id));
  const installedSlugs = new Set((cadencesQuery.data ?? []).map((c) => c.slug));

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* 顶栏 44px 与左侧栏底线齐平，直接展示当前配置分区标题、副说明与专属操作 */}
      <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-border bg-background px-4 sm:px-5">
        <div className="flex min-w-0 items-baseline gap-2.5">
          <h1 className="shrink-0 text-sm font-semibold tracking-tight text-foreground">
            {sectionMeta.title}
          </h1>
          <p className="hidden truncate text-xs text-muted-foreground sm:block">
            {sectionMeta.description}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {activeTab === "automations" ? (
            <Button size="sm" onClick={() => setWakeupCreateOpen(true)}>
              <Plus />
              <span>新建唤醒规则</span>
            </Button>
          ) : null}
          {activeTab === "models" ? (
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void qc.invalidateQueries({ queryKey: qk.runtimes() })}
              >
                <RefreshCw />
                <span>刷新节点</span>
              </Button>
              <Button size="sm" onClick={() => setLlmDialogOpen(true)}>
                <Plus />
                <span>添加供应商</span>
              </Button>
            </>
          ) : null}
          {activeTab === "integrations" ? (
            <Button size="sm" onClick={() => setImDialogOpen(true)}>
              <Plus />
              <span>添加通道</span>
            </Button>
          ) : null}
          {activeTab === "system" ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void qc.invalidateQueries({ queryKey: qk.settings() })}
            >
              <RefreshCw />
              <span>刷新状态</span>
            </Button>
          ) : null}
        </div>
      </header>

      <div className="pipa-scroll-thin min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-5">
        <div className="mx-auto max-w-5xl">
          {/* 1. 角色、Skills、MCP */}
          {activeTab === "agents" ? (
            <AgentsStudioPanel
              roles={rolesQuery.data ?? []}
              onRolesChanged={async () => {
                await qc.invalidateQueries({ queryKey: qk.roles() });
              }}
              onNotice={showNotice}
            />
          ) : null}

          {/* 2. 自动化（Wakeups + Inbox 采集器 + 汇报模板库） */}
          {activeTab === "automations" ? (
            <div className="flex flex-col gap-6">
              {/* 区块一：条件与时间唤醒规则 */}
              <section className="flex flex-col gap-3">
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {[
                    { label: "监听中", value: wakeupStats.active },
                    { label: "条件等待", value: wakeupStats.condition },
                    { label: "定时/周期", value: wakeupStats.timed },
                    { label: "已触发规则", value: wakeupStats.fired },
                  ].map((stat) => (
                    <div
                      key={stat.label}
                      className="flex items-center justify-between rounded-lg border border-border bg-card px-3 py-2"
                    >
                      <span className="text-xs text-muted-foreground">{stat.label}</span>
                      <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
                        {stat.value}
                      </span>
                    </div>
                  ))}
                </div>
                <WakeupList
                  projects={projectsQuery.data ?? []}
                  roles={rolesQuery.data ?? []}
                  tasks={tasksQuery.data ?? []}
                  hideCreateButton
                  externalCreateOpen={wakeupCreateOpen}
                  onExternalCreateOpenChange={setWakeupCreateOpen}
                />
              </section>

              {/* 区块二：Inbox 定时采集器与入站源 */}
              <section className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-col gap-0.5">
                    <h2 className="text-sm font-semibold text-foreground">
                      定时采集器与入站源（Inbox）
                    </h2>
                    <p className="text-xs text-muted-foreground">
                      定时 Agent 拉取或 Webhook/IM/邮件入站线索，默认沉淀进收件箱待规划确认。
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => setCollectorCreateOpen(true)}
                    >
                      <Plus />
                      <span>新建采集源</span>
                    </Button>
                    <Button variant="ghost" size="xs" render={<Link to="/inbox" />}>
                      前往收件箱 →
                    </Button>
                  </div>
                </div>
                <InboxCollectorsPanel
                  projects={projectsQuery.data ?? []}
                  roles={rolesQuery.data ?? []}
                  hideCreateButton
                  externalCreateOpen={collectorCreateOpen}
                  onExternalCreateOpenChange={setCollectorCreateOpen}
                />
              </section>

            {/* 区块三：汇报与自动化模板库 */}
            <section className="flex flex-col gap-3">
              <div className="flex flex-col gap-0.5">
                <h2 className="text-sm font-semibold text-foreground">
                  汇报与自动化模板库（Presets）
                </h2>
                <p className="text-xs text-muted-foreground">
                  默认工作区不预置任何强绑定个人汇报链，按需一键启用模板即可激活汇报档案。
                </p>
              </div>

              {presetsQuery.isLoading ? (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <Skeleton className="h-32 rounded-xl" />
                  <Skeleton className="h-32 rounded-xl" />
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  {(presetsQuery.data ?? []).map((preset) => {
                    const alreadyInstalled =
                      preset.cadences.length > 0 &&
                      preset.cadences.every(
                        (c) => (c.id && installedCadenceIds.has(c.id)) || installedSlugs.has(c.slug),
                      );
                    return (
                      <Card key={preset.id} className="justify-between gap-3 py-4">
                        <CardHeader className="py-0">
                          <div className="flex items-center justify-between gap-2">
                            <CardTitle className="text-sm">{preset.name}</CardTitle>
                            {alreadyInstalled ? (
                              <Badge size="sm" variant="success">
                                <Check className="size-3" />
                                <span>已启用</span>
                              </Badge>
                            ) : null}
                          </div>
                          <CardDescription className="text-xs">
                            {PRESET_DESCRIPTIONS[preset.id] ?? "按需安装并自定义汇报周期。"}
                          </CardDescription>
                        </CardHeader>
                        <CardPanel className="flex flex-wrap gap-1.5 py-0">
                          {preset.cadences.map((c) => (
                            <Badge key={c.slug} size="sm" variant="secondary">
                              {c.name}
                            </Badge>
                          ))}
                        </CardPanel>
                        <CardFooter className="justify-end border-t border-border pt-3 pb-0">
                          <Button
                            variant="outline"
                            size="xs"
                            onClick={async () => {
                              try {
                                await v34Rpc(
                                  "cadences.presets.install",
                                  { presetId: preset.id },
                                  { mutate: true },
                                );
                                await qc.invalidateQueries({ queryKey: qk.cadences() });
                                showNotice("success", `已启用模板「${preset.name}」`);
                              } catch (err) {
                                showNotice(
                                  "danger",
                                  err instanceof Error ? err.message : String(err),
                                );
                              }
                            }}
                          >
                            {alreadyInstalled ? "重新补齐缺项" : "一键启用"}
                          </Button>
                        </CardFooter>
                      </Card>
                    );
                  })}
                </div>
              )}
            </section>

            {/* 已启用的汇报周期 */}
            <section className="flex flex-col gap-2.5">
              <h2 className="text-sm font-semibold text-foreground">
                已启用的汇报周期（
                <span className="font-mono tabular-nums">
                  {(cadencesQuery.data ?? []).length}
                </span>
                ）
              </h2>
              {(cadencesQuery.data ?? []).length === 0 ? (
                <div className="rounded-xl border border-border bg-muted/40 px-4 py-5 text-center text-xs text-muted-foreground">
                  当前未启用任何汇报周期，可从上方模板库按需安装。
                </div>
              ) : (
                <Frame>
                  <FramePanel className="divide-y divide-border p-0">
                    {(cadencesQuery.data ?? []).map((cad) => (
                      <div
                        key={cad.id}
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                      >
                        <div className="flex min-w-0 flex-col gap-0.5">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-medium text-foreground">{cad.name}</span>
                            <Badge size="sm" variant={cad.enabled ? "success" : "secondary"}>
                              {cad.enabled ? "启用" : "停用"}
                            </Badge>
                          </div>
                          <div className="font-mono text-xs text-muted-foreground">
                            {cad.slug} · {cad.schedule.kind}
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <Switch
                            checked={cad.enabled}
                            aria-label={`切换 ${cad.name}`}
                            onCheckedChange={async (enabled) => {
                              await rpcCall(
                                "cadences.upsert",
                                { ...cad, enabled },
                                { mutate: true },
                              );
                              await qc.invalidateQueries({ queryKey: qk.cadences() });
                            }}
                          />
                          <Button
                            variant="outline"
                            size="xs"
                            onClick={async () => {
                              await rpcCall(
                                "reports.generate",
                                { cadenceId: cad.id, submitForReview: true },
                                { mutate: true },
                              );
                              await qc.invalidateQueries({ queryKey: qk.reports() });
                              await qc.invalidateQueries({ queryKey: qk.docsList() });
                              showNotice("success", `已生成「${cad.name}」草稿`);
                            }}
                          >
                            立即生成
                          </Button>
                          <AlertDialog>
                            <AlertDialogTrigger
                              render={<Button variant="ghost" size="icon-xs" aria-label="删除周期" />}
                            >
                              <Trash2 />
                            </AlertDialogTrigger>
                            <AlertDialogPopup>
                              <AlertDialogHeader>
                                <AlertDialogTitle>删除汇报周期「{cad.name}」？</AlertDialogTitle>
                                <AlertDialogDescription>
                                  已生成的历史汇报文档不会被删除。
                                </AlertDialogDescription>
                              </AlertDialogHeader>
                              <AlertDialogFooter>
                                <AlertDialogClose render={<Button variant="outline" />}>
                                  取消
                                </AlertDialogClose>
                                <AlertDialogClose
                                  render={
                                    <Button
                                      variant="destructive"
                                      onClick={async () => {
                                        await rpcCall(
                                          "cadences.delete",
                                          { id: cad.id, actor: "human" },
                                          { mutate: true },
                                        );
                                        await qc.invalidateQueries({ queryKey: qk.cadences() });
                                      }}
                                    />
                                  }
                                >
                                  删除
                                </AlertDialogClose>
                              </AlertDialogFooter>
                            </AlertDialogPopup>
                          </AlertDialog>
                        </div>
                      </div>
                    ))}
                  </FramePanel>
                </Frame>
              )}
            </section>

            {/* 定时日程 */}
            <section className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-foreground">定时日程</h2>
                <Button variant="outline" size="xs" onClick={() => setSchedDialogOpen(true)}>
                  <Plus />
                  <span>新建日程</span>
                </Button>
              </div>
              {(schedulesQuery.data ?? []).length === 0 ? (
                <Empty>
                  <EmptyHeader>
                    <EmptyTitle>暂无定时日程</EmptyTitle>
                    <EmptyDescription>
                      创建周期或 Cron 唤醒任务，自动唤醒总管家或指定 Worker。
                    </EmptyDescription>
                  </EmptyHeader>
                  <EmptyContent>
                    <Button variant="outline" onClick={() => setSchedDialogOpen(true)}>
                      新建日程
                    </Button>
                  </EmptyContent>
                </Empty>
              ) : (
                <Frame>
                  <FramePanel className="divide-y divide-border p-0">
                    {(schedulesQuery.data ?? []).map((sc) => (
                      <div
                        key={sc.id}
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                      >
                        <div className="flex min-w-0 flex-col gap-0.5">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-medium text-foreground">{sc.title}</span>
                            <Badge size="sm" variant={sc.status === "active" ? "success" : "secondary"}>
                              {sc.status === "active" ? "运行中" : "已暂停"}
                            </Badge>
                          </div>
                          <div className="font-mono text-xs tabular-nums text-muted-foreground">
                            {sc.kind}: {sc.expr} · 下次：{formatDateTime(sc.nextFireAt)}
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <Switch
                            checked={sc.status === "active"}
                            aria-label={`切换日程 ${sc.title}`}
                            onCheckedChange={async (checked) => {
                              await rpcCall(
                                "schedules.toggle",
                                {
                                  id: sc.id,
                                  projectId: sc.target.startsWith("project:")
                                    ? sc.target.slice(8)
                                    : "personal-ops",
                                  status: checked ? "active" : "paused",
                                },
                                { mutate: true },
                              );
                              await qc.invalidateQueries({ queryKey: qk.schedules() });
                            }}
                          />
                          <Button
                            variant="outline"
                            size="xs"
                            onClick={async () => {
                              await rpcCall("schedules.runNow", {
                                projectId: sc.target.startsWith("project:")
                                  ? sc.target.slice(8)
                                  : "personal-ops",
                              });
                              showNotice("success", `已触发日程「${sc.title}」`);
                            }}
                          >
                            <Play />
                            <span>立即运行</span>
                          </Button>
                        </div>
                      </div>
                    ))}
                  </FramePanel>
                </Frame>
              )}
            </section>
            </div>
          ) : null}

          {/* 3. 模型与节点 */}
          {activeTab === "models" ? (
            <div className="flex flex-col gap-6">
            <section className="flex flex-col gap-2.5">
              <h2 className="text-sm font-semibold text-foreground">LLM 供应商</h2>
              {llmQuery.isLoading ? (
                <Skeleton className="h-24 w-full rounded-xl" />
              ) : (llmQuery.data?.providers ?? []).length === 0 ? (
                <Empty>
                  <EmptyHeader>
                    <EmptyTitle>尚未配置模型供应商</EmptyTitle>
                    <EmptyDescription>
                      添加 OpenAI 兼容、Anthropic 或 Gemini 端点后即可驱动总管家与 Worker。
                    </EmptyDescription>
                  </EmptyHeader>
                  <EmptyContent>
                    <Button onClick={() => setLlmDialogOpen(true)}>添加供应商</Button>
                  </EmptyContent>
                </Empty>
              ) : (
                <Frame>
                  <FramePanel className="divide-y divide-border p-0">
                    {(llmQuery.data?.providers ?? []).map((p) => {
                      const isDefault = llmQuery.data?.activeProviderId === p.id;
                      return (
                        <div
                          key={p.id}
                          className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                        >
                          <div className="flex min-w-0 flex-col gap-0.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-medium text-foreground">{p.name}</span>
                              {isDefault ? (
                                <Badge size="sm" variant="info">
                                  默认
                                </Badge>
                              ) : null}
                              <Badge size="sm" variant="outline" className="font-mono">
                                {p.protocol}
                              </Badge>
                            </div>
                            <div className="truncate font-mono text-xs text-muted-foreground">
                              {p.baseUrl} · {p.defaultModel} · Key: {p.apiKeyHint || "未设置"}
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <Button
                              variant="outline"
                              size="xs"
                              onClick={async () => {
                                try {
                                  const res = await rpcCall<LlmProbeResult>("llm.test", {
                                    id: p.id,
                                    protocol: p.protocol,
                                    baseUrl: p.baseUrl,
                                    model: p.defaultModel,
                                  });
                                  if (!res.ok) throw new Error(res.message);
                                  showNotice(
                                    "success",
                                    `「${p.name}」连通正常（${res.latencyMs}ms）`,
                                  );
                                } catch (err) {
                                  showNotice(
                                    "danger",
                                    err instanceof Error ? err.message : String(err),
                                  );
                                }
                              }}
                            >
                              探测
                            </Button>
                            {!isDefault ? (
                              <Button
                                variant="ghost"
                                size="xs"
                                onClick={async () => {
                                  await rpcCall(
                                    "llm.setDefault",
                                    { providerId: p.id, model: p.defaultModel },
                                    { mutate: true },
                                  );
                                  await qc.invalidateQueries({ queryKey: qk.llm() });
                                }}
                              >
                                设为默认
                              </Button>
                            ) : null}
                            <AlertDialog>
                              <AlertDialogTrigger
                                render={
                                  <Button variant="ghost" size="icon-xs" aria-label="删除供应商" />
                                }
                              >
                                <Trash2 />
                              </AlertDialogTrigger>
                              <AlertDialogPopup>
                                <AlertDialogHeader>
                                  <AlertDialogTitle>删除供应商「{p.name}」？</AlertDialogTitle>
                                </AlertDialogHeader>
                                <AlertDialogFooter>
                                  <AlertDialogClose render={<Button variant="outline" />}>
                                    取消
                                  </AlertDialogClose>
                                  <AlertDialogClose
                                    render={
                                      <Button
                                        variant="destructive"
                                        onClick={async () => {
                                          await rpcCall("llm.delete", { id: p.id }, { mutate: true });
                                          await qc.invalidateQueries({ queryKey: qk.llm() });
                                        }}
                                      />
                                    }
                                  >
                                    删除
                                  </AlertDialogClose>
                                </AlertDialogFooter>
                              </AlertDialogPopup>
                            </AlertDialog>
                          </div>
                        </div>
                      );
                    })}
                  </FramePanel>
                </Frame>
              )}
            </section>

            <section className="flex flex-col gap-2.5">
              <h2 className="text-sm font-semibold text-foreground">Runtime 执行节点</h2>
              <Frame>
                <FramePanel className="divide-y divide-border p-0">
                  {(runtimesQuery.data ?? []).map((rt) => (
                    <div
                      key={rt.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                    >
                      <div className="flex items-center gap-2.5">
                        <StatusDot status={rt.ok ? "online" : "offline"} showLabel={false} />
                        <div>
                          <div className="font-mono text-xs font-medium text-foreground">
                            {rt.id}
                          </div>
                          <div className="text-xs text-muted-foreground">
                            {rt.kind}
                            {rt.detail ? ` · ${rt.detail}` : ""}
                          </div>
                        </div>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {rt.capabilities.streaming ? (
                          <Badge size="sm" variant="secondary">
                            流式
                          </Badge>
                        ) : null}
                        {rt.capabilities.durablePause ? (
                          <Badge size="sm" variant="secondary">
                            可暂停
                          </Badge>
                        ) : null}
                        {rt.capabilities.supportsMcpAttach ? (
                          <Badge size="sm" variant="secondary">
                            MCP
                          </Badge>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </FramePanel>
              </Frame>
            </section>
            </div>
          ) : null}

          {/* 4. 外部通道 */}
          {activeTab === "integrations" ? (
            <div className="flex flex-col gap-4">
            <h2 className="text-sm font-semibold text-foreground">IM 推送通道</h2>
            {(imQuery.data ?? []).length === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>暂无外部通道</EmptyTitle>
                  <EmptyDescription>
                    配置飞书、钉钉或 Telegram Webhook 以接收审批提醒与汇报通知。
                  </EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <Button variant="outline" onClick={() => setImDialogOpen(true)}>
                    添加通道
                  </Button>
                </EmptyContent>
              </Empty>
            ) : (
              <Frame>
                <FramePanel className="divide-y divide-border p-0">
                  {(imQuery.data ?? []).map((ch) => (
                    <div
                      key={ch.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                    >
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium text-foreground">{ch.name}</span>
                          <Badge size="sm" variant="outline">
                            {ch.kind}
                          </Badge>
                        </div>
                        <div className="truncate font-mono text-xs text-muted-foreground">
                          {ch.endpointUrl}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={async () => {
                            try {
                              await rpcCall("im.test", { id: ch.id });
                              showNotice("success", `通道「${ch.name}」测试消息已送达`);
                            } catch (err) {
                              showNotice(
                                "danger",
                                err instanceof Error ? err.message : String(err),
                              );
                            }
                          }}
                        >
                          测试发送
                        </Button>
                        <AlertDialog>
                          <AlertDialogTrigger
                            render={
                              <Button variant="ghost" size="icon-xs" aria-label="删除通道" />
                            }
                          >
                            <Trash2 />
                          </AlertDialogTrigger>
                          <AlertDialogPopup>
                            <AlertDialogHeader>
                              <AlertDialogTitle>删除通道「{ch.name}」？</AlertDialogTitle>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                              <AlertDialogClose render={<Button variant="outline" />}>
                                取消
                              </AlertDialogClose>
                              <AlertDialogClose
                                render={
                                  <Button
                                    variant="destructive"
                                    onClick={async () => {
                                      await rpcCall("im.delete", { id: ch.id }, { mutate: true });
                                      await qc.invalidateQueries({ queryKey: qk.im() });
                                    }}
                                  />
                                }
                              >
                                删除
                              </AlertDialogClose>
                            </AlertDialogFooter>
                          </AlertDialogPopup>
                        </AlertDialog>
                      </div>
                    </div>
                  ))}
                </FramePanel>
              </Frame>
            )}
            </div>
          ) : null}

          {/* 5. 系统与数据主权导出 */}
          {activeTab === "system" ? (
            <div className="flex flex-col gap-4">
            <Card className="py-4">
              <CardHeader className="py-0">
                <CardTitle className="text-sm">运行时信息</CardTitle>
              </CardHeader>
              <CardPanel className="grid grid-cols-1 gap-3 pt-2 text-sm sm:grid-cols-3">
                <div>
                  <div className="text-xs text-muted-foreground">运行时</div>
                  <div className="font-mono text-xs text-foreground">
                    {settingsQuery.data?.runtime ?? "bun-daemon"}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-muted-foreground">版本</div>
                  <div className="font-mono text-xs text-foreground">
                    {settingsQuery.data?.version ?? "3.4"}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-muted-foreground">默认模型</div>
                  <div className="truncate font-mono text-xs text-foreground">
                    {settingsQuery.data?.defaultModel ?? "-"}
                  </div>
                </div>
              </CardPanel>
            </Card>

            <Card className="py-4">
              <CardHeader className="py-0">
                <CardTitle className="text-sm">数据主权一键导出</CardTitle>
                <CardDescription className="text-xs">
                  导出全部纯 Markdown 文档树、任务与执行 Trace 账本，随时零锁定迁移或备份。
                </CardDescription>
              </CardHeader>
              <CardFooter className="flex-wrap gap-2 pt-3 pb-0">
                <Button
                  size="sm"
                  render={<a href={buildExportUrl("tar.gz")} download />}
                >
                  <Download />
                  <span>导出 Markdown + JSON (.tar.gz)</span>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  render={<a href={buildExportUrl("json")} download />}
                >
                  <Download />
                  <span>导出 JSON 快照</span>
                </Button>
              </CardFooter>
            </Card>
            </div>
          ) : null}
        </div>
      </div>

      {/* 新建定时日程 */}
      <Dialog open={schedDialogOpen} onOpenChange={setSchedDialogOpen}>
        <DialogPopup className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>新建定时日程</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <form
              id="create-schedule-form"
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                createScheduleMutation.mutate();
              }}
            >
              <Field>
                <FieldLabel>日程名称 *</FieldLabel>
                <Input
                  value={schedTitle}
                  onChange={(e) => setSchedTitle(e.target.value)}
                  required
                />
              </Field>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field>
                  <FieldLabel>触发类型</FieldLabel>
                  <Select
                    items={SCHEDULE_KIND_ITEMS}
                    value={schedKind}
                    onValueChange={(v) => {
                      if (v) setSchedKind(v as ScheduleKind);
                    }}
                  >
                    <SelectTrigger aria-label="触发类型">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {SCHEDULE_KIND_ITEMS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>
                <Field>
                  <FieldLabel>表达式 *</FieldLabel>
                  <Input
                    value={schedExpr}
                    onChange={(e) => setSchedExpr(e.target.value)}
                    className="font-mono"
                  />
                  <FieldDescription>如 1h、30m 或 0 9 * * *</FieldDescription>
                </Field>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field>
                  <FieldLabel>归属项目</FieldLabel>
                  <Select
                    items={projectItems}
                    value={schedProjectId}
                    onValueChange={(v) => {
                      if (v) setSchedProjectId(v);
                    }}
                  >
                    <SelectTrigger aria-label="归属项目">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {projectItems.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>
                <Field>
                  <FieldLabel>唤醒角色</FieldLabel>
                  <Select
                    items={roleItems}
                    value={schedRoleId}
                    onValueChange={(v) => {
                      if (v) setSchedRoleId(v);
                    }}
                  >
                    <SelectTrigger aria-label="唤醒角色">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {roleItems.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>
              </div>
              <Field>
                <FieldLabel>唤醒指令 *</FieldLabel>
                <Textarea
                  aria-label="唤醒指令"
                  value={schedPrompt}
                  onChange={(e) => setSchedPrompt(e.target.value)}
                  rows={3}
                  placeholder="到期后要提醒或执行什么？"
                />
              </Field>
            </form>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>取消</DialogClose>
            <Button
              type="submit"
              form="create-schedule-form"
              loading={createScheduleMutation.isPending}
            >
              创建日程
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      {/* 新增模型供应商 */}
      <Dialog open={llmDialogOpen} onOpenChange={setLlmDialogOpen}>
        <DialogPopup className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>添加模型供应商</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <form
              id="create-llm-form"
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                saveLlmMutation.mutate();
              }}
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field>
                  <FieldLabel>供应商名称 *</FieldLabel>
                  <Input
                    value={llmName}
                    onChange={(e) => setLlmName(e.target.value)}
                    required
                  />
                </Field>
                <Field>
                  <FieldLabel>协议类型</FieldLabel>
                  <Select
                    items={PROTOCOL_ITEMS}
                    value={llmProtocol}
                    onValueChange={(v) => {
                      if (v) setLlmProtocol(v as LlmApiProtocol);
                    }}
                  >
                    <SelectTrigger aria-label="协议类型">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {PROTOCOL_ITEMS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>
              </div>
              <Field>
                <FieldLabel>Base URL *</FieldLabel>
                <Input
                  value={llmBaseUrl}
                  onChange={(e) => setLlmBaseUrl(e.target.value)}
                  className="font-mono"
                />
              </Field>
              <Field>
                <FieldLabel>模型列表（逗号分隔）*</FieldLabel>
                <Input
                  value={llmModels}
                  onChange={(e) => setLlmModels(e.target.value)}
                  className="font-mono"
                />
              </Field>
              <Field>
                <FieldLabel>API Key</FieldLabel>
                <SecretInput
                  aria-label="API Key"
                  value={llmApiKey}
                  onChange={(e) => setLlmApiKey(e.target.value)}
                  showLabel="显示密钥"
                  hideLabel="隐藏密钥"
                />
              </Field>
              <div className="flex items-center justify-between">
                <span className="text-sm text-muted-foreground">设为默认供应商</span>
                <Switch checked={llmDefault} onCheckedChange={setLlmDefault} />
              </div>
            </form>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>取消</DialogClose>
            <Button type="submit" form="create-llm-form" loading={saveLlmMutation.isPending}>
              保存
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      {/* 新增 IM 通道 */}
      <Dialog open={imDialogOpen} onOpenChange={setImDialogOpen}>
        <DialogPopup className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>添加外部推送通道</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <form
              id="create-im-form"
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                saveImMutation.mutate();
              }}
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field>
                  <FieldLabel>通道名称 *</FieldLabel>
                  <Input
                    value={imName}
                    onChange={(e) => setImName(e.target.value)}
                    required
                  />
                </Field>
                <Field>
                  <FieldLabel>通道类型</FieldLabel>
                  <Select
                    items={IM_KIND_ITEMS}
                    value={imKind}
                    onValueChange={(v) => {
                      if (v) setImKind(v as ImChannelKind);
                    }}
                  >
                    <SelectTrigger aria-label="通道类型">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {IM_KIND_ITEMS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>
              </div>
              <Field>
                <FieldLabel>Webhook URL *</FieldLabel>
                <Input
                  value={imUrl}
                  onChange={(e) => setImUrl(e.target.value)}
                  placeholder="https://..."
                  className="font-mono"
                />
              </Field>
              <Field>
                <FieldLabel>签名密钥</FieldLabel>
                <SecretInput
                  aria-label="签名密钥"
                  value={imSecret}
                  onChange={(e) => setImSecret(e.target.value)}
                  showLabel="显示密钥"
                  hideLabel="隐藏密钥"
                />
              </Field>
            </form>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>取消</DialogClose>
            <Button type="submit" form="create-im-form" loading={saveImMutation.isPending}>
              保存
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
