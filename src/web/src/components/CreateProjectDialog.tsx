// 新建项目弹窗（支持指定项目主管 leadRoleId，默认总管家）
import type { AgentRole, Project } from "@pipa/protocol";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { qk, v34Rpc } from "../lib/query.ts";
import { Alert } from "./arc/alert/alert.tsx";
import { Button } from "./arc/button/button.tsx";
import { Combobox } from "./arc/combobox/combobox.tsx";
import { Dialog, DialogContent } from "./arc/dialog/dialog.tsx";
import { FormField } from "./arc/form-field/form-field.tsx";
import { Input } from "./arc/input/input.tsx";
import { Textarea } from "./arc/textarea/textarea.tsx";

export interface CreateProjectDialogProps {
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
      keywords: [r.slug, r.description, r.kind],
    }));
    if (!hasConcierge) {
      items.unshift({
        value: "concierge",
        label: "总管家（默认）",
        keywords: ["concierge", "default"],
      });
    }
    return items;
  }, [roles]);

  const mutation = useMutation({
    mutationFn: async () => {
      if (!title.trim()) throw new Error("请输入项目名称");
      return v34Rpc(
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
      void qc.invalidateQueries({ queryKey: qk.chatThreads() });
      onCreated?.(project);
      onOpenChange(false);
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : String(err));
    },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="新建项目空间"
        description="每个项目拥有独立的对话流、任务台账、文档库与可选项目主管。"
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

          <FormField label="项目名称" required>
            <Input
              label=""
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：API 性能优化"
              autoFocus
            />
          </FormField>

          <FormField label="项目标识（Slug）" optional hint="留空时由服务端自动生成，仅含小写字母、数字与连字符">
            <Input
              label=""
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              placeholder="api-perf"
              className="pipa-mono"
            />
          </FormField>

          <FormField label="项目主管" hint="负责本项目的独立对话与任务自动派活">
            <Combobox
              label=""
              aria-label="项目主管"
              options={roleOptions}
              value={leadRoleId}
              onValueChange={(v) => setLeadRoleId(v || "concierge")}
              placeholder="选择项目主管…"
              emptyMessage="未找到匹配角色"
            />
          </FormField>

          <FormField label="项目简介" optional>
            <Textarea
              label=""
              aria-label="项目简介"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="一句话说明本项目目标"
              rows={2}
            />
          </FormField>

          <FormField label="项目专属指令（Instructions）" optional hint="自动注入本项目独立对话上下文">
            <Textarea
              label=""
              aria-label="项目专属指令"
              value={instructionsMd}
              onChange={(e) => setInstructionsMd(e.target.value)}
              placeholder="例如：代码变更需补充单测；回答优先给出排查命令与代码位置。"
              rows={3}
            />
          </FormField>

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
              创建项目
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
