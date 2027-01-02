import { CheckCircle2 } from "lucide-react";
import { Badge } from "@/components/ui/badge.tsx";
import { AutonomyBadge } from "@/components/task/TaskAutonomy.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Card, CardPanel } from "@/components/ui/card.tsx";
import { Frame } from "@/components/ui/frame.tsx";
import { formatRelativeTime, getTaskStatusMeta } from "../../lib/format.ts";
import type { useTasks } from "./useTasks.tsx";

export function TaskBoard({
  setSelectedTaskId, projectMap, roleMap, completeMutation, taskMap, progressByParentId,
  boardColumns,
}: ReturnType<typeof useTasks>["board"]) {
  return (
    <div className="pipa-scroll-thin overflow-x-auto pb-2">
      <div className="flex min-w-[1160px] gap-3">
        {boardColumns.map((col) => (
          <Frame key={col.key} className="min-w-[280px] flex-1 bg-muted/50 p-2">
            <div className="mb-2 flex items-center justify-between px-1.5 pt-0.5">
              <span className="text-xs font-medium text-muted-foreground">{col.title}</span>
              <Badge size="sm" variant="secondary" className="font-mono tabular-nums">
                {col.items.length}
              </Badge>
            </div>
            <div className="flex flex-col gap-2">
              {col.items.map((t) => {
                const sm = getTaskStatusMeta(t);
                const proj = projectMap.get(t.projectId);
                const role = t.roleId ? roleMap.get(t.roleId) : null;
                const prog = progressByParentId.get(t.id);
                const parent = t.parentTaskId ? taskMap.get(t.parentTaskId) : null;
                return (
                  <Card
                    key={t.id}
                    onClick={() => setSelectedTaskId(t.id)}
                    className="cursor-pointer gap-2 py-2.5 transition-colors hover:border-input"
                  >
                    <CardPanel className="flex flex-col gap-1.5 py-0">
                      {parent ? (
                        <div className="truncate text-[11px] text-muted-foreground">
                          ↳ {parent.title}
                          {typeof t.stage === "number" ? ` · S${t.stage}` : ""}
                        </div>
                      ) : null}
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-[11px] text-muted-foreground">
                          {proj?.title ?? t.projectId}
                        </span>
                        <AutonomyBadge task={t} />
                        <Badge size="sm" variant={sm.variant}>
                          {sm.label}
                        </Badge>
                      </div>
                      <div className="line-clamp-2 text-[13px] font-medium text-foreground">
                        {t.title}
                      </div>
                      {prog ? (
                        <div className="flex flex-col gap-1 pt-0.5">
                          <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
                            <div
                              className="h-full rounded-full bg-foreground/70 transition-all"
                              style={{
                                width: `${prog.total > 0 ? Math.round((prog.done / prog.total) * 100) : 0}%`,
                              }}
                            />
                          </div>
                          <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                            {prog.badgeText}
                          </span>
                        </div>
                      ) : null}
                      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                        <span className="truncate">{role?.name ?? "待派"}</span>
                        <span className="shrink-0 font-mono tabular-nums">
                          {formatRelativeTime(t.updatedAt)}
                        </span>
                      </div>
                      {t.status === "in_review" ? (
                        <Button
                          variant="outline"
                          size="xs"
                          className="mt-1 w-full"
                          loading={
                            completeMutation.isPending && completeMutation.variables === t.id
                          }
                          onClick={(e) => {
                            e.stopPropagation();
                            completeMutation.mutate(t.id);
                          }}
                        >
                          <CheckCircle2 />
                          <span>确认完成</span>
                        </Button>
                      ) : null}
                    </CardPanel>
                  </Card>
                );
              })}
            </div>
          </Frame>
        ))}
      </div>
    </div>
  );
}
