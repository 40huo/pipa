// 新建项目弹窗（Coss UI DialogPanel 内部滚动 + DialogFooter 固定不裁切）
import { errorMessage } from "@/lib/utils.ts";
import type { AgentRole, Project } from "@pipa/protocol";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertCircle } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx";
import { Button } from "@/components/ui/button.tsx";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { toastManager } from "@/components/ui/toast.tsx";
import { qk } from "../lib/query.ts";
import { rpcCall } from "../lib/rpc.ts";

interface CreateProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  roles: AgentRole[];
  onCreated?: (project: Project) => void;
}

export function CreateProjectDialog({
  open,
  onOpenChange,
  roles,
  onCreated,
}: CreateProjectDialogProps) {
  const qc = useQueryClient();
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [leadRoleId, setLeadRoleId] = useState("concierge");
  const [description, setDescription] = useState("");
  const [instructionsMd, setInstructionsMd] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTitle("");
    setSlug("");
    setLeadRoleId("concierge");
    setDescription("");
    setInstructionsMd("");
    setError(null);
  }, [open]);

  const roleOptions = useMemo(() => {
    const enabled = roles.filter((r) => r.enabled);
    const hasConcierge = enabled.some((r) => r.kind === "concierge");
    const items = enabled.map((r) => ({
      value: r.kind === "concierge" ? "concierge" : r.id,
      label: r.kind === "concierge" ? `${r.name}（默认）` : r.name,
    }));
    if (!hasConcierge) {
      items.unshift({ value: "concierge", label: "总管家（默认）" });
    }
    return items;
  }, [roles]);

  const mutation = useMutation({
    mutationFn: async () => {
      if (!title.trim()) throw new Error("请输入项目名称");
      return rpcCall(
        "projects.create",
        {
          title: title.trim(),
          slug: slug.trim() || undefined,
          leadRoleId: leadRoleId || "concierge",
          description: description.trim() || undefined,
          instructionsMd: instructionsMd.trim() || undefined,
        },
        { mutate: true },
      );
    },
    onSuccess: (project) => {
      void qc.invalidateQueries({ queryKey: qk.projects() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      void qc.invalidateQueries({ queryKey: ["chat", "threads"] });
      toastManager.add({ title: `已创建项目「${project.title}」`, type: "success" });
      onCreated?.(project);
      onOpenChange(false);
    },
    onError: (err) => {
      setError(errorMessage(err));
    },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>新建项目空间</DialogTitle>
          <DialogDescription>
            每个项目拥有独立的对话流、任务台账、文档库与可选项目主管。
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="create-project-form"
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
              <FieldLabel>项目名称 *</FieldLabel>
              <Input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="例如：API 性能优化"
                autoFocus
              />
            </Field>

            <Field>
              <FieldLabel>项目标识（Slug）</FieldLabel>
              <Input
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                placeholder="api-perf"
                className="font-mono"
              />
              <FieldDescription>
                留空时由服务端自动生成，仅含小写字母、数字与连字符。
              </FieldDescription>
            </Field>

            <Field>
              <FieldLabel>项目主管</FieldLabel>
              <Select
                items={roleOptions}
                value={leadRoleId}
                onValueChange={(v) => {
                  if (v) setLeadRoleId(v);
                }}
              >
                <SelectTrigger aria-label="项目主管">
                  <SelectValue placeholder="选择项目主管…" />
                </SelectTrigger>
                <SelectPopup>
                  {roleOptions.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <FieldDescription>负责本项目的独立对话与任务自动派活。</FieldDescription>
            </Field>

            <Field>
              <FieldLabel>项目简介</FieldLabel>
              <Textarea
                aria-label="项目简介"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="一句话说明本项目目标"
                rows={2}
              />
            </Field>

            <Field>
              <FieldLabel>项目专属指令（Instructions）</FieldLabel>
              <Textarea
                aria-label="项目专属指令"
                value={instructionsMd}
                onChange={(e) => setInstructionsMd(e.target.value)}
                placeholder="例如：代码变更需补充单测；回答优先给出排查命令与代码位置。"
                rows={3}
              />
              <FieldDescription>自动注入本项目独立对话上下文。</FieldDescription>
            </Field>
          </form>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" disabled={mutation.isPending} />}>
            取消
          </DialogClose>
          <Button type="submit" form="create-project-form" loading={mutation.isPending}>
            创建项目
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
