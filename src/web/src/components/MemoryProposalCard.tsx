// 记忆更新提案审阅卡片（呈现于 Inbox 队列与 Now 待决拍板面板，支持 Diff 预览、OCC 冲突提示与一键采纳/忽略）
import type { InboxItem, MemoryProposalAdoptResult } from "@pipa/protocol";
import {
  AlertTriangle,
  ArchiveX,
  BookMarked,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
} from "lucide-react";
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { cn } from "@/lib/utils.ts";
import { formatRelativeTime } from "../lib/format.ts";
import {
  MEMORY_LAYER_META,
  parseMemoryProposal,
  summarizeDiffLines,
} from "../lib/workflows-view.ts";

export type MemoryProposalConflict = Extract<MemoryProposalAdoptResult, { ok: false }>;

interface MemoryProposalCardProps {
  item: InboxItem;
  compact?: boolean;
  defaultExpanded?: boolean;
  conflict?: MemoryProposalConflict | null;
  adopting?: boolean;
  dismissing?: boolean;
  onAdopt?: (item: InboxItem) => void;
  onDismiss?: (item: InboxItem) => void;
  onOpenDoc?: (uri: string) => void;
}

const TRIGGER_LABEL: Record<string, string> = {
  idle_schedule: "闲时提炼",
  compaction_hook: "换段提炼",
  manual: "手动提炼",
};

export function MemoryProposalCard({
  item,
  compact = false,
  defaultExpanded = false,
  conflict,
  adopting = false,
  dismissing = false,
  onAdopt,
  onDismiss,
  onOpenDoc,
}: MemoryProposalCardProps) {
  const payload = parseMemoryProposal(item);
  const [diffOpen, setDiffOpen] = useState(defaultExpanded);

  if (!payload) {
    return null;
  }

  const layerMeta = payload.layer ? MEMORY_LAYER_META[payload.layer] : null;
  const activeDiff = conflict?.latestDiffLines ?? payload.diffLines ?? [];
  const diffStats = summarizeDiffLines(activeDiff);
  const actionable = item.status === "new" || item.status === "snoozed";
  const previewLimit = diffOpen ? 200 : compact ? 8 : 14;
  const visibleDiff = activeDiff.slice(0, previewLimit);
  const hiddenDiffCount = Math.max(0, activeDiff.length - visibleDiff.length);

  return (
    <div
      className={cn(
        "flex flex-col gap-2",
        compact ? "px-3 py-2.5" : "p-4",
      )}
    >
      {/* 顶部元信息：分层徽标 + 动作 + 触发源 + 时间 */}
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant="info" size="sm">
          <BookMarked className="size-3" />
          <span>记忆提案</span>
        </Badge>
        {layerMeta ? (
          <Badge variant={layerMeta.variant} size="sm">
            {layerMeta.label}
          </Badge>
        ) : null}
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

      {/* 标题、目标 URI 与提炼理由 */}
      <div className="flex flex-col gap-1">
        <div className="text-[13px] font-medium leading-snug text-foreground">
          {item.title}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="font-mono text-[11px] text-muted-foreground">{payload.targetUri}</span>
          {payload.operation === "update" && onOpenDoc ? (
            <button
              type="button"
              onClick={() => onOpenDoc(payload.targetUri)}
              className="inline-flex cursor-pointer items-center gap-0.5 text-[11px] text-info-foreground hover:underline"
            >
              <span>查看原文档</span>
              <ExternalLink className="size-2.5" />
            </button>
          ) : null}
        </div>
        {payload.rationale ? (
          <p className="text-xs leading-relaxed text-muted-foreground">{payload.rationale}</p>
        ) : null}
      </div>

      {/* 来源引用 */}
      {payload.sourceRefs.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-[11px] text-muted-foreground">来源：</span>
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
          <AlertTitle>目标文档已发生并发更新（OCC 冲突保护）</AlertTitle>
          <AlertDescription>
            提案基于 <span className="font-mono">{conflict.expectedVersion}</span>，当前最新版本为{" "}
            <span className="font-mono">{conflict.currentVersion}</span>（由{" "}
            {conflict.updatedBy || "未知"} 更新）。为保护已有内容，本次未覆盖写入，请先查看原文档核对。
          </AlertDescription>
        </Alert>
      ) : null}

      {/* Diff 预览 */}
      {activeDiff.length > 0 ? (
        <div className="overflow-hidden rounded-md border border-border bg-code">
          <button
            type="button"
            onClick={() => setDiffOpen((v) => !v)}
            className="flex w-full cursor-pointer items-center justify-between border-b border-border bg-muted/40 px-2.5 py-1.5 text-left text-[11px] text-muted-foreground hover:text-foreground"
          >
            <span className="inline-flex items-center gap-1">
              {diffOpen ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
              <span>Diff 预览</span>
            </span>
            <span className="font-mono tabular-nums">
              <span className="text-success-foreground">+{diffStats.added}</span>{" "}
              <span className="text-destructive-foreground">-{diffStats.removed}</span>
            </span>
          </button>
          <div className="max-h-60 overflow-auto p-2 font-mono text-[11px] leading-relaxed">
            {visibleDiff.map((line, idx) => (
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
            ))}
            {hiddenDiffCount > 0 ? (
              <button
                type="button"
                onClick={() => setDiffOpen(true)}
                className="mt-1 cursor-pointer px-1.5 text-[11px] text-info-foreground hover:underline"
              >
                展开其余 {hiddenDiffCount} 行…
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* 人工审阅操作：采纳 / 忽略 */}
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
            onClick={() => onAdopt?.(item)}
          >
            <CheckCircle2 />
            <span>采纳写入</span>
          </Button>
        </div>
      ) : null}
    </div>
  );
}
