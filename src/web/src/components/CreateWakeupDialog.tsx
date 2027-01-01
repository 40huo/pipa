// 通用条件与时间唤醒创建弹窗（Coss UI DialogPanel 内部滚动 + DialogFooter 固定不裁切）
import type {
  AgentRole,
  ConditionConfig,
  Project,
  Task,
  WakeupCondition,
  WakeupInput,
  WakeupKind,
  WakeupTarget,
} from "@pipa/protocol";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertCircle } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  Combobox,
  ComboboxChip,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@/components/ui/combobox.tsx";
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
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field.tsx";
import { Input } from "@/components/ui/input.tsx";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control.tsx";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { toastManager } from "@/components/ui/toast.tsx";
import { qk } from "../lib/query.ts";
import { rpcCall } from "../lib/rpc.ts";
import { buildOneShotPresetTs, toLocalDateTimeInputValue } from "../lib/workflows-view.ts";

interface CreateWakeupDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projects: Project[];
  roles: AgentRole[];
  tasks: Task[];
  defaultTargetKind?: WakeupTarget;
  defaultTargetId?: string;
  defaultKind?: WakeupKind;
  defaultConditionType?: WakeupCondition;
  defaultTaskId?: string;
  defaultParentTaskId?: string;
  availableWatchIds?: Array<{ id: string; label: string }>;
}

const TARGET_KIND_ITEMS: Array<{ value: WakeupTarget; label: string }> = [
  { value: "global_chat", label: "全局总管家 (global_chat)" },
  { value: "project_chat", label: "项目独立对话 (project_chat)" },
  { value: "task_lead", label: "任务主管 (task_lead)" },
  { value: "role", label: "指定角色 (role)" },
];

const CONDITION_TYPE_ITEMS: Array<{ value: Exclude<WakeupCondition, "until_task">; label: string }> = [
  { value: "until_tasks", label: "等待任务完成 (until_tasks)" },
  { value: "until_children_done", label: "等待子任务阶段结束 (until_children_done)" },
  { value: "until_url_watch", label: "外部 URL 监听 (until_url_watch)" },
];

const TARGET_STATE_ITEMS = [
  { value: "ready", label: "待审或完成 (ready)" },
  { value: "done", label: "已完成 (done)" },
  { value: "ended", label: "已终结含取消 (ended)" },
  { value: "blocked", label: "任意受阻 (blocked)" },
];

const EXPIRY_ITEMS = [
  { value: "12", label: "12 小时" },
  { value: "24", label: "24 小时" },
  { value: "48", label: "48 小时（推荐默认）" },
  { value: "72", label: "72 小时" },
  { value: "168", label: "7 天（上限 168h）" },
];

const STAGE_ITEMS = [
  { value: "__all__", label: "全部阶段" },
  { value: "1", label: "Stage 1" },
  { value: "2", label: "Stage 2" },
  { value: "3", label: "Stage 3" },
  { value: "4", label: "Stage 4" },
];

export function CreateWakeupDialog({
  open,
  onOpenChange,
  projects,
  roles,
  tasks,
  defaultTargetKind = "global_chat",
  defaultTargetId,
  defaultKind = "condition",
  defaultConditionType,
  defaultTaskId,
  defaultParentTaskId,
  availableWatchIds = [],
}: CreateWakeupDialogProps) {
  const qc = useQueryClient();
  const [title, setTitle] = useState("");
  const [targetKind, setTargetKind] = useState<WakeupTarget>(defaultTargetKind);
  const [targetId, setTargetId] = useState("");
  const [kind, setKind] = useState<WakeupKind>(defaultKind);
  const [conditionType, setConditionType] = useState<Exclude<WakeupCondition, "until_task">>(
    "until_tasks",
  );
  const [selectedTaskIds, setSelectedTaskIds] = useState<string[]>([]);
  const [targetState, setTargetState] = useState<"ready" | "done" | "ended" | "blocked">("ready");
  const [wakeOnBlocked, setWakeOnBlocked] = useState(true);
  const [parentTaskId, setParentTaskId] = useState("");
  const [upToStage, setUpToStage] = useState("__all__");
  const [watchId, setWatchId] = useState("");
  const [fireAtLocal, setFireAtLocal] = useState("");
  const [cronExpr, setCronExpr] = useState("0 9 * * 1-5");
  const [timezone, setTimezone] = useState("Asia/Shanghai");
  const [maxFires, setMaxFires] = useState("");
  const [instructionMd, setInstructionMd] = useState("");
  const [expiryHours, setExpiryHours] = useState("48");
  const [error, setError] = useState<string | null>(null);

  const topLevelTasks = useMemo(() => tasks.filter((t) => !t.parentTaskId), [tasks]);
  const taskMap = useMemo(() => {
    const map = new Map<string, Task>();
    for (const t of tasks) map.set(t.id, t);
    return map;
  }, [tasks]);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setTitle("");
    setTargetKind(defaultTargetKind);
    if (defaultTargetId) {
      setTargetId(defaultTargetId);
    } else if (defaultTargetKind === "global_chat") {
      setTargetId("concierge");
    } else if (defaultTargetKind === "project_chat") {
      setTargetId(projects[0]?.id ?? "personal-ops");
    } else if (defaultTargetKind === "task_lead") {
      setTargetId(defaultTaskId ?? defaultParentTaskId ?? tasks[0]?.id ?? "");
    } else {
      const firstWorker = roles.find((r) => r.enabled);
      setTargetId(firstWorker?.id ?? "concierge");
    }

    setKind(defaultKind);
    if (defaultConditionType === "until_children_done") {
      setConditionType("until_children_done");
    } else if (defaultConditionType === "until_url_watch") {
      setConditionType("until_url_watch");
    } else {
      setConditionType("until_tasks");
    }

    setSelectedTaskIds(defaultTaskId ? [defaultTaskId] : []);
    setParentTaskId(defaultParentTaskId ?? topLevelTasks[0]?.id ?? "");
    setUpToStage("__all__");
    setTargetState(defaultConditionType === "until_children_done" ? "ready" : "done");
    setWakeOnBlocked(true);
    setWatchId(availableWatchIds[0]?.id ?? "");
    setFireAtLocal(toLocalDateTimeInputValue(buildOneShotPresetTs("2h")));
    setCronExpr("0 9 * * 1-5");
    setTimezone("Asia/Shanghai");
    setMaxFires("");
    setInstructionMd("");
    setExpiryHours("48");
  }, [
    open,
    defaultTargetKind,
    defaultTargetId,
    defaultKind,
    defaultConditionType,
    defaultTaskId,
    defaultParentTaskId,
  ]);

  const targetInstanceItems = useMemo(() => {
    if (targetKind === "global_chat") {
      return [{ value: "concierge", label: "全局总管家主线程 (concierge)" }];
    }
    if (targetKind === "project_chat") {
      return projects.map((p) => ({ value: p.id, label: p.title }));
    }
    if (targetKind === "task_lead") {
      return tasks.map((t) => ({ value: t.id, label: t.title }));
    }
    return roles
      .filter((r) => r.enabled)
      .map((r) => ({
        value: r.id,
        label: r.kind === "concierge" ? `${r.name}（总管家）` : r.name,
      }));
  }, [targetKind, projects, tasks, roles]);

  const parentTaskItems = useMemo(
    () => topLevelTasks.map((t) => ({ value: t.id, label: t.title })),
    [topLevelTasks],
  );

  const taskComboOptions = useMemo(
    () => tasks.map((t) => ({ value: t.id, label: t.title })),
    [tasks],
  );

  const selectedTaskObjects = useMemo(
    () =>
      selectedTaskIds
        .map((id) => taskComboOptions.find((opt) => opt.value === id) ?? { value: id, label: taskMap.get(id)?.title ?? id }),
    [selectedTaskIds, taskComboOptions, taskMap],
  );

  const mutation = useMutation({
    mutationFn: async () => {
      if (!instructionMd.trim()) throw new Error("请输入唤醒指令");
      const now = Date.now();
      const expiresAt = now + Number(expiryHours || "48") * 60 * 60 * 1000;

      const resolvedTargetId =
        targetKind === "global_chat" ? targetId || "concierge" : targetId;
      if (!resolvedTargetId) throw new Error("请选择唤醒目标对象");

      let autoTitle = title.trim();
      const payload: WakeupInput = {
        title: "",
        kind,
        targetKind,
        targetId: resolvedTargetId,
        instructionMd: instructionMd.trim(),
        expiresAt,
      };

      if (kind === "condition") {
        let conditionConfig: ConditionConfig = {};
        if (conditionType === "until_tasks") {
          if (selectedTaskIds.length === 0) throw new Error("请至少选择 1 个要监听的任务");
          if (selectedTaskIds.length === 1) {
            payload.conditionType = "until_task";
            conditionConfig = {
              taskId: selectedTaskIds[0],
              targetState,
              wakeOnBlocked,
            };
            if (!autoTitle) autoTitle = `等待任务「${taskMap.get(selectedTaskIds[0]!)?.title ?? "任务"}」`;
          } else {
            payload.conditionType = "until_tasks";
            conditionConfig = {
              taskIds: selectedTaskIds,
              targetState,
              wakeOnBlocked,
            };
            if (!autoTitle) autoTitle = `等待 ${selectedTaskIds.length} 项任务满足条件`;
          }
        } else if (conditionType === "until_children_done") {
          if (!parentTaskId) throw new Error("请选择父任务");
          payload.conditionType = "until_children_done";
          conditionConfig = {
            parentTaskId,
            ...(upToStage !== "__all__" ? { upToStage: Number(upToStage) } : {}),
            targetState,
            wakeOnBlocked,
          };
          if (!autoTitle) {
            autoTitle =
              upToStage !== "__all__"
                ? `等待 Stage ${upToStage} 子任务就绪`
                : "等待子任务阶段就绪";
          }
        } else {
          if (!watchId.trim()) throw new Error("请输入已登记的 URL Watch ID");
          payload.conditionType = "until_url_watch";
          conditionConfig = { watchId: watchId.trim() };
          if (!autoTitle) autoTitle = `外部 URL 监听 ${watchId.trim().slice(0, 8)}`;
        }
        payload.conditionConfig = conditionConfig;
      } else if (kind === "one_shot") {
        const ts = new Date(fireAtLocal).getTime();
        if (!Number.isFinite(ts) || ts <= now) throw new Error("定时时间必须是未来的有效时刻");
        payload.fireAt = ts;
        if (!autoTitle) autoTitle = "一次性定时唤醒";
      } else {
        if (!cronExpr.trim()) throw new Error("请输入五段 Cron 表达式");
        payload.cronExpr = cronExpr.trim();
        payload.timezone = timezone.trim() || "Asia/Shanghai";
        if (maxFires.trim()) {
          const parsed = Number.parseInt(maxFires.trim(), 10);
          if (!Number.isFinite(parsed) || parsed < 1) throw new Error("最大触发次数须为正整数");
          payload.maxFires = parsed;
        }
        if (!autoTitle) autoTitle = `周期唤醒 (${cronExpr.trim()})`;
      }

      payload.title = autoTitle;
      return rpcCall("wakeups.create", payload, { mutate: true });
    },
    onSuccess: (created) => {
      void qc.invalidateQueries({ queryKey: qk.wakeupsAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      toastManager.add({ title: `已创建唤醒规则「${created.title}」`, type: "success" });
      onOpenChange(false);
    },
    onError: (err) => setError(err instanceof Error ? err.message : String(err)),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>新建唤醒规则</DialogTitle>
          <DialogDescription>
            支持条件等待（任务 / 子任务阶段 / URL 监听）以及一次性或周期时间唤醒。
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="create-wakeup-form"
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              setError(null);
              mutation.mutate();
            }}
          >
            {error ? (
              <Alert variant="error">
                <AlertCircle />
                <AlertTitle>创建失败</AlertTitle>
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}

            <Field>
              <FieldLabel>规则标题（选填，留空自动生成）</FieldLabel>
              <Input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="例如：等待 Stage 1 完成后验收放行"
              />
            </Field>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel>唤醒目标类型</FieldLabel>
                <Select
                  items={TARGET_KIND_ITEMS}
                  value={targetKind}
                  onValueChange={(v) => {
                    if (!v) return;
                    const nextKind = v as WakeupTarget;
                    setTargetKind(nextKind);
                    if (nextKind === "global_chat") setTargetId("concierge");
                    else if (nextKind === "project_chat") setTargetId(projects[0]?.id ?? "personal-ops");
                    else if (nextKind === "task_lead") setTargetId(tasks[0]?.id ?? "");
                    else setTargetId(roles.find((r) => r.enabled)?.id ?? "concierge");
                  }}
                >
                  <SelectTrigger aria-label="唤醒目标类型">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {TARGET_KIND_ITEMS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>

              <Field>
                <FieldLabel>目标对象</FieldLabel>
                <Select
                  items={targetInstanceItems}
                  value={targetId}
                  onValueChange={(v) => {
                    if (v) setTargetId(v);
                  }}
                >
                  <SelectTrigger aria-label="目标对象">
                    <SelectValue placeholder="选择目标…" />
                  </SelectTrigger>
                  <SelectPopup>
                    {targetInstanceItems.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>
            </div>

            <Field>
              <FieldLabel>触发方式</FieldLabel>
              <SegmentedControl size="sm" className="w-full">
                <SegmentedControlItem
                  className="flex-1"
                  aria-pressed={kind === "condition"}
                  data-pressed={kind === "condition" ? "" : undefined}
                  onClick={() => setKind("condition")}
                >
                  条件唤醒
                </SegmentedControlItem>
                <SegmentedControlItem
                  className="flex-1"
                  aria-pressed={kind === "one_shot"}
                  data-pressed={kind === "one_shot" ? "" : undefined}
                  onClick={() => setKind("one_shot")}
                >
                  定时一次
                </SegmentedControlItem>
                <SegmentedControlItem
                  className="flex-1"
                  aria-pressed={kind === "recurring"}
                  data-pressed={kind === "recurring" ? "" : undefined}
                  onClick={() => setKind("recurring")}
                >
                  周期循环
                </SegmentedControlItem>
              </SegmentedControl>
            </Field>

            {kind === "condition" ? (
              <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted/30 p-3">
                <Field>
                  <FieldLabel>条件类型</FieldLabel>
                  <Select
                    items={CONDITION_TYPE_ITEMS}
                    value={conditionType}
                    onValueChange={(v) => {
                      if (v) setConditionType(v as Exclude<WakeupCondition, "until_task">);
                    }}
                  >
                    <SelectTrigger aria-label="条件类型">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {CONDITION_TYPE_ITEMS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>

                {conditionType === "until_tasks" ? (
                  <>
                    <Field>
                      <FieldLabel>监听任务（可多选）</FieldLabel>
                      <Combobox
                        multiple
                        items={taskComboOptions}
                        value={selectedTaskObjects}
                        onValueChange={(vals) => {
                          setSelectedTaskIds(vals.map((v) => v.value));
                        }}
                      >
                        <ComboboxChips>
                          {selectedTaskObjects.map((item) => (
                            <ComboboxChip key={item.value}>{item.label}</ComboboxChip>
                          ))}
                          <ComboboxChipsInput placeholder="搜索任务标题…" />
                        </ComboboxChips>
                        <ComboboxPopup>
                          <ComboboxEmpty>未找到匹配任务</ComboboxEmpty>
                          <ComboboxList>
                            {(item: { value: string; label: string }) => (
                              <ComboboxItem key={item.value} value={item}>
                                {item.label}
                              </ComboboxItem>
                            )}
                          </ComboboxList>
                        </ComboboxPopup>
                      </Combobox>
                    </Field>
                    <Field>
                      <FieldLabel>满足状态</FieldLabel>
                      <Select
                        items={TARGET_STATE_ITEMS}
                        value={targetState}
                        onValueChange={(v) => {
                          if (v) setTargetState(v as typeof targetState);
                        }}
                      >
                        <SelectTrigger aria-label="满足状态">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectPopup>
                          {TARGET_STATE_ITEMS.map((opt) => (
                            <SelectItem key={opt.value} value={opt.value}>
                              {opt.label}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </Field>
                  </>
                ) : conditionType === "until_children_done" ? (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <Field>
                      <FieldLabel>父任务</FieldLabel>
                      <Select
                        items={parentTaskItems}
                        value={parentTaskId}
                        onValueChange={(v) => {
                          if (v) setParentTaskId(v);
                        }}
                      >
                        <SelectTrigger aria-label="父任务">
                          <SelectValue placeholder="选择父任务…" />
                        </SelectTrigger>
                        <SelectPopup>
                          {parentTaskItems.map((opt) => (
                            <SelectItem key={opt.value} value={opt.value}>
                              {opt.label}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </Field>
                    <Field>
                      <FieldLabel>统计至阶段</FieldLabel>
                      <Select
                        items={STAGE_ITEMS}
                        value={upToStage}
                        onValueChange={(v) => {
                          if (v) setUpToStage(v);
                        }}
                      >
                        <SelectTrigger aria-label="统计至阶段">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectPopup>
                          {STAGE_ITEMS.map((opt) => (
                            <SelectItem key={opt.value} value={opt.value}>
                              {opt.label}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </Field>
                  </div>
                ) : (
                  <Field>
                    <FieldLabel>已登记的 Watch ID</FieldLabel>
                    <Input
                      value={watchId}
                      onChange={(e) => setWatchId(e.target.value)}
                      placeholder="输入 watch_url 返回的订阅 ID"
                      className="font-mono text-xs"
                    />
                    {availableWatchIds.length > 0 ? (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {availableWatchIds.map((w) => (
                          <button
                            key={w.id}
                            type="button"
                            onClick={() => setWatchId(w.id)}
                            className="cursor-pointer rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[10px] text-foreground hover:bg-accent"
                          >
                            {w.label}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <FieldDescription>观察任务详情中已创建的只读外部 URL 订阅。</FieldDescription>
                    )}
                  </Field>
                )}

                {conditionType !== "until_url_watch" ? (
                  <div className="flex items-center justify-between gap-3 pt-1">
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-foreground">
                        遇阻塞提前唤醒（wakeOnBlocked）
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        任一监听任务失败或需人工介入时立即唤醒排查
                      </div>
                    </div>
                    <Switch
                      checked={wakeOnBlocked}
                      aria-label="遇阻塞提前唤醒"
                      onCheckedChange={setWakeOnBlocked}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}

            {kind === "one_shot" ? (
              <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-muted/30 p-3">
                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      ["30m", "30 分钟后"],
                      ["2h", "2 小时后"],
                      ["today18", "今天 18:00"],
                      ["tomorrow09", "明早 09:00"],
                    ] as const
                  ).map(([preset, label]) => (
                    <Button
                      key={preset}
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() =>
                        setFireAtLocal(toLocalDateTimeInputValue(buildOneShotPresetTs(preset)))
                      }
                    >
                      {label}
                    </Button>
                  ))}
                </div>
                <Field>
                  <FieldLabel>触发时间（本地墙钟）</FieldLabel>
                  <Input
                    type="datetime-local"
                    value={fireAtLocal}
                    onChange={(e) => setFireAtLocal(e.target.value)}
                    className="font-mono text-xs"
                  />
                </Field>
              </div>
            ) : null}

            {kind === "recurring" ? (
              <div className="grid grid-cols-1 gap-3 rounded-lg border border-border bg-muted/30 p-3 sm:grid-cols-2">
                <Field>
                  <FieldLabel>五段 Cron 表达式</FieldLabel>
                  <Input
                    value={cronExpr}
                    onChange={(e) => setCronExpr(e.target.value)}
                    placeholder="0 9 * * 1-5"
                    className="font-mono text-xs"
                  />
                </Field>
                <Field>
                  <FieldLabel>最大触发次数（选填）</FieldLabel>
                  <Input
                    type="number"
                    min={1}
                    value={maxFires}
                    onChange={(e) => setMaxFires(e.target.value)}
                    placeholder="留空不限（受有效期约束）"
                    className="font-mono text-xs"
                  />
                </Field>
              </div>
            ) : null}

            <Field>
              <FieldLabel>唤醒指令 *</FieldLabel>
              <Textarea
                aria-label="唤醒指令"
                value={instructionMd}
                onChange={(e) => setInstructionMd(e.target.value)}
                rows={3}
                placeholder="当条件满足或到点后，注入给目标 Agent 的具体指示…"
              />
            </Field>

            <Field>
              <FieldLabel>规则有效期（防僵尸规则）</FieldLabel>
              <Select
                items={EXPIRY_ITEMS}
                value={expiryHours}
                onValueChange={(v) => {
                  if (v) setExpiryHours(v);
                }}
              >
                <SelectTrigger aria-label="规则有效期">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {EXPIRY_ITEMS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </Field>
          </form>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" disabled={mutation.isPending} />}>
            取消
          </DialogClose>
          <Button type="submit" form="create-wakeup-form" loading={mutation.isPending}>
            创建唤醒规则
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
