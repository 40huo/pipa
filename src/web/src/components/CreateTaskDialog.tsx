// 新建任务弹窗（修复派活心智：默认选中 auto_lead 项目主管/总管家自动派活，支持总管家与任意启用角色）
import type { AgentRole, DispatchMode, Project, Task } from "@pipa/protocol";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { GitBranch, Inbox, UserCheck } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { qk, v34Rpc } from "../lib/query.ts";
import { Alert } from "./arc/alert/alert.tsx";
import { Button } from "./arc/button/button.tsx";
import { Combobox } from "./arc/combobox/combobox.tsx";
import { Dialog, DialogContent } from "./arc/dialog/dialog.tsx";
import { FormField } from "./arc/form-field/form-field.tsx";
import { Input } from "./arc/input/input.tsx";
import { RadioCards } from "./arc/radio-cards/radio-cards.tsx";
import { Textarea } from "./arc/textarea/textarea.tsx";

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
    () =>
      projects.map((p) => ({
        value: p.id,
        label: p.title,
        keywords: [p.slug, p.id],
      })),
    [projects],
  );

  const roleOptions = useMemo(
    () =>
      enabledRoles.map((r) => ({
        value: r.id,
        label: r.kind === "concierge" ? `${r.name}（总管家）` : r.name,
        keywords: [r.slug, r.description, r.kind],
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
      onCreated?.(task);
      onOpenChange(false);
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : String(err));
    },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="新建任务"
        description="默认交由所属项目的主管或总管家评估并自动派活，也可直接指派具体角色执行。"
      >
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            setError(null);
            mutation.mutate();
          }}
        >
          {error ? (
            <Alert tone="danger" title="创建失败">
              {error}
            </Alert>
          ) : null}

          <FormField label="归属项目" required>
            <Combobox
              label=""
              aria-label="归属项目"
              options={projectOptions}
              value={projectId}
              onValueChange={setProjectId}
              placeholder="搜索并选择项目…"
              emptyMessage="未找到匹配项目"
            />
          </FormField>

          <FormField label="任务标题" required>
            <Input
              label=""
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：梳理本周接口耗时瓶颈并给出优化清单"
              autoFocus
            />
          </FormField>

          <FormField label="任务详情与期望交付" optional>
            <Textarea
              label=""
              aria-label="任务详情与期望交付"
              value={requestText}
              onChange={(e) => setRequestText(e.target.value)}
              placeholder="补充背景、约束或验收口径（选填）"
              rows={3}
            />
          </FormField>

          <div className="space-y-2">
            <div className="text-sm font-medium text-[var(--foreground)]">派发方式</div>
            <RadioCards
              aria-label="派发方式"
              layout="list"
              value={dispatchMode}
              onValueChange={(v) => setDispatchMode(v as DispatchMode)}
              options={[
                {
                  value: "auto_lead",
                  label: "交由项目主管 / 总管家自动派活",
                  description: `创建后立即唤醒「${selectedProject?.title ?? "当前项目"}」的主管「${leadLabel}」，评估后直接处理或派发合适 Worker`,
                  meta: "推荐",
                  icon: <GitBranch className="h-4 w-4" />,
                },
                {
                  value: "direct_worker",
                  label: "指派具体角色立即执行",
                  description: "直接指定总管家或任意已启用 Worker 角色启动执行",
                  icon: <UserCheck className="h-4 w-4" />,
                },
                {
                  value: "backlog_only",
                  label: "仅创建为待办",
                  description: "先记入待办列表（todo），暂不触发自动运行",
                  icon: <Inbox className="h-4 w-4" />,
                },
              ]}
            />
          </div>

          {dispatchMode === "direct_worker" ? (
            <FormField label="目标执行角色" required hint="包含总管家与全部已启用 Worker，不再限制角色类型">
              <Combobox
                label=""
                aria-label="目标执行角色"
                options={roleOptions}
                value={roleId}
                onValueChange={setRoleId}
                placeholder="搜索角色名称或职责…"
                emptyMessage="未找到匹配角色"
              />
            </FormField>
          ) : null}

          <div className="flex items-center justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="secondary"
              onClick={() => onOpenChange(false)}
              disabled={mutation.isPending}
            >
              取消
            </Button>
            <Button type="submit" variant="primary" loading={mutation.isPending}>
              创建任务
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
