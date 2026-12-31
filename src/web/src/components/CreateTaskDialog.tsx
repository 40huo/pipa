// 新建任务弹窗（Coss UI DialogPanel 内部滚动 + DialogFooter 固定不裁切）
// 默认选中 auto_lead 主管/总管家自动派活，直派模式包含总管家与全部已启用 Worker
import type { AgentRole, DispatchMode, Project, Task } from "@pipa/protocol";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, GitBranch, Inbox, UserCheck } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { cn } from "@/lib/utils";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Fieldset, FieldsetLegend } from "@/components/ui/fieldset";
import { Input } from "@/components/ui/input";
import { Radio, RadioGroup } from "@/components/ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { toastManager } from "@/components/ui/toast";
import { qk, v34Rpc } from "../lib/query.ts";

export interface CreateTaskDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projects: Project[];
  roles: AgentRole[];
  defaultProjectId?: string;
  onCreated?: (task: Task) => void;
}

export function CreateTaskDialog({
  open,
  onOpenChange,
  projects,
  roles,
  defaultProjectId,
  onCreated,
}: CreateTaskDialogProps) {
  const qc = useQueryClient();
  const [title, setTitle] = useState("");
  const [projectId, setProjectId] = useState("");
  const [dispatchMode, setDispatchMode] = useState<DispatchMode>("auto_lead");
  const [roleId, setRoleId] = useState("");
  const [requestText, setRequestText] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const initialProject =
      defaultProjectId && projects.some((p) => p.id === defaultProjectId)
        ? defaultProjectId
        : (projects.find((p) => p.status === "active")?.id ?? projects[0]?.id ?? "personal-ops");
    setProjectId(initialProject);
    setDispatchMode("auto_lead");
    setRoleId("");
    setTitle("");
    setRequestText("");
    setError(null);
  }, [open, defaultProjectId, projects]);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === projectId) ?? null,
    [projects, projectId],
  );

  const enabledRoles = useMemo(() => roles.filter((r) => r.enabled), [roles]);

  const leadRole = useMemo(() => {
    const id = selectedProject?.leadRoleId;
    if (!id || id === "concierge") {
      return roles.find((r) => r.kind === "concierge") ?? null;
    }
    return roles.find((r) => r.id === id || r.slug === id) ?? null;
  }, [selectedProject, roles]);

  const leadLabel = leadRole ? leadRole.name : "总管家";

  const projectOptions = useMemo(
    () => projects.map((p) => ({ value: p.id, label: p.title })),
    [projects],
  );

  const roleOptions = useMemo(
    () =>
      enabledRoles.map((r) => ({
        value: r.id,
        label: r.kind === "concierge" ? `${r.name}（总管家）` : r.name,
      })),
    [enabledRoles],
  );

  const mutation = useMutation({
    mutationFn: async () => {
      if (!title.trim()) throw new Error("请输入任务标题");
      if (dispatchMode === "direct_worker" && !roleId) {
        throw new Error("直派执行时请选择目标角色");
      }
      return v34Rpc(
        "tasks.create",
        {
          title: title.trim(),
          projectId: projectId || undefined,
          dispatchMode,
          roleId: dispatchMode === "direct_worker" ? roleId : undefined,
          requestText: requestText.trim() || undefined,
        },
        { mutate: true },
      );
    },
    onSuccess: (task) => {
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      if (task.projectId) {
        void qc.invalidateQueries({ queryKey: qk.projectDetail(task.projectId) });
      }
      toastManager.add({ title: `已创建任务「${task.title}」`, type: "success" });
      onCreated?.(task);
      onOpenChange(false);
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : String(err));
    },
  });

  const modeItems: Array<{
    value: DispatchMode;
    label: string;
    description: string;
    badge?: string;
    icon: typeof GitBranch;
  }> = [
    {
      value: "auto_lead",
      label: "交由项目主管 / 总管家自动派活",
      description: `唤醒「${selectedProject?.title ?? "当前项目"}」的主管「${leadLabel}」，评估后直接处理或派发合适 Worker`,
      badge: "推荐",
      icon: GitBranch,
    },
    {
      value: "direct_worker",
      label: "指派具体角色立即执行",
      description: "直接指定总管家或任意已启用 Worker 角色启动执行",
      icon: UserCheck,
    },
    {
      value: "backlog_only",
      label: "仅创建为待办",
      description: "先记入待办列表（todo），暂不触发自动运行",
      icon: Inbox,
    },
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>新建任务</DialogTitle>
          <DialogDescription>
            默认交由所属项目主管或总管家评估派活，也可直接指派具体角色执行。
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="create-task-form"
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
              <FieldLabel>归属项目 *</FieldLabel>
              <Select
                items={projectOptions}
                value={projectId}
                onValueChange={(v) => {
                  if (v) setProjectId(v);
                }}
              >
                <SelectTrigger aria-label="归属项目">
                  <SelectValue placeholder="选择归属项目…" />
                </SelectTrigger>
                <SelectPopup>
                  {projectOptions.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </Field>

            <Field>
              <FieldLabel>任务标题 *</FieldLabel>
              <Input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="例如：梳理本周接口耗时瓶颈并给出优化清单"
                autoFocus
              />
            </Field>

            <Field>
              <FieldLabel>任务详情与期望交付</FieldLabel>
              <Textarea
                aria-label="任务详情与期望交付"
                value={requestText}
                onChange={(e) => setRequestText(e.target.value)}
                placeholder="补充背景、约束或验收口径（选填）"
                rows={3}
              />
            </Field>

            <Fieldset className="gap-2">
              <FieldsetLegend>派发方式</FieldsetLegend>
              <RadioGroup
                aria-label="派发方式"
                value={dispatchMode}
                onValueChange={(v) => setDispatchMode(v as DispatchMode)}
                className="gap-2"
              >
                {modeItems.map((item) => {
                  const IconComp = item.icon;
                  const active = dispatchMode === item.value;
                  return (
                    <label
                      key={item.value}
                      className={cn(
                        "flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 transition-colors",
                        active
                          ? "border-foreground/30 bg-accent"
                          : "border-border bg-card hover:bg-accent/50",
                      )}
                    >
                      <Radio value={item.value} className="mt-0.5" />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <IconComp className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="text-sm font-medium text-foreground">
                            {item.label}
                          </span>
                          {item.badge ? (
                            <Badge variant="info" size="sm">
                              {item.badge}
                            </Badge>
                          ) : null}
                        </div>
                        <p className="mt-0.5 text-xs text-muted-foreground">{item.description}</p>
                      </div>
                    </label>
                  );
                })}
              </RadioGroup>
            </Fieldset>

            {dispatchMode === "direct_worker" ? (
              <Field>
                <FieldLabel>目标执行角色 *</FieldLabel>
                <Select
                  items={roleOptions}
                  value={roleId}
                  onValueChange={(v) => {
                    if (v) setRoleId(v);
                  }}
                >
                  <SelectTrigger aria-label="目标执行角色">
                    <SelectValue placeholder="选择执行角色…" />
                  </SelectTrigger>
                  <SelectPopup>
                    {roleOptions.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <FieldDescription>
                  包含总管家与全部已启用 Worker，不再限制角色类型。
                </FieldDescription>
              </Field>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" disabled={mutation.isPending} />}>
            取消
          </DialogClose>
          <Button type="submit" form="create-task-form" loading={mutation.isPending}>
            创建任务
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
