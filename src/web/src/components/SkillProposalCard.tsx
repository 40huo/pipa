// 技能沉淀提案审阅卡片（呈现于 Inbox 队列与 Now 待决拍板面板，支持 SKILL.md 预览、Diff、触发场景、角色绑定与一键采纳/忽略）
import type { AgentRole, InboxItem, SkillProposalAdoptResult } from "@pipa/protocol";
import {
  AlertTriangle,
  ArchiveX,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Sparkles,
} from "lucide-react";
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Checkbox } from "@/components/ui/checkbox.tsx";
import { cn } from "@/lib/utils.ts";
import { formatRelativeTime } from "../lib/format.ts";
import { parseSkillProposal, summarizeDiffLines } from "../lib/workflows-view.ts";

export type SkillProposalConflict = Extract<SkillProposalAdoptResult, { ok: false }>;

interface SkillProposalCardProps {
  item: InboxItem;
  roles?: AgentRole[];
  compact?: boolean;
  defaultExpanded?: boolean;
  conflict?: SkillProposalConflict | null;
  adopting?: boolean;
  dismissing?: boolean;
  onAdopt?: (item: InboxItem, opts?: { bindRoleIds?: string[] }) => void;
  onDismiss?: (item: InboxItem) => void;
  onOpenDoc?: (uri: string) => void;
}

const TRIGGER_LABEL: Record<string, string> = {
  idle_schedule: "闲时沉淀",
  teach_recorder: "示教录制",
  manual: "手动沉淀",
};

export function SkillProposalCard({
  item,
  roles = [],
  compact = false,
  defaultExpanded = false,
  conflict,
  adopting = false,
  dismissing = false,
  onAdopt,
  onDismiss,
  onOpenDoc,
}: SkillProposalCardProps) {
  const payload = parseSkillProposal(item);
  const [contentOpen, setContentOpen] = useState(defaultExpanded);
  const [bindRoleIds, setBindRoleIds] = useState<string[]>([]);

  if (!payload) {
    return null;
  }

  const actionable = item.status === "new" || item.status === "snoozed";
  const activeDiff = conflict?.latestDiffLines ?? payload.diffLines ?? [];
  const diffStats = summarizeDiffLines(activeDiff);
  const showDiff = payload.operation === "update" && activeDiff.length > 0;

  const toggleRole = (roleId: string, checked: boolean) => {
    setBindRoleIds((prev) =>
      checked ? [...new Set([...prev, roleId])] : prev.filter((id) => id !== roleId),
    );
  };

  return (
    <div
      className={cn("flex flex-col gap-2", compact ? "px-3 py-2.5" : "p-4")}
      data-testid="skill-proposal-card"
    >
      {/* 顶部元信息 */}
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant="info" size="sm">
          <Sparkles className="size-3" />
          <span>技能提案</span>
        </Badge>
        <Badge variant={payload.injectMode === "always" ? "warning" : "secondary"} size="sm">
          {payload.injectMode === "always" ? "常驻注入" : "按需披露"}
        </Badge>
        <Badge variant="outline" size="sm" className="font-mono">
          {payload.operation === "create" ? "新建" : `更新 ${payload.baseVersionToken}`}
        </Badge>
        <Badge variant="secondary" size="sm">
          {TRIGGER_LABEL[payload.triggerKind] ?? payload.triggerKind}
        </Badge>
        {item.status === "promoted" ? (
          <Badge variant="success" size="sm">
            已采纳{payload.adoption ? ` · r${payload.adoption.rev}` : ""}
          </Badge>
        ) : item.status === "dismissed" ? (
          <Badge variant="secondary" size="sm">
            已忽略
          </Badge>
        ) : null}
        <span className="ms-auto font-mono text-[11px] tabular-nums text-muted-foreground">
          {formatRelativeTime(item.createdAt)}
        </span>
      </div>

      {/* 标题、目标 URI 与理由 */}
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-medium leading-snug text-foreground">
            {payload.name}
          </span>
          <span className="font-mono text-[11px] text-muted-foreground">{payload.slug}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="font-mono text-[11px] text-muted-foreground">{payload.targetUri}</span>
          {payload.operation === "update" && onOpenDoc ? (
            <button
              type="button"
              onClick={() => onOpenDoc(payload.targetUri)}
              className="inline-flex cursor-pointer items-center gap-0.5 text-[11px] text-info-foreground hover:underline"
            >
              <span>查看原技能</span>
              <ExternalLink className="size-2.5" />
            </button>
          ) : null}
        </div>
        {payload.description ? (
          <p className="text-xs text-foreground/90">{payload.description}</p>
        ) : null}
        {payload.rationale ? (
          <p className="text-xs leading-relaxed text-muted-foreground">{payload.rationale}</p>
        ) : null}
      </div>

      {/* 触发场景 */}
      {payload.triggerScenarios.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-[11px] text-muted-foreground">触发场景：</span>
          {payload.triggerScenarios.map((scenario) => (
            <Badge key={scenario} variant="outline" size="sm" className="text-[10px]">
              {scenario}
            </Badge>
          ))}
        </div>
      ) : null}

      {/* 证据来源引用 */}
      {payload.sourceRefs.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-[11px] text-muted-foreground">证据：</span>
          {payload.sourceRefs.map((ref) => (
            <Badge key={ref} variant="outline" size="sm" className="font-mono text-[10px]">
              {ref}
            </Badge>
          ))}
        </div>
      ) : null}

      {/* OCC 版本冲突警告 */}
      {conflict ? (
        <Alert variant="warning">
          <AlertTriangle />
          <AlertTitle>目标技能文档已发生并发更新（OCC 冲突保护）</AlertTitle>
          <AlertDescription>
            提案基于 <span className="font-mono">{conflict.expectedVersion}</span>，当前最新版本为{" "}
            <span className="font-mono">{conflict.currentVersion}</span>（由{" "}
            {conflict.updatedBy || "未知"} 更新）。为保护已有技能内容，本次未覆盖写入。
          </AlertDescription>
        </Alert>
      ) : null}

      {/* SKILL.md 全文 / Diff 预览 */}
      <div className="overflow-hidden rounded-md border border-border bg-code">
        <button
          type="button"
          onClick={() => setContentOpen((v) => !v)}
          className="flex w-full cursor-pointer items-center justify-between border-b border-border bg-muted/40 px-2.5 py-1.5 text-left text-[11px] text-muted-foreground hover:text-foreground"
        >
          <span className="inline-flex items-center gap-1">
            {contentOpen ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
            <span>{showDiff ? "SKILL.md 变更与全文预览" : "SKILL.md 全文预览"}</span>
          </span>
          {showDiff ? (
            <span className="font-mono tabular-nums">
              <span className="text-success-foreground">+{diffStats.added}</span>{" "}
              <span className="text-destructive-foreground">-{diffStats.removed}</span>
            </span>
          ) : (
            <span className="font-mono text-[10px]">
              {payload.contentMd.split("\n").length} 行
            </span>
          )}
        </button>
        {contentOpen ? (
          <div className="max-h-72 overflow-auto p-2.5 font-mono text-[11px] leading-relaxed">
            {showDiff ? (
              activeDiff.slice(0, 200).map((line, idx) => (
                <div
                  key={idx}
                  className={cn(
                    "whitespace-pre-wrap break-all px-1.5",
                    line.kind === "added" && "bg-success/12 text-success-foreground",
                    line.kind === "removed" && "bg-destructive/12 text-destructive-foreground",
                    line.kind === "same" && "text-muted-foreground",
                  )}
                >
                  <span className="mr-1.5 select-none opacity-60">
                    {line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "}
                  </span>
                  {line.text}
                </div>
              ))
            ) : (
              <pre className="whitespace-pre-wrap break-words text-foreground/90">
                {payload.contentMd}
              </pre>
            )}
          </div>
        ) : null}
      </div>

      {/* 可选：采纳时直接绑定角色 */}
      {actionable && roles.length > 0 ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border border-border/70 bg-muted/25 px-2.5 py-1.5 text-[11px]">
          <span className="text-muted-foreground">采纳后绑定角色：</span>
          {roles.map((r) => (
            <label key={r.id} className="inline-flex cursor-pointer items-center gap-1.5">
              <Checkbox
                checked={bindRoleIds.includes(r.id)}
                onCheckedChange={(v) => toggleRole(r.id, Boolean(v))}
              />
              <span>{r.name}</span>
            </label>
          ))}
        </div>
      ) : null}

      {/* 人工审阅操作：忽略 / 采纳写入 */}
      {actionable ? (
        <div className="flex items-center justify-end gap-1.5 pt-0.5">
          <Button
            variant="ghost"
            size="xs"
            loading={dismissing}
            disabled={adopting}
            onClick={() => onDismiss?.(item)}
          >
            <ArchiveX />
            <span>忽略</span>
          </Button>
          <Button
            variant="outline"
            size="xs"
            loading={adopting}
            disabled={dismissing}
            onClick={() => onAdopt?.(item, bindRoleIds.length > 0 ? { bindRoleIds } : undefined)}
          >
            <CheckCircle2 />
            <span>采纳写入</span>
          </Button>
        </div>
      ) : null}
    </div>
  );
}
