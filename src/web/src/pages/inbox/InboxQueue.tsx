import type { InboxSource, InboxStatus } from "@pipa/protocol";
import { Link } from "@tanstack/react-router";
import {
  ArchiveX,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  Inbox,
  Plus,
  RotateCcw,
  ShieldAlert,
  Webhook,
} from "lucide-react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group.tsx";
import { Kbd } from "@/components/ui/kbd.tsx";
import { Popover, PopoverPopup, PopoverTrigger } from "@/components/ui/popover.tsx";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip.tsx";
import { cn } from "@/lib/utils.ts";
import { CodeBlock } from "../../components/CodeBlock.tsx";
import { MemoryProposalCard } from "../../components/MemoryProposalCard.tsx";
import { SkillProposalCard } from "../../components/SkillProposalCard.tsx";
import { formatDateTime, formatRelativeTime } from "../../lib/format.ts";
import {
  buildSnoozePresetTs,
  INBOX_SOURCE_LABEL,
  type SnoozePreset,
} from "../../lib/workflows-view.ts";
import type { useInbox } from "./useInbox.ts";

const STATUS_ITEMS: Array<{ value: InboxStatus | "__all__"; label: string }> = [
  { value: "new", label: "待处理" },
  { value: "planned", label: "已进规划" },
  { value: "snoozed", label: "已延后" },
  { value: "promoted", label: "已转化" },
  { value: "dismissed", label: "已忽略" },
  { value: "__all__", label: "全部状态" },
];

const SOURCE_ITEMS: Array<{ value: InboxSource | "__all__"; label: string }> = [
  { value: "__all__", label: "全部来源" },
  { value: "memory_proposal", label: "记忆提案" },
  { value: "skill_proposal", label: "技能提案" },
  { value: "scheduled_agent", label: "定时采集" },
  { value: "webhook", label: "Webhook" },
  { value: "im_channel", label: "IM 通道" },
  { value: "email", label: "邮件" },
  { value: "manual", label: "手动" },
];

const SNOOZE_PRESETS: Array<{ key: SnoozePreset; label: string }> = [
  { key: "2h", label: "2 小时后" },
  { key: "today18", label: "今天 18:00" },
  { key: "tomorrow09", label: "明早 09:00" },
  { key: "nextMonday09", label: "下周一 09:00" },
];

export function InboxQueue({
  navigate, setMobilePane, setCollectorsOpen, statusFilter, setStatusFilter, sourceFilter, setSourceFilter,
  quickInput, setQuickInput, expandedItemId, setExpandedItemId, hoveredItemIds,
  setHighlightedActionId, setConvertingItem, itemsAllQuery, projectMap, itemToActionMeta,
  filteredItems, quickCreateMutation, snoozeMutation, dismissMutation, restoreMutation,
  memoryConflicts, adoptMemoryMutation, dismissMemoryMutation,
  roles, skillConflicts, adoptSkillMutation, dismissSkillMutation,
}: ReturnType<typeof useInbox>["queue"]) {
  return (
    <section className="flex min-h-0 flex-1 flex-col bg-background lg:w-[400px] lg:flex-none lg:shrink-0 lg:border-r lg:border-border xl:w-[448px]">
      {/* 快速投入输入框 */}
      <div className="shrink-0 border-b border-border p-2.5">
        <InputGroup className="h-8">
          <InputGroupAddon align="inline-start">
            <Plus className="size-3.5 text-muted-foreground" />
          </InputGroupAddon>
          <InputGroupInput
            value={quickInput}
            onChange={(e) => setQuickInput(e.target.value)}
            placeholder="快速投入线索、贴入链接或想法，回车入箱…"
            aria-label="快速投入线索"
            className="h-8 text-xs"
            disabled={quickCreateMutation.isPending}
            onKeyDown={(e) => {
              if (e.key === "Enter" && quickInput.trim()) {
                e.preventDefault();
                quickCreateMutation.mutate(quickInput);
              }
            }}
          />
          <InputGroupAddon align="inline-end">
            <Kbd>↵</Kbd>
          </InputGroupAddon>
        </InputGroup>
      </div>

      {/* 紧凑筛选栏 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-2.5 py-2">
        <div className="w-28 shrink-0">
          <Select
            items={STATUS_ITEMS}
            value={statusFilter}
            onValueChange={(v) => {
              if (v) setStatusFilter(v);
            }}
          >
            <SelectTrigger size="sm" aria-label="按状态筛选线索" className="min-w-0">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {STATUS_ITEMS.map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>

        <div className="flex items-center gap-1.5">
          <div className="w-28 shrink-0">
            <Select
              items={SOURCE_ITEMS}
              value={sourceFilter}
              onValueChange={(v) => {
                if (v) setSourceFilter(v);
              }}
            >
              <SelectTrigger size="sm" aria-label="按来源筛选线索" className="min-w-0">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {SOURCE_ITEMS.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          <Badge variant="secondary" size="sm" className="font-mono tabular-nums">
            {filteredItems.length}
          </Badge>
        </div>
      </div>

      {/* 线索列表 */}
      <div className="pipa-scroll-thin min-h-0 flex-1 overflow-y-auto">
        {itemsAllQuery.isLoading ? (
          <div className="flex flex-col gap-2 p-3">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : filteredItems.length === 0 ? (
          <Empty className="py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Inbox />
              </EmptyMedia>
              <EmptyTitle>
                {statusFilter === "new" ? "收件箱已清空" : "当前筛选下暂无线索"}
              </EmptyTitle>
              <EmptyDescription>
                新采集或手动投入的线索会出现在这里。
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="outline" size="sm" onClick={() => setCollectorsOpen(true)}>
                <Webhook />
                <span>配置采集源</span>
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <div className="divide-y divide-border">
            {filteredItems.map((item) => {
              if (item.sourceKind === "skill_proposal") {
                return (
                  <div key={item.id} id={`inbox-item-${item.id}`} className="transition-colors hover:bg-accent/30">
                    <SkillProposalCard
                      item={item}
                      roles={roles}
                      compact
                      defaultExpanded={expandedItemId === item.id}
                      conflict={skillConflicts[item.id] ?? null}
                      adopting={
                        adoptSkillMutation.isPending &&
                        adoptSkillMutation.variables?.item.id === item.id
                      }
                      dismissing={
                        dismissSkillMutation.isPending &&
                        dismissSkillMutation.variables?.id === item.id
                      }
                      onAdopt={(it, opts) =>
                        adoptSkillMutation.mutate({ item: it, bindRoleIds: opts?.bindRoleIds })
                      }
                      onDismiss={(it) => dismissSkillMutation.mutate(it)}
                      onOpenDoc={(uri) => void navigate({ to: "/docs", search: { uri } })}
                    />
                  </div>
                );
              }
              if (item.sourceKind === "memory_proposal") {
                return (
                  <div key={item.id} id={`inbox-item-${item.id}`} className="transition-colors hover:bg-accent/30">
                    <MemoryProposalCard
                      item={item}
                      compact
                      defaultExpanded={expandedItemId === item.id}
                      conflict={memoryConflicts[item.id] ?? null}
                      adopting={
                        adoptMemoryMutation.isPending &&
                        adoptMemoryMutation.variables?.id === item.id
                      }
                      dismissing={
                        dismissMemoryMutation.isPending &&
                        dismissMemoryMutation.variables?.id === item.id
                      }
                      onAdopt={(it) => adoptMemoryMutation.mutate(it)}
                      onDismiss={(it) => dismissMemoryMutation.mutate(it)}
                      onOpenDoc={(uri) => void navigate({ to: "/docs", search: { uri } })}
                    />
                  </div>
                );
              }
              const isExpanded = expandedItemId === item.id;
              const isHovered = hoveredItemIds.has(item.id);
              const linkedAction = itemToActionMeta.get(item.id);
              const projTitle = item.suggestedProjectId
                ? (projectMap.get(item.suggestedProjectId)?.title ?? item.suggestedProjectId)
                : null;

              return (
                <div
                  key={item.id}
                  id={`inbox-item-${item.id}`}
                  className={cn(
                    "px-3 py-2.5 transition-colors hover:bg-accent/40",
                    isHovered && "border-l-2 border-l-info bg-info/6 pl-2.5",
                  )}
                >
                  {/* 行 1：来源 + 引用 + 信任边界 + 时间 */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="outline" size="sm">
                      {INBOX_SOURCE_LABEL[item.sourceKind]}
                    </Badge>
                    {item.sourceRef ? (
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {item.sourceRef}
                      </span>
                    ) : null}
                    {item.trustLevel === "human" ? (
                      <Badge variant="secondary" size="sm">
                        人工
                      </Badge>
                    ) : (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Badge variant="warning" size="sm">
                              <ShieldAlert className="size-3" />
                              <span>外部来源</span>
                            </Badge>
                          }
                        />
                        <TooltipPopup>
                          外部入站数据仅作参考，不可直接绕过审批触发高危操作
                        </TooltipPopup>
                      </Tooltip>
                    )}
                    <span className="ms-auto font-mono text-[11px] tabular-nums text-muted-foreground">
                      {item.status === "snoozed" && item.snoozeUntil
                        ? `延后至 ${formatDateTime(item.snoozeUntil)}`
                        : formatRelativeTime(item.createdAt)}
                    </span>
                  </div>

                  {/* 行 2：标题与摘要 */}
                  <button
                    type="button"
                    onClick={() => setExpandedItemId(isExpanded ? null : item.id)}
                    className="mt-1 flex w-full cursor-pointer flex-col gap-0.5 text-left"
                  >
                    <div className="flex items-start gap-1">
                      {isExpanded ? (
                        <ChevronDown className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <ChevronRight className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span className="line-clamp-1 text-[13px] font-medium leading-snug text-foreground">
                        {item.title}
                      </span>
                    </div>
                    {!isExpanded && item.bodyMd ? (
                      <span className="line-clamp-2 pl-4.5 text-xs text-muted-foreground">
                        {item.bodyMd}
                      </span>
                    ) : null}
                  </button>

                  {/* 展开详情 */}
                  {isExpanded ? (
                    <div className="mt-2 flex flex-col gap-2 pl-4.5">
                      {item.bodyMd ? (
                        <div className="whitespace-pre-wrap rounded-md border border-border bg-muted/35 p-2.5 text-xs text-foreground">
                          {item.bodyMd}
                        </div>
                      ) : null}
                      {item.externalUrl ? (
                        <a
                          href={item.externalUrl}
                          title={item.externalUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex w-fit items-center gap-1 font-mono text-[11px] text-info-foreground hover:underline"
                        >
                          <ExternalLink className="size-3 shrink-0" />
                          <span className="max-w-[280px] truncate">{item.externalUrl}</span>
                        </a>
                      ) : null}
                      {item.rawPayload !== null && item.rawPayload !== undefined ? (
                        <CodeBlock
                          code={
                            typeof item.rawPayload === "string"
                              ? item.rawPayload
                              : JSON.stringify(item.rawPayload, null, 2)
                          }
                          language="json"
                          maxLines={10}
                        />
                      ) : null}
                    </div>
                  ) : null}

                  {/* 行 3：归属与快捷动作 */}
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 pl-4.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {projTitle ? (
                        <Badge variant="secondary" size="sm">
                          {projTitle}
                        </Badge>
                      ) : null}
                      {linkedAction ? (
                        <button
                          type="button"
                          onClick={() => {
                            setHighlightedActionId(linkedAction.actionId);
                            setMobilePane("plan");
                            const el = document.getElementById(
                              `plan-action-${linkedAction.actionId}`,
                            );
                            el?.scrollIntoView({ behavior: "smooth", block: "center" });
                          }}
                          className="cursor-pointer font-mono text-[11px] text-info-foreground hover:underline"
                        >
                          #已归入建议 {linkedAction.index}
                        </button>
                      ) : null}
                      {item.promotedTaskId ? (
                        <Link
                          to="/tasks/$taskId"
                          params={{ taskId: item.promotedTaskId }}
                          className="inline-flex items-center gap-0.5 font-mono text-[11px] text-success-foreground no-underline hover:underline"
                        >
                          <span>已转任务</span>
                          <ArrowRight className="size-3" />
                        </Link>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 items-center gap-0.5">
                      {item.status !== "promoted" && (
                        <>
                          <Button
                            variant="outline"
                            size="xs"
                            onClick={() => setConvertingItem(item)}
                          >
                            直转任务
                          </Button>
                          {item.status === "new" || item.status === "planned" ? (
                            <Popover>
                              <PopoverTrigger
                                render={
                                  <Button variant="ghost" size="icon-xs" aria-label="延后处理" />
                                }
                              >
                                <Clock />
                              </PopoverTrigger>
                              <PopoverPopup align="end" className="w-40 p-1">
                                <div className="flex flex-col gap-0.5">
                                  {SNOOZE_PRESETS.map((preset) => (
                                    <button
                                      key={preset.key}
                                      type="button"
                                      onClick={() =>
                                        snoozeMutation.mutate({
                                          id: item.id,
                                          snoozeUntil: buildSnoozePresetTs(preset.key),
                                        })
                                      }
                                      className="flex cursor-pointer items-center rounded-md px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
                                    >
                                      {preset.label}
                                    </button>
                                  ))}
                                </div>
                              </PopoverPopup>
                            </Popover>
                          ) : null}
                          {item.status === "dismissed" || item.status === "snoozed" ? (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    aria-label="恢复待处理"
                                    onClick={() => restoreMutation.mutate(item.id)}
                                  />
                                }
                              >
                                <RotateCcw />
                              </TooltipTrigger>
                              <TooltipPopup>恢复待处理</TooltipPopup>
                            </Tooltip>
                          ) : (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    aria-label="忽略线索"
                                    onClick={() => dismissMutation.mutate(item.id)}
                                  />
                                }
                              >
                                <ArchiveX />
                              </TooltipTrigger>
                              <TooltipPopup>忽略（保留历史记录）</TooltipPopup>
                            </Tooltip>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
