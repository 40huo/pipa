import { flexRender } from "@tanstack/react-table";
import {
  ArrowUpDown,
  CheckCircle2,
  ExternalLink,
  Link2,
  Lock,
  MoreHorizontal,
  ShieldCheck,
} from "lucide-react";
import { Fragment } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { AutonomyBadge } from "@/components/task/TaskAutonomy.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Frame, FramePanel } from "@/components/ui/frame.tsx";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@/components/ui/menu.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table.tsx";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip.tsx";
import { cn } from "@/lib/utils.ts";
import { formatRelativeTime, getTaskStatusMeta } from "../../lib/format.ts";
import { summarizeTaskBlockers } from "../../lib/workflows-view.ts";
import type { useTasks } from "./useTasks.tsx";

export function TaskList({
  navigate, setSelectedTaskId, roleMap, completeMutation, childrenByParentId,
  matchedChildIdsByParent, isParentExpanded, table,
}: ReturnType<typeof useTasks>["list"]) {
  return (
    <Frame>
      <FramePanel className="overflow-x-auto p-0">
        <Table className="min-w-[680px]">
          <TableHeader>
            {table.getHeaderGroups().map((hg) => (
              <TableRow key={hg.id}>
                {hg.headers.map((header) => (
                  <TableHead
                    key={header.id}
                    className={cn(
                      header.id === "status" && "w-[108px]",
                      header.id === "role" && "w-[132px]",
                      header.id === "updatedAt" && "w-[112px] text-right",
                      header.id === "actions" && "w-[120px] text-right",
                    )}
                  >
                    {header.column.getCanSort() ? (
                      <button
                        type="button"
                        onClick={header.column.getToggleSortingHandler()}
                        className="inline-flex cursor-pointer items-center gap-1 hover:text-foreground"
                      >
                        {flexRender(header.column.columnDef.header, header.getContext())}
                        <ArrowUpDown className="size-3 opacity-60" />
                      </button>
                    ) : (
                      flexRender(header.column.columnDef.header, header.getContext())
                    )}
                  </TableHead>
                ))}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {table.getRowModel().rows.map((row) => {
              const kids = childrenByParentId.get(row.original.id) ?? [];
              const expanded = kids.length > 0 && isParentExpanded(row.original.id);
              const matchedKids = matchedChildIdsByParent.get(row.original.id);

              return (
                <Fragment key={row.id}>
                  <TableRow
                    onClick={() => setSelectedTaskId(row.original.id)}
                    className="h-10 cursor-pointer"
                  >
                    {row.getVisibleCells().map((cell) => (
                      <TableCell
                        key={cell.id}
                        className={cn(
                          "py-1.5",
                          cell.column.id === "title" && "max-w-[440px]",
                          cell.column.id === "updatedAt" && "text-right whitespace-nowrap",
                          cell.column.id === "actions" && "text-right whitespace-nowrap",
                        )}
                      >
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </TableCell>
                    ))}
                  </TableRow>
                  {expanded
                    ? kids.map((child) => {
                        const cm = getTaskStatusMeta(child);
                        const cRole = child.roleId ? roleMap.get(child.roleId) : null;
                        const cBlock = summarizeTaskBlockers(child);
                        const isMatched = matchedKids?.has(child.id);
                        return (
                          <TableRow
                            key={child.id}
                            onClick={() => setSelectedTaskId(child.id)}
                            className={cn(
                              "h-9 cursor-pointer bg-muted/20 hover:bg-accent/40",
                              isMatched && "bg-info/6",
                            )}
                          >
                            <TableCell className="py-1">
                              <Badge size="sm" variant={cm.variant}>
                                {cm.label}
                              </Badge>
                            </TableCell>
                            <TableCell className="max-w-[440px] py-1">
                              <div className="flex min-w-0 items-center gap-1.5 border-l border-border pl-4 ml-2.5">
                                {typeof child.stage === "number" ? (
                                  <Badge
                                    size="sm"
                                    variant="outline"
                                    className="shrink-0 font-mono"
                                  >
                                    S{child.stage}
                                  </Badge>
                                ) : null}
                                <span className="truncate text-[13px] text-foreground">
                                  {child.title}
                                </span>
                                {cBlock.stageLabel ? (
                                  <Tooltip>
                                    <TooltipTrigger
                                      render={
                                        <Badge size="sm" variant="warning" className="shrink-0">
                                          <Lock className="size-3" />
                                          <span>{cBlock.stageLabel}</span>
                                        </Badge>
                                      }
                                    />
                                    <TooltipPopup>
                                      {cBlock.stageBlockers.map((b) => b.title).join(" · ")}
                                    </TooltipPopup>
                                  </Tooltip>
                                ) : cBlock.manualLabel ? (
                                  <Badge size="sm" variant="warning" className="shrink-0">
                                    <Link2 className="size-3" />
                                    <span>{cBlock.manualLabel}</span>
                                  </Badge>
                                ) : null}
                                <AutonomyBadge task={child} />
                                {child.requiresHumanReview && child.effectiveAutonomyMode !== "manual" ? (
                                  <Badge size="sm" variant="outline" className="shrink-0">
                                    <ShieldCheck className="size-3" />
                                    <span>人工卡点</span>
                                  </Badge>
                                ) : null}
                              </div>
                            </TableCell>
                            <TableCell className="py-1">
                              <span className="truncate text-xs text-muted-foreground">
                                {cRole?.name ?? "待派"}
                              </span>
                            </TableCell>
                            <TableCell className="py-1 text-right whitespace-nowrap">
                              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                                {formatRelativeTime(child.updatedAt)}
                              </span>
                            </TableCell>
                            <TableCell
                              className="py-1 text-right whitespace-nowrap"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <div className="flex items-center justify-end gap-1">
                                {child.status === "in_review" ? (
                                  <Button
                                    variant={child.requiresHumanReview ? "default" : "outline"}
                                    size="xs"
                                    loading={
                                      completeMutation.isPending &&
                                      completeMutation.variables === child.id
                                    }
                                    onClick={() => completeMutation.mutate(child.id)}
                                  >
                                    <CheckCircle2 />
                                    <span>确认完成</span>
                                  </Button>
                                ) : null}
                                <Menu>
                                  <MenuTrigger
                                    render={
                                      <Button variant="ghost" size="icon-xs" aria-label="子任务操作" />
                                    }
                                  >
                                    <MoreHorizontal />
                                  </MenuTrigger>
                                  <MenuPopup align="end">
                                    <MenuItem onClick={() => setSelectedTaskId(child.id)}>
                                      查看详情与 Trace
                                    </MenuItem>
                                    <MenuItem
                                      onClick={() =>
                                        void navigate({
                                          to: "/tasks/$taskId",
                                          params: { taskId: child.id },
                                        })
                                      }
                                    >
                                      <ExternalLink />
                                      <span>独立页打开</span>
                                    </MenuItem>
                                  </MenuPopup>
                                </Menu>
                              </div>
                            </TableCell>
                          </TableRow>
                        );
                      })
                    : null}
                </Fragment>
              );
            })}
          </TableBody>
        </Table>
      </FramePanel>
    </Frame>
  );
}
