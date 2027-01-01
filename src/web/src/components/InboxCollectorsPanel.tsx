// Inbox 定时采集器与外部入站源配置面板（供 Inbox 抽屉与 /studio/automations 复用）
import type { AgentRole, CollectorInput, InboxCollector, InboxSource, Project } from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Clock,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  Webhook,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog.tsx";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty.tsx";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field.tsx";
import { Frame, FramePanel } from "@/components/ui/frame.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { toastManager } from "@/components/ui/toast.tsx";
import { formatDateTime } from "../lib/format.ts";
import { api, qk } from "../lib/query.ts";
import { rpcCall } from "../lib/rpc.ts";
import { INBOX_SOURCE_LABEL } from "../lib/workflows-view.ts";
import { CodeBlock } from "./CodeBlock.tsx";
import { CopyButton } from "./CopyButton.tsx";
import { SecretInput } from "./SecretInput.tsx";

const COLLECTOR_KIND_ITEMS: Array<{ value: Exclude<InboxSource, "manual">; label: string }> = [
  { value: "scheduled_agent", label: "定时 Agent 采集" },
  { value: "webhook", label: "Webhook 入站" },
  { value: "im_channel", label: "IM 通道入站" },
  { value: "email", label: "邮件入站" },
];

function generateRandomToken(): string {
  const bytes = new Uint8Array(24);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `pipa_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 16)}`;
}

function CollectorCurlSnippet({ collectorId }: { collectorId: string }) {
  const [open, setOpen] = useState(false);
  const origin = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:7420";
  const curlCmd = [
    `curl -X POST "${origin}/api/inbox/ingest/${collectorId}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -H "X-Inbox-Token: <你的独立令牌>" \\`,
    `  -d '{`,
    `    "dedupe_key": "issue-123",`,
    `    "source_ref": "ISSUE-123",`,
    `    "title": "示例外部线索标题",`,
    `    "body_md": "问题详情与复现步骤",`,
    `    "external_url": "https://issues.example.org/123",`,
    `    "suggested_priority": "high"`,
    `  }'`,
  ].join("\n");

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground">
        {open ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
        <span>查看 cURL 示例</span>
      </CollapsibleTrigger>
      <CollapsiblePanel className="pt-2">
        <CodeBlock code={curlCmd} language="bash" maxLines={14} />
      </CollapsiblePanel>
    </Collapsible>
  );
}

interface CollectorFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editing: InboxCollector | null;
  projects: Project[];
  roles: AgentRole[];
}

function CollectorFormDialog({
  open,
  onOpenChange,
  editing,
  projects,
  roles,
}: CollectorFormDialogProps) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<InboxSource>("scheduled_agent");
  const [targetProjectId, setTargetProjectId] = useState("__none__");
  const [scheduleExpr, setScheduleExpr] = useState("30 8 * * *");
  const [timezone, setTimezone] = useState("Asia/Shanghai");
  const [roleId, setRoleId] = useState("__default__");
  const [collectorPrompt, setCollectorPrompt] = useState("");
  const [webhookToken, setWebhookToken] = useState("");
  const [autoPromote, setAutoPromote] = useState(false);
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (editing) {
      setName(editing.name);
      setKind(editing.kind);
      setTargetProjectId(editing.targetProjectId ?? "__none__");
      setScheduleExpr(editing.scheduleExpr ?? "");
      setTimezone(editing.timezone || "Asia/Shanghai");
      setRoleId(editing.roleId ?? "__default__");
      setCollectorPrompt(editing.collectorPrompt ?? "");
      setWebhookToken("");
      setAutoPromote(editing.autoPromote);
      setEnabled(editing.enabled);
    } else {
      setName("");
      setKind("scheduled_agent");
      setTargetProjectId("__none__");
      setScheduleExpr("30 8 * * *");
      setTimezone("Asia/Shanghai");
      setRoleId("__default__");
      setCollectorPrompt("");
      setWebhookToken("");
      setAutoPromote(false);
      setEnabled(true);
    }
  }, [open, editing]);

  const projectItems = useMemo(
    () => [
      { value: "__none__", label: "不指定（由总管家归类）" },
      ...projects.map((p) => ({ value: p.id, label: p.title })),
    ],
    [projects],
  );

  const roleItems = useMemo(
    () => [
      { value: "__default__", label: "总管家（默认）" },
      ...roles
        .filter((r) => r.enabled && r.kind !== "concierge")
        .map((r) => ({ value: r.id, label: r.name })),
    ],
    [roles],
  );

  const isInbound = kind === "webhook" || kind === "im_channel" || kind === "email";

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (!name.trim()) throw new Error("请输入采集源名称");
      if (kind === "scheduled_agent" && !collectorPrompt.trim()) {
        throw new Error("定时采集源必须填写采集指令");
      }
      const payload: CollectorInput = {
        ...(editing ? { id: editing.id } : { kind }),
        name: name.trim(),
        enabled,
        autoPromote,
        targetProjectId: targetProjectId === "__none__" ? null : targetProjectId,
      };
      if (kind === "scheduled_agent") {
        payload.scheduleExpr = scheduleExpr.trim() || null;
        payload.timezone = timezone.trim() || "Asia/Shanghai";
        payload.roleId = roleId === "__default__" ? null : roleId;
        payload.collectorPrompt = collectorPrompt.trim();
      }
      if (isInbound && webhookToken.trim()) {
        payload.webhookToken = webhookToken.trim();
      }
      return rpcCall("inbox.collectors.upsert", payload, { mutate: true });
    },
    onSuccess: (saved) => {
      void qc.invalidateQueries({ queryKey: qk.inboxCollectors() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      toastManager.add({
        title: editing ? `已更新采集源「${saved.name}」` : `已创建采集源「${saved.name}」`,
        type: "success",
      });
      onOpenChange(false);
    },
    onError: (err) => setError(err instanceof Error ? err.message : String(err)),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{editing ? "编辑采集源" : "新建采集源"}</DialogTitle>
          <DialogDescription>
            配置定时 Agent 拉取或外部 Webhook/IM/邮件入站；所有外部条目均标记为不可信来源。
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="collector-form"
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              setError(null);
              saveMutation.mutate();
            }}
          >
            {error ? (
              <Alert variant="error">
                <AlertCircle />
                <AlertTitle>保存失败</AlertTitle>
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}

            <Field>
              <FieldLabel>名称 *</FieldLabel>
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：Jira 晨间缺陷拉取 / GitHub Issues Webhook"
                autoFocus
              />
            </Field>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel>采集类型</FieldLabel>
                <Select
                  items={COLLECTOR_KIND_ITEMS}
                  value={kind}
                  disabled={Boolean(editing)}
                  onValueChange={(v) => {
                    if (v) setKind(v as InboxSource);
                  }}
                >
                  <SelectTrigger aria-label="采集类型">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {COLLECTOR_KIND_ITEMS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                {editing ? (
                  <FieldDescription>已有采集源类型不可更改。</FieldDescription>
                ) : null}
              </Field>

              <Field>
                <FieldLabel>默认归属项目</FieldLabel>
                <Select
                  items={projectItems}
                  value={targetProjectId}
                  onValueChange={(v) => {
                    if (v) setTargetProjectId(v);
                  }}
                >
                  <SelectTrigger aria-label="默认归属项目">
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
            </div>

            {kind === "scheduled_agent" ? (
              <>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field>
                    <FieldLabel>五段 Cron（留空仅手动）</FieldLabel>
                    <Input
                      value={scheduleExpr}
                      onChange={(e) => setScheduleExpr(e.target.value)}
                      placeholder="30 8 * * *"
                      className="font-mono text-xs"
                    />
                  </Field>
                  <Field>
                    <FieldLabel>执行角色</FieldLabel>
                    <Select
                      items={roleItems}
                      value={roleId}
                      onValueChange={(v) => {
                        if (v) setRoleId(v);
                      }}
                    >
                      <SelectTrigger aria-label="执行角色">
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
                  <FieldLabel>采集指令 *</FieldLabel>
                  <Textarea
                    aria-label="采集指令"
                    value={collectorPrompt}
                    onChange={(e) => setCollectorPrompt(e.target.value)}
                    rows={3}
                    placeholder="说明如何调用 MCP / HTTP 拉取上游工单，并用 inbox_add_item 去重写入收件箱。"
                  />
                </Field>
              </>
            ) : null}

            {isInbound ? (
              <Field>
                <FieldLabel>入站独立令牌</FieldLabel>
                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <SecretInput
                      aria-label="入站独立令牌"
                      value={webhookToken}
                      onChange={(e) => setWebhookToken(e.target.value)}
                      placeholder={
                        editing?.hasWebhookToken ? "已配置令牌，留空则沿用原值" : "高熵随机令牌"
                      }
                      showLabel="显示令牌"
                      hideLabel="隐藏令牌"
                    />
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setWebhookToken(generateRandomToken())}
                  >
                    <RefreshCw />
                    <span>生成</span>
                  </Button>
                </div>
                <FieldDescription>
                  通过 Authorization: Bearer 或 X-Inbox-Token 传递，切勿放在 URL 参数中。
                </FieldDescription>
              </Field>
            ) : null}

            <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/35 p-3">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-sm font-medium text-foreground">自动直转任务派发</div>
                  <div className="text-xs text-muted-foreground">
                    关闭时默认沉淀进收件箱等待总管家规划与人工确认。
                  </div>
                </div>
                <Switch
                  checked={autoPromote}
                  aria-label="自动直转任务派发"
                  onCheckedChange={setAutoPromote}
                />
              </div>
              {autoPromote ? (
                <Alert variant="warning">
                  <AlertCircle />
                  <AlertDescription>
                    开启后采集到的条目将跳过今日规划草案，直接创建任务并触发主管派发，仅建议用于低风险、可信内部来源。
                  </AlertDescription>
                </Alert>
              ) : null}
            </div>
          </form>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" disabled={saveMutation.isPending} />}>
            取消
          </DialogClose>
          <Button type="submit" form="collector-form" loading={saveMutation.isPending}>
            {editing ? "保存变更" : "创建采集源"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

interface InboxCollectorsPanelProps {
  projects: Project[];
  roles: AgentRole[];
  hideCreateButton?: boolean;
  externalCreateOpen?: boolean;
  onExternalCreateOpenChange?: (open: boolean) => void;
}

export function InboxCollectorsPanel({
  projects,
  roles,
  hideCreateButton = false,
  externalCreateOpen,
  onExternalCreateOpenChange,
}: InboxCollectorsPanelProps) {
  const qc = useQueryClient();
  const [internalCreateOpen, setInternalCreateOpen] = useState(false);
  const [editing, setEditing] = useState<InboxCollector | null>(null);
  const [scheduleDraft, setScheduleDraft] = useState("");
  const [scheduleEnabled, setScheduleEnabled] = useState(false);

  const createOpen = externalCreateOpen ?? internalCreateOpen;
  const setCreateOpen = (next: boolean) => {
    if (onExternalCreateOpenChange) onExternalCreateOpenChange(next);
    setInternalCreateOpen(next);
    if (!next) setEditing(null);
  };

  const collectorsQuery = useQuery({
    queryKey: qk.inboxCollectors(),
    queryFn: api.inboxCollectors,
  });
  const scheduleQuery = useQuery({
    queryKey: qk.inboxSchedule(),
    queryFn: api.inboxSchedule,
  });

  useEffect(() => {
    if (!scheduleQuery.data) return;
    setScheduleEnabled(Boolean(scheduleQuery.data.scheduleExpr));
    setScheduleDraft(scheduleQuery.data.scheduleExpr ?? "0 9 * * *");
  }, [scheduleQuery.data]);

  const roleMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of roles) map.set(r.id, r.name);
    return map;
  }, [roles]);

  const scheduleMutation = useMutation({
    mutationFn: (expr: string | null) =>
      rpcCall(
        "inbox.plans.schedule.set",
        {
          scheduleExpr: expr,
          timezone: scheduleQuery.data?.timezone || "Asia/Shanghai",
        },
        { mutate: true },
      ),
    onSuccess: (saved) => {
      void qc.invalidateQueries({ queryKey: qk.inboxSchedule() });
      toastManager.add({
        title: saved.scheduleExpr ? `已更新每日规划定时：${saved.scheduleExpr}` : "已关闭每日自动规划",
        type: "success",
      });
    },
    onError: (err) =>
      toastManager.add({
        title: err instanceof Error ? err.message : String(err),
        type: "error",
      }),
  });

  const toggleMutation = useMutation({
    mutationFn: (input: { collector: InboxCollector; enabled: boolean }) =>
      rpcCall(
        "inbox.collectors.upsert",
        { id: input.collector.id, enabled: input.enabled },
        { mutate: true },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.inboxCollectors() });
      void qc.invalidateQueries({ queryKey: qk.now() });
    },
    onError: (err) =>
      toastManager.add({
        title: err instanceof Error ? err.message : String(err),
        type: "error",
      }),
  });

  const runNowMutation = useMutation({
    mutationFn: (id: string) => rpcCall("inbox.collectors.runNow", { id }, { mutate: true }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.inboxCollectors() });
      toastManager.add({
        title: "已加入采集队列",
        description: "采集结果将自动写入收件箱并实时刷新",
        type: "success",
      });
    },
    onError: (err) =>
      toastManager.add({
        title: err instanceof Error ? err.message : String(err),
        type: "error",
      }),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => rpcCall("inbox.collectors.delete", { id }, { mutate: true }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.inboxCollectors() });
      toastManager.add({ title: "已停用并隐藏该采集源", type: "info" });
    },
    onError: (err) =>
      toastManager.add({
        title: err instanceof Error ? err.message : String(err),
        type: "error",
      }),
  });

  const collectors = collectorsQuery.data ?? [];
  const origin = typeof window !== "undefined" ? window.location.origin : "";

  return (
    <div className="flex flex-col gap-4">
      {/* 每日自动规划定时条 */}
      <Frame>
        <FramePanel className="flex flex-col gap-2.5 px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <Clock className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="text-[13px] font-medium text-foreground">每日自动规划</span>
              {scheduleQuery.data?.nextRunAt ? (
                <Badge variant="secondary" size="sm" className="font-mono tabular-nums">
                  下次 {formatDateTime(scheduleQuery.data.nextRunAt)}
                </Badge>
              ) : null}
            </div>
            <Switch
              checked={scheduleEnabled}
              aria-label="开启每日自动规划"
              onCheckedChange={(checked) => {
                setScheduleEnabled(checked);
                if (!checked) {
                  scheduleMutation.mutate(null);
                } else {
                  const expr = scheduleDraft.trim() || "0 9 * * *";
                  setScheduleDraft(expr);
                  scheduleMutation.mutate(expr);
                }
              }}
            />
          </div>
          <p className="text-xs text-muted-foreground">
            定时唤醒总管家消化未处理线索并产出今日规划草案（不会自动越权派发任务）。
          </p>
          {scheduleEnabled ? (
            <div className="flex items-center gap-2">
              <Input
                size="sm"
                aria-label="自动规划 Cron 表达式"
                value={scheduleDraft}
                onChange={(e) => setScheduleDraft(e.target.value)}
                placeholder="0 9 * * *"
                className="max-w-44 font-mono text-xs"
              />
              <Button
                variant="outline"
                size="xs"
                loading={scheduleMutation.isPending}
                onClick={() => scheduleMutation.mutate(scheduleDraft.trim() || null)}
              >
                保存时间
              </Button>
              <span className="font-mono text-[11px] text-muted-foreground">
                {scheduleQuery.data?.timezone || "Asia/Shanghai"}
              </span>
            </div>
          ) : null}
        </FramePanel>
      </Frame>

      {/* 列表头 */}
      {!hideCreateButton ? (
        <div className="flex items-center justify-between gap-2">
          <div className="text-xs font-medium text-muted-foreground">
            已配置来源（<span className="font-mono tabular-nums">{collectors.length}</span>）
          </div>
          <Button
            variant="outline"
            size="xs"
            onClick={() => {
              setEditing(null);
              setCreateOpen(true);
            }}
          >
            <Plus />
            <span>新建采集源</span>
          </Button>
        </div>
      ) : null}

      {collectorsQuery.isLoading ? (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-20 w-full rounded-xl" />
          <Skeleton className="h-20 w-full rounded-xl" />
        </div>
      ) : collectors.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>暂无采集源</EmptyTitle>
            <EmptyDescription>
              创建定时 Agent 拉取或 Webhook 入站源，把外部工单与消息集中沉淀进收件箱。
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setEditing(null);
                setCreateOpen(true);
              }}
            >
              <Plus />
              <span>新建采集源</span>
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <Frame>
          <FramePanel className="divide-y divide-border p-0">
            {collectors.map((c) => {
              const isInbound =
                c.kind === "webhook" || c.kind === "im_channel" || c.kind === "email";
              const ingestPath = `/api/inbox/ingest/${c.id}`;
              const fullIngestUrl = origin ? `${origin}${ingestPath}` : ingestPath;

              return (
                <div key={c.id} className="flex flex-col gap-2 px-4 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      {isInbound ? (
                        <Webhook className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <Clock className="size-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span className="truncate text-[13px] font-medium text-foreground">
                        {c.name}
                      </span>
                      <Badge variant="outline" size="sm">
                        {INBOX_SOURCE_LABEL[c.kind]}
                      </Badge>
                      <Badge variant={c.autoPromote ? "warning" : "secondary"} size="sm">
                        {c.autoPromote ? "自动直转派发" : "进规划确认"}
                      </Badge>
                      {c.lastError ? (
                        <Badge variant="error" size="sm" title={c.lastError}>
                          最近异常
                        </Badge>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <Switch
                        checked={c.enabled}
                        aria-label={`启用采集源 ${c.name}`}
                        onCheckedChange={(checked) =>
                          toggleMutation.mutate({ collector: c, enabled: checked })
                        }
                      />
                      {c.kind === "scheduled_agent" && c.enabled ? (
                        <Button
                          variant="outline"
                          size="xs"
                          loading={runNowMutation.isPending && runNowMutation.variables === c.id}
                          onClick={() => runNowMutation.mutate(c.id)}
                        >
                          <Play />
                          <span>立即采集</span>
                        </Button>
                      ) : null}
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`编辑 ${c.name}`}
                        onClick={() => {
                          setEditing(c);
                          setCreateOpen(true);
                        }}
                      >
                        <Pencil />
                      </Button>
                      <AlertDialog>
                        <AlertDialogTrigger
                          render={
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              aria-label={`删除 ${c.name}`}
                            />
                          }
                        >
                          <Trash2 />
                        </AlertDialogTrigger>
                        <AlertDialogPopup>
                          <AlertDialogHeader>
                            <AlertDialogTitle>停用并移除采集源「{c.name}」？</AlertDialogTitle>
                            <AlertDialogDescription>
                              历史已收集的收件箱条目与关联任务会永久保留，不会丢失。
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
                                  onClick={() => deleteMutation.mutate(c.id)}
                                />
                              }
                            >
                              移除
                            </AlertDialogClose>
                          </AlertDialogFooter>
                        </AlertDialogPopup>
                      </AlertDialog>
                    </div>
                  </div>

                  {c.kind === "scheduled_agent" ? (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] tabular-nums text-muted-foreground">
                      <span>cron: {c.scheduleExpr || "仅手动"}</span>
                      <span>·</span>
                      <span>
                        角色：{c.roleId ? (roleMap.get(c.roleId) ?? c.roleId) : "总管家"}
                      </span>
                      <span>·</span>
                      <span>上次：{c.lastRunAt ? formatDateTime(c.lastRunAt) : "从未"}</span>
                      {c.nextRunAt ? (
                        <>
                          <span>·</span>
                          <span>下次：{formatDateTime(c.nextRunAt)}</span>
                        </>
                      ) : null}
                    </div>
                  ) : null}

                  {isInbound ? (
                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-center gap-1.5 rounded-md border border-border bg-code px-2.5 py-1">
                        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-code-foreground">
                          POST {ingestPath}
                        </span>
                        <Badge
                          variant={c.hasWebhookToken ? "success" : "warning"}
                          size="sm"
                        >
                          {c.hasWebhookToken ? "已设令牌" : "未设令牌"}
                        </Badge>
                        <CopyButton value={fullIngestUrl} label="复制入站地址" />
                      </div>
                      <CollectorCurlSnippet collectorId={c.id} />
                    </div>
                  ) : null}

                  {c.lastError ? (
                    <p className="text-xs text-destructive-foreground">{c.lastError}</p>
                  ) : null}
                </div>
              );
            })}
          </FramePanel>
        </Frame>
      )}

      <CollectorFormDialog
        open={createOpen}
        onOpenChange={(next) => {
          setCreateOpen(next);
          if (!next) setEditing(null);
        }}
        editing={editing}
        projects={projects}
        roles={roles}
      />
    </div>
  );
}
