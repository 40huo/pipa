// Studio 配置工作台（/studio/$tab · 5 大分区：agents / automations / models / integrations / system）
// 核心亮点：
// - 去个人化：automations 分区内置「汇报与自动化模板库（Presets）」卡片一键按需安装
// - 全量采用 UIArc 组件（Select / Combobox / FormField / PasswordField / Switch / ActionButton / ConfirmPopover），零原生 <select>
import type {
  ImChannelKind,
  LlmApiProtocol,
  LlmProbeResult,
  LlmProviderUpsertInput,
  ScheduleKind,
} from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  Check,
  Download,
  Play,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { AgentsStudioPanel } from "../components/studio/AgentsStudioPanel.tsx";
import { ActionButton } from "../components/arc/action-button/action-button.tsx";
import { Alert } from "../components/arc/alert/alert.tsx";
import { Badge } from "../components/arc/badge/badge.tsx";
import { Button } from "../components/arc/button/button.tsx";
import { ConfirmPopover } from "../components/arc/confirm-popover/confirm-popover.tsx";
import { Dialog, DialogContent } from "../components/arc/dialog/dialog.tsx";
import { EmptyState } from "../components/arc/empty-state/empty-state.tsx";
import { FormField } from "../components/arc/form-field/form-field.tsx";
import { Input } from "../components/arc/input/input.tsx";
import { PasswordField } from "../components/arc/password-field/password-field.tsx";
import { Select } from "../components/arc/select/select.tsx";
import { Skeleton } from "../components/arc/skeleton/skeleton.tsx";
import { StatusDot } from "../components/arc/status-dot/status-dot.tsx";
import { Switch } from "../components/arc/switch/switch.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/arc/tabs/tabs.tsx";
import { Textarea } from "../components/arc/textarea/textarea.tsx";
import { formatDateTime } from "../lib/format.ts";
import { api, qk, v34Rpc } from "../lib/query.ts";
import { buildExportUrl, rpcCall } from "../lib/rpc.ts";

export type StudioTab = "agents" | "automations" | "models" | "integrations" | "system";

const PRESET_DESCRIPTIONS: Record<string, string> = {
  cascade: "内置双周包 → 季度报 → 年度总结三级级联汇总链，逐级锁版引用。",
  weekly: "每周生成一次工作周报，自动聚合本周执行记录与交付物。",
  daily: "每日定时汇总当日进展、待审成果与次日关注点。",
  custom: "插入一个停用的单周期模板草稿，方便按自定义规则修改。",
};

const PROTOCOL_OPTIONS = [
  { value: "openai-completions", label: "OpenAI 兼容" },
  { value: "anthropic-messages", label: "Anthropic Messages" },
  { value: "google-generative-ai", label: "Google Gemini" },
  { value: "openai-responses", label: "OpenAI Responses" },
];

const IM_KIND_OPTIONS = [
  { value: "feishu", label: "飞书" },
  { value: "dingtalk", label: "钉钉" },
  { value: "telegram", label: "Telegram" },
  { value: "webhook", label: "通用 Webhook" },
];

export function StudioPage({ activeTab }: { activeTab: StudioTab }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [notice, setNotice] = useState<{ tone: "success" | "info" | "danger"; msg: string } | null>(
    null,
  );

  // 查询
  const rolesQuery = useQuery({ queryKey: qk.roles(), queryFn: api.roles });
  const projectsQuery = useQuery({ queryKey: qk.projects(), queryFn: api.projects });
  const cadencesQuery = useQuery({ queryKey: qk.cadences(), queryFn: api.cadences });
  const presetsQuery = useQuery({ queryKey: qk.cadencePresets(), queryFn: api.cadencePresets });
  const schedulesQuery = useQuery({ queryKey: qk.schedules(), queryFn: api.schedules });
  const llmQuery = useQuery({ queryKey: qk.llm(), queryFn: api.llm });
  const runtimesQuery = useQuery({ queryKey: qk.runtimes(), queryFn: api.runtimes });
  const imQuery = useQuery({ queryKey: qk.im(), queryFn: api.im });
  const settingsQuery = useQuery({ queryKey: qk.settings(), queryFn: api.settings });

  const showNotice = (tone: "success" | "info" | "danger", msg: string) => {
    setNotice({ tone, msg });
    window.setTimeout(() => setNotice(null), 5000);
  };

  // === Automations: 新增定时日程 ===
  const [schedDialogOpen, setSchedDialogOpen] = useState(false);
  const [schedTitle, setSchedTitle] = useState("");
  const [schedKind, setSchedKind] = useState<ScheduleKind>("every");
  const [schedExpr, setSchedExpr] = useState("1h");
  const [schedProjectId, setSchedProjectId] = useState("personal-ops");
  const [schedRoleId, setSchedRoleId] = useState("concierge");
  const [schedPrompt, setSchedPrompt] = useState("");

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

  // === Models: 新增供应商 ===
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

  // === Integrations: 新增 IM 通道 ===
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
    <div className="h-full overflow-y-auto pipa-scroll-thin">
      <div className="mx-auto max-w-[1120px] space-y-5 px-4 py-6 sm:px-7">
        <div className="space-y-0.5">
          <h1 className="font-[var(--font-display)] text-xl font-medium text-[var(--foreground)]">
            工作台
          </h1>
          <p className="text-sm text-[var(--text-secondary)]">
            管理角色阵容、自动化与汇报模板、模型节点、外部通道与数据主权导出
          </p>
        </div>

        {notice ? (
          <Alert tone={notice.tone} title={notice.msg} />
        ) : null}

        <Tabs
          value={activeTab}
          onValueChange={(val) =>
            void navigate({ to: "/studio/$tab", params: { tab: val as StudioTab } })
          }
          className="space-y-5"
        >
          <div className="overflow-x-auto">
            <TabsList>
              <TabsTrigger value="agents">角色与能力</TabsTrigger>
              <TabsTrigger value="automations">自动化与汇报模板</TabsTrigger>
              <TabsTrigger value="models">模型与节点</TabsTrigger>
              <TabsTrigger value="integrations">外部通道</TabsTrigger>
              <TabsTrigger value="system">系统与导出</TabsTrigger>
            </TabsList>
          </div>

          {/* 1. 角色、Skills、MCP 与开源包 */}
          <TabsContent value="agents" className="m-0">
            <AgentsStudioPanel
              roles={rolesQuery.data ?? []}
              onRolesChanged={async () => {
                await qc.invalidateQueries({ queryKey: qk.roles() });
              }}
              onNotice={showNotice}
            />
          </TabsContent>

          {/* 2. 自动化与汇报模板库（去个人化 Presets） */}
          <TabsContent value="automations" className="m-0 space-y-8">
            <section className="space-y-3">
              <div className="space-y-0.5">
                <h2 className="text-base font-medium text-[var(--foreground)]">
                  汇报与自动化模板库（Presets）
                </h2>
                <p className="text-sm text-[var(--text-secondary)]">
                  默认工作区不预置任何强绑定个人汇报链，按需一键启用模板即可在 Docs 中激活汇报档案
                </p>
              </div>

              {presetsQuery.isLoading ? (
                <Skeleton lines={3} />
              ) : (
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  {(presetsQuery.data ?? []).map((preset) => {
                    const alreadyInstalled =
                      preset.cadences.length > 0 &&
                      preset.cadences.every(
                        (c) => (c.id && installedCadenceIds.has(c.id)) || installedSlugs.has(c.slug),
                      );
                    return (
                      <div
                        key={preset.id}
                        className="flex flex-col justify-between gap-4 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5"
                      >
                        <div className="space-y-2">
                          <div className="flex items-center justify-between gap-2">
                            <h3 className="text-sm font-medium text-[var(--foreground)]">
                              {preset.name}
                            </h3>
                            {alreadyInstalled ? (
                              <Badge size="sm" tone="success">
                                <span className="inline-flex items-center gap-1">
                                  <Check className="h-3 w-3" />
                                  已启用
                                </span>
                              </Badge>
                            ) : null}
                          </div>
                          <p className="text-xs text-[var(--text-secondary)]">
                            {PRESET_DESCRIPTIONS[preset.id] ?? "按需安装并自定义汇报周期。"}
                          </p>
                          <div className="flex flex-wrap gap-1.5 pt-1">
                            {preset.cadences.map((c) => (
                              <Badge key={c.slug} size="sm" tone="neutral">
                                {c.name}
                              </Badge>
                            ))}
                          </div>
                        </div>
                        <div className="flex justify-end">
                          <ActionButton
                            label={alreadyInstalled ? "重新补齐缺项" : "启用模板"}
                            pendingLabel="启用中…"
                            successLabel="已启用"
                            onAction={async () => {
                              await v34Rpc(
                                "cadences.presets.install",
                                { presetId: preset.id },
                                { mutate: true },
                              );
                              await qc.invalidateQueries({ queryKey: qk.cadences() });
                              showNotice("success", `已启用模板「${preset.name}」`);
                            }}
                            onActionError={(err) =>
                              showNotice("danger", err instanceof Error ? err.message : String(err))
                            }
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* 已启用的汇报周期 */}
            <section className="space-y-3">
              <h2 className="text-base font-medium text-[var(--foreground)]">
                已启用的汇报周期（<span className="pipa-num">{(cadencesQuery.data ?? []).length}</span>）
              </h2>
              {(cadencesQuery.data ?? []).length === 0 ? (
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-muted)] px-4 py-6 text-center text-xs text-[var(--text-muted)]">
                  当前未启用任何汇报周期。可从上方模板库按需安装。
                </div>
              ) : (
                <div className="divide-y divide-[var(--border-subtle)] rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
                  {(cadencesQuery.data ?? []).map((cad) => (
                    <div
                      key={cad.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium text-[var(--foreground)]">
                            {cad.name}
                          </span>
                          <Badge size="sm" tone={cad.enabled ? "success" : "neutral"}>
                            {cad.enabled ? "启用" : "停用"}
                          </Badge>
                        </div>
                        <div className="pipa-mono text-xs text-[var(--text-muted)]">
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
                          variant="secondary"
                          size="sm"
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
                        <ConfirmPopover
                          title={`删除汇报周期「${cad.name}」？`}
                          description="已生成的历史汇报文档不会被删除。"
                          confirmLabel="删除"
                          tone="danger"
                          onConfirm={async () => {
                            await rpcCall(
                              "cadences.delete",
                              { id: cad.id, actor: "human" },
                              { mutate: true },
                            );
                            await qc.invalidateQueries({ queryKey: qk.cadences() });
                          }}
                        >
                          <Button variant="ghost" size="sm" iconOnly aria-label="删除周期">
                            <Trash2 className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                          </Button>
                        </ConfirmPopover>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* 定时日程 */}
            <section className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-base font-medium text-[var(--foreground)]">定时日程</h2>
                <Button variant="secondary" size="sm" onClick={() => setSchedDialogOpen(true)}>
                  <Plus className="h-3.5 w-3.5" />
                  <span>新建日程</span>
                </Button>
              </div>
              {(schedulesQuery.data ?? []).length === 0 ? (
                <EmptyState
                  title="暂无定时日程"
                  description="创建周期或 Cron 唤醒任务，自动唤醒总管家或指定 Worker。"
                  action={
                    <Button variant="secondary" onClick={() => setSchedDialogOpen(true)}>
                      新建日程
                    </Button>
                  }
                />
              ) : (
                <div className="divide-y divide-[var(--border-subtle)] rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
                  {(schedulesQuery.data ?? []).map((sc) => (
                    <div
                      key={sc.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium text-[var(--foreground)]">
                            {sc.title}
                          </span>
                          <Badge size="sm" tone={sc.status === "active" ? "success" : "neutral"}>
                            {sc.status === "active" ? "运行中" : "已暂停"}
                          </Badge>
                        </div>
                        <div className="pipa-mono text-xs text-[var(--text-muted)]">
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
                          variant="secondary"
                          size="sm"
                          onClick={async () => {
                            await rpcCall("schedules.runNow", {
                              projectId: sc.target.startsWith("project:")
                                ? sc.target.slice(8)
                                : "personal-ops",
                            });
                            showNotice("success", `已触发日程「${sc.title}」`);
                          }}
                        >
                          <Play className="h-3.5 w-3.5" />
                          <span>立即运行</span>
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </TabsContent>

          {/* 3. 模型与节点 */}
          <TabsContent value="models" className="m-0 space-y-6">
            <section className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-base font-medium text-[var(--foreground)]">LLM 供应商</h2>
                <Button variant="primary" size="sm" onClick={() => setLlmDialogOpen(true)}>
                  <Plus className="h-3.5 w-3.5" />
                  <span>添加供应商</span>
                </Button>
              </div>
              {llmQuery.isLoading ? (
                <Skeleton lines={3} />
              ) : (llmQuery.data?.providers ?? []).length === 0 ? (
                <EmptyState
                  title="尚未配置模型供应商"
                  description="添加 OpenAI 兼容、Anthropic 或 Gemini 端点后即可驱动总管家与 Worker。"
                  action={
                    <Button variant="primary" onClick={() => setLlmDialogOpen(true)}>
                      添加供应商
                    </Button>
                  }
                />
              ) : (
                <div className="divide-y divide-[var(--border-subtle)] rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
                  {(llmQuery.data?.providers ?? []).map((p) => {
                    const isDefault = llmQuery.data?.activeProviderId === p.id;
                    return (
                      <div
                        key={p.id}
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-medium text-[var(--foreground)]">
                              {p.name}
                            </span>
                            {isDefault ? (
                              <Badge size="sm" tone="info">
                                默认
                              </Badge>
                            ) : null}
                            <Badge size="sm" tone="neutral">
                              {p.protocol}
                            </Badge>
                          </div>
                          <div className="pipa-mono truncate text-xs text-[var(--text-muted)]">
                            {p.baseUrl} · {p.defaultModel} · Key: {p.apiKeyHint || "未设置"}
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <ActionButton
                            label="探测"
                            pendingLabel="探测中…"
                            successLabel="连通"
                            onAction={async () => {
                              const res = await rpcCall<LlmProbeResult>("llm.test", {
                                id: p.id,
                                protocol: p.protocol,
                                baseUrl: p.baseUrl,
                                model: p.defaultModel,
                              });
                              if (!res.ok) throw new Error(res.message);
                              showNotice("success", `「${p.name}」连通正常（${res.latencyMs}ms）`);
                            }}
                            onActionError={(err) =>
                              showNotice("danger", err instanceof Error ? err.message : String(err))
                            }
                          />
                          {!isDefault ? (
                            <Button
                              variant="secondary"
                              size="sm"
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
                          <ConfirmPopover
                            title={`删除供应商「${p.name}」？`}
                            confirmLabel="删除"
                            tone="danger"
                            onConfirm={async () => {
                              await rpcCall("llm.delete", { id: p.id }, { mutate: true });
                              await qc.invalidateQueries({ queryKey: qk.llm() });
                            }}
                          >
                            <Button variant="ghost" size="sm" iconOnly aria-label="删除供应商">
                              <Trash2 className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                            </Button>
                          </ConfirmPopover>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-base font-medium text-[var(--foreground)]">Runtime 执行节点</h2>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void qc.invalidateQueries({ queryKey: qk.runtimes() })}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>刷新健康态</span>
                </Button>
              </div>
              <div className="divide-y divide-[var(--border-subtle)] rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
                {(runtimesQuery.data ?? []).map((rt) => (
                  <div
                    key={rt.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                  >
                    <div className="flex items-center gap-3">
                      <StatusDot
                        status={rt.ok ? "online" : "offline"}
                        showLabel={false}
                        size="sm"
                      />
                      <div>
                        <div className="text-sm font-medium text-[var(--foreground)]">{rt.id}</div>
                        <div className="text-xs text-[var(--text-muted)]">
                          {rt.kind}
                          {rt.detail ? ` · ${rt.detail}` : ""}
                        </div>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {rt.capabilities.streaming ? <Badge size="sm">流式</Badge> : null}
                      {rt.capabilities.durablePause ? <Badge size="sm">可暂停</Badge> : null}
                      {rt.capabilities.supportsMcpAttach ? <Badge size="sm">MCP</Badge> : null}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          </TabsContent>

          {/* 4. 外部通道 */}
          <TabsContent value="integrations" className="m-0 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-base font-medium text-[var(--foreground)]">IM 推送通道</h2>
              <Button variant="primary" size="sm" onClick={() => setImDialogOpen(true)}>
                <Plus className="h-3.5 w-3.5" />
                <span>添加通道</span>
              </Button>
            </div>
            {(imQuery.data ?? []).length === 0 ? (
              <EmptyState
                title="暂无外部通道"
                description="配置飞书、钉钉或 Telegram Webhook 以接收审批提醒与汇报通知。"
                action={
                  <Button variant="secondary" onClick={() => setImDialogOpen(true)}>
                    添加通道
                  </Button>
                }
              />
            ) : (
              <div className="divide-y divide-[var(--border-subtle)] rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
                {(imQuery.data ?? []).map((ch) => (
                  <div
                    key={ch.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-medium text-[var(--foreground)]">
                          {ch.name}
                        </span>
                        <Badge size="sm" tone="neutral">
                          {ch.kind}
                        </Badge>
                      </div>
                      <div className="pipa-mono truncate text-xs text-[var(--text-muted)]">
                        {ch.endpointUrl}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <ActionButton
                        label="测试发送"
                        pendingLabel="发送中…"
                        successLabel="已送达"
                        onAction={async () => {
                          await rpcCall("im.test", { id: ch.id });
                          showNotice("success", `通道「${ch.name}」测试消息已送达`);
                        }}
                        onActionError={(err) =>
                          showNotice("danger", err instanceof Error ? err.message : String(err))
                        }
                      />
                      <ConfirmPopover
                        title={`删除通道「${ch.name}」？`}
                        confirmLabel="删除"
                        tone="danger"
                        onConfirm={async () => {
                          await rpcCall("im.delete", { id: ch.id }, { mutate: true });
                          await qc.invalidateQueries({ queryKey: qk.im() });
                        }}
                      >
                        <Button variant="ghost" size="sm" iconOnly aria-label="删除通道">
                          <Trash2 className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                        </Button>
                      </ConfirmPopover>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </TabsContent>

          {/* 5. 系统与数据主权导出 */}
          <TabsContent value="system" className="m-0 space-y-4">
            <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3">
              <h2 className="text-base font-medium text-[var(--foreground)]">运行时信息</h2>
              <div className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-3">
                <div>
                  <div className="text-xs text-[var(--text-muted)]">运行时</div>
                  <div className="pipa-mono">{settingsQuery.data?.runtime ?? "bun-daemon"}</div>
                </div>
                <div>
                  <div className="text-xs text-[var(--text-muted)]">版本</div>
                  <div className="pipa-mono">{settingsQuery.data?.version ?? "3.4"}</div>
                </div>
                <div>
                  <div className="text-xs text-[var(--text-muted)]">默认模型</div>
                  <div className="pipa-mono truncate">
                    {settingsQuery.data?.defaultModel ?? "-"}
                  </div>
                </div>
              </div>
            </div>

            <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3">
              <h2 className="text-base font-medium text-[var(--foreground)]">数据主权一键导出</h2>
              <p className="text-sm text-[var(--text-secondary)]">
                导出你的全部纯 Markdown 文档树、任务与执行 Trace 账本，随时零锁定迁移或备份。
              </p>
              <div className="flex flex-wrap gap-2">
                <a href={buildExportUrl("tar.gz")} download className="no-underline">
                  <Button variant="primary" size="sm">
                    <Download className="h-3.5 w-3.5" />
                    <span>导出 Markdown + JSON (.tar.gz)</span>
                  </Button>
                </a>
                <a href={buildExportUrl("json")} download className="no-underline">
                  <Button variant="secondary" size="sm">
                    <Download className="h-3.5 w-3.5" />
                    <span>导出 JSON 快照</span>
                  </Button>
                </a>
              </div>
            </div>
          </TabsContent>
        </Tabs>
      </div>

      {/* 新建定时日程 */}
      <Dialog open={schedDialogOpen} onOpenChange={setSchedDialogOpen}>
        <DialogContent title="新建定时日程">
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              createScheduleMutation.mutate();
            }}
          >
            <FormField label="日程名称" required>
              <Input label="" value={schedTitle} onChange={(e) => setSchedTitle(e.target.value)} required />
            </FormField>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <FormField label="触发类型">
                <Select
                  label=""
                  aria-label="触发类型"
                  value={schedKind}
                  onValueChange={(v) => setSchedKind(v as ScheduleKind)}
                  options={[
                    { value: "every", label: "固定间隔 (every)" },
                    { value: "cron", label: "Cron 表达式" },
                    { value: "at", label: "指定时间 (at)" },
                    { value: "idle", label: "闲时触发 (idle)" },
                  ]}
                />
              </FormField>
              <FormField label="表达式" required hint="如 1h、30m 或 0 9 * * *">
                <Input
                  label=""
                  value={schedExpr}
                  onChange={(e) => setSchedExpr(e.target.value)}
                  className="pipa-mono"
                />
              </FormField>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <FormField label="归属项目">
                <Select
                  label=""
                  aria-label="归属项目"
                  value={schedProjectId}
                  onValueChange={setSchedProjectId}
                  options={(projectsQuery.data ?? []).map((p) => ({ value: p.id, label: p.title }))}
                />
              </FormField>
              <FormField label="唤醒角色">
                <Select
                  label=""
                  aria-label="唤醒角色"
                  value={schedRoleId}
                  onValueChange={setSchedRoleId}
                  options={[
                    { value: "concierge", label: "总管家（默认）" },
                    ...(rolesQuery.data ?? [])
                      .filter((r) => r.kind !== "concierge")
                      .map((r) => ({ value: r.id, label: r.name })),
                  ]}
                />
              </FormField>
            </div>
            <FormField label="唤醒指令" required>
              <Textarea
                label=""
                aria-label="唤醒指令"
                value={schedPrompt}
                onChange={(e) => setSchedPrompt(e.target.value)}
                rows={3}
                placeholder="到期后要提醒或执行什么？"
              />
            </FormField>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => setSchedDialogOpen(false)}>
                取消
              </Button>
              <Button type="submit" variant="primary" loading={createScheduleMutation.isPending}>
                创建日程
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* 新增模型供应商 */}
      <Dialog open={llmDialogOpen} onOpenChange={setLlmDialogOpen}>
        <DialogContent title="添加模型供应商">
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              saveLlmMutation.mutate();
            }}
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <FormField label="供应商名称" required>
                <Input label="" value={llmName} onChange={(e) => setLlmName(e.target.value)} required />
              </FormField>
              <FormField label="协议类型">
                <Select
                  label=""
                  aria-label="协议类型"
                  value={llmProtocol}
                  onValueChange={(v) => setLlmProtocol(v as LlmApiProtocol)}
                  options={PROTOCOL_OPTIONS}
                />
              </FormField>
            </div>
            <FormField label="Base URL" required>
              <Input
                label=""
                value={llmBaseUrl}
                onChange={(e) => setLlmBaseUrl(e.target.value)}
                className="pipa-mono"
              />
            </FormField>
            <FormField label="模型列表（逗号分隔）" required>
              <Input
                label=""
                value={llmModels}
                onChange={(e) => setLlmModels(e.target.value)}
                className="pipa-mono"
              />
            </FormField>
            <FormField label="API Key" optional>
              <PasswordField
                label=""
                aria-label="API Key"
                value={llmApiKey}
                onChange={(e) => setLlmApiKey(e.target.value)}
                messages={{ showPassword: "显示密钥", hidePassword: "隐藏密钥" }}
              />
            </FormField>
            <div className="flex items-center justify-between">
              <span className="text-sm text-[var(--text-secondary)]">设为默认供应商</span>
              <Switch checked={llmDefault} onCheckedChange={setLlmDefault} />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => setLlmDialogOpen(false)}>
                取消
              </Button>
              <Button type="submit" variant="primary" loading={saveLlmMutation.isPending}>
                保存
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* 新增 IM 通道 */}
      <Dialog open={imDialogOpen} onOpenChange={setImDialogOpen}>
        <DialogContent title="添加外部推送通道">
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              saveImMutation.mutate();
            }}
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <FormField label="通道名称" required>
                <Input label="" value={imName} onChange={(e) => setImName(e.target.value)} required />
              </FormField>
              <FormField label="通道类型">
                <Select
                  label=""
                  aria-label="通道类型"
                  value={imKind}
                  onValueChange={(v) => setImKind(v as ImChannelKind)}
                  options={IM_KIND_OPTIONS}
                />
              </FormField>
            </div>
            <FormField label="Webhook URL" required>
              <Input
                label=""
                value={imUrl}
                onChange={(e) => setImUrl(e.target.value)}
                placeholder="https://..."
                className="pipa-mono"
              />
            </FormField>
            <FormField label="签名密钥" optional>
              <PasswordField
                label=""
                aria-label="签名密钥"
                value={imSecret}
                onChange={(e) => setImSecret(e.target.value)}
                messages={{ showPassword: "显示密钥", hidePassword: "隐藏密钥" }}
              />
            </FormField>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => setImDialogOpen(false)}>
                取消
              </Button>
              <Button type="submit" variant="primary" loading={saveImMutation.isPending}>
                保存
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
