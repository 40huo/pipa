// 今日待决页（/now · 聚焦人工拍板、受阻排障、待审汇报与审批门控）
// - 全站唯一强提醒徽标对应页面，仅渲染非空分区；全部清零时展示清爽 EmptyState
// - 严格遵守工程红线：done 确认按钮仅由人工点击触发
import type { ActionGate } from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  MessageSquare,
  RefreshCw,
  ShieldAlert,
  Sparkles,
} from "lucide-react";
import { useMemo } from "react";
import { Alert } from "../components/arc/alert/alert.tsx";
import { Badge } from "../components/arc/badge/badge.tsx";
import { Button } from "../components/arc/button/button.tsx";
import { EmptyState } from "../components/arc/empty-state/empty-state.tsx";
import { Skeleton } from "../components/arc/skeleton/skeleton.tsx";
import { StatusDot } from "../components/arc/status-dot/status-dot.tsx";
import { formatDateTime } from "../lib/format.ts";
import { api, qk } from "../lib/query.ts";
import { rpcCall } from "../lib/rpc.ts";

export function NowPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();

  const snapQuery = useQuery({ queryKey: qk.now(), queryFn: api.now });
  const rolesQuery = useQuery({ queryKey: qk.roles(), queryFn: api.roles });

  const resolveGateMutation = useMutation({
    mutationFn: (input: { gate: ActionGate; decision: "approved" | "rejected" }) =>
      rpcCall(
        "gates.resolve",
        {
          gateId: input.gate.id,
          payloadHash: input.gate.payloadHash,
          decision: input.decision,
          expectedGoalRevision: input.gate.goalRevision,
        },
        { mutate: true },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.now() });
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
    },
  });

  const completeTaskMutation = useMutation({
    mutationFn: (taskId: string) =>
      rpcCall("tasks.complete", { id: taskId, actor: "human" }, { mutate: true }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.now() });
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
    },
  });

  const ruleMutation = useMutation({
    mutationFn: (input: { id: string; approve: boolean }) =>
      rpcCall(
        input.approve ? "rules.approve" : "rules.reject",
        { id: input.id, actor: "human" },
        { mutate: true },
      ),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.now() }),
  });

  const snap = snapQuery.data;
  const roleMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of rolesQuery.data ?? []) map.set(r.id, r.name);
    return map;
  }, [rolesQuery.data]);

  const projectMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of snap?.projects ?? []) map.set(p.id, p.title);
    return map;
  }, [snap?.projects]);

  const needsHumanTasks = useMemo(
    () =>
      (snap?.pendingTasks ?? []).filter(
        (t) => t.status === "waiting" && t.waitReason === "needs_human",
      ),
    [snap?.pendingTasks],
  );
  const failedTasks = useMemo(
    () =>
      (snap?.pendingTasks ?? []).filter(
        (t) => t.status === "waiting" && t.waitReason === "failed",
      ),
    [snap?.pendingTasks],
  );
  const reviewTasks = useMemo(
    () => (snap?.pendingTasks ?? []).filter((t) => t.status === "in_review"),
    [snap?.pendingTasks],
  );

  const totalPending =
    (snap?.gates.length ?? 0) +
    needsHumanTasks.length +
    failedTasks.length +
    reviewTasks.length +
    (snap?.pendingReports.length ?? 0) +
    (snap?.proposedRules.length ?? 0) +
    (snap?.unknownReceipts.length ?? 0) +
    (snap?.auditAlerts.length ?? 0);

  const bg = snap?.backgroundSummary;

  return (
    <div className="h-full overflow-y-auto pipa-scroll-thin">
      <div className="mx-auto max-w-[960px] space-y-6 px-4 py-6 sm:px-7">
        {/* 页头 */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5">
            <h1 className="font-[var(--font-display)] text-xl font-medium text-[var(--foreground)]">
              今日待决
            </h1>
            <p className="text-sm text-[var(--text-secondary)]">
              仅列出真正需要你拍板、审批或排查的事项
            </p>
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void qc.invalidateQueries({ queryKey: qk.now() })}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>刷新快照</span>
          </Button>
        </div>

        {snapQuery.error ? (
          <Alert tone="danger" title="加载待决快照失败">
            {snapQuery.error instanceof Error ? snapQuery.error.message : String(snapQuery.error)}
          </Alert>
        ) : null}

        {snapQuery.isLoading ? (
          <div className="space-y-4">
            <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5">
              <Skeleton lines={3} />
            </div>
            <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5">
              <Skeleton lines={3} />
            </div>
          </div>
        ) : totalPending === 0 ? (
          <EmptyState
            icon={<Sparkles className="h-5 w-5" />}
            title="今日全部清零"
            description="目前没有需要你介入的审批、受阻任务或待验收成果。"
            action={
              <Button variant="secondary" onClick={() => void navigate({ to: "/chat" })}>
                <MessageSquare className="h-4 w-4" />
                <span>打开对话</span>
              </Button>
            }
          />
        ) : (
          <div className="space-y-6">
            {/* 1. Action Gates 待批准操作 */}
            {snap && snap.gates.length > 0 ? (
              <section className="space-y-2.5">
                <div className="flex items-center gap-2">
                  <h2 className="text-sm font-medium text-[var(--foreground)]">待批准操作</h2>
                  <Badge size="sm" tone="danger">
                    <span className="pipa-num">{snap.gates.length}</span>
                  </Badge>
                </div>
                <div className="divide-y divide-[var(--border-subtle)] rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
                  {snap.gates.map((gate) => (
                    <div key={gate.id} className="space-y-2.5 p-4">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <ShieldAlert className="h-4 w-4 shrink-0 text-[var(--warning)]" />
                            <span className="text-sm font-medium text-[var(--foreground)]">
                              {gate.title}
                            </span>
                            <Badge size="sm" tone="warning">
                              {gate.kind === "approve" ? "外部动作审批" : "请求人工接管"}
                            </Badge>
                          </div>
                          <div className="text-xs text-[var(--text-secondary)]">
                            {projectMap.get(gate.projectId) ?? gate.projectId} ·{" "}
                            {formatDateTime(gate.createdAt)}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <Button
                            variant="secondary"
                            size="sm"
                            loading={resolveGateMutation.isPending}
                            onClick={() =>
                              resolveGateMutation.mutate({ gate, decision: "rejected" })
                            }
                          >
                            拒绝
                          </Button>
                          <Button
                            variant="primary"
                            size="sm"
                            loading={resolveGateMutation.isPending}
                            onClick={() =>
                              resolveGateMutation.mutate({ gate, decision: "approved" })
                            }
                          >
                            批准执行
                          </Button>
                        </div>
                      </div>
                      {gate.preview ? (
                        <div className="pipa-mono whitespace-pre-wrap rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-muted)] p-3 text-xs text-[var(--text-secondary)]">
                          {gate.preview}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              </section>
            ) : null}

            {/* 2. 需要你介入 */}
            {needsHumanTasks.length > 0 ? (
              <section className="space-y-2.5">
                <div className="flex items-center gap-2">
                  <h2 className="text-sm font-medium text-[var(--foreground)]">需要你介入</h2>
                  <Badge size="sm" tone="warning">
                    <span className="pipa-num">{needsHumanTasks.length}</span>
                  </Badge>
                </div>
                <div className="divide-y divide-[var(--border-subtle)] rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
                  {needsHumanTasks.map((t) => (
                    <div
                      key={t.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="truncate text-sm font-medium text-[var(--foreground)]">
                          {t.title}
                        </div>
                        <div className="truncate text-xs text-[var(--text-secondary)]">
                          {projectMap.get(t.projectId) ?? t.projectId} ·{" "}
                          {t.waitSummary || t.note || "等待人工补充信息或拍板"}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() =>
                            void navigate({ to: "/tasks/$taskId", params: { taskId: t.id } })
                          }
                        >
                          查看详情
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}

            {/* 3. 执行受阻 */}
            {failedTasks.length > 0 ? (
              <section className="space-y-2.5">
                <div className="flex items-center gap-2">
                  <h2 className="text-sm font-medium text-[var(--foreground)]">执行受阻</h2>
                  <Badge size="sm" tone="danger">
                    <span className="pipa-num">{failedTasks.length}</span>
                  </Badge>
                </div>
                <div className="divide-y divide-[var(--border-subtle)] rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
                  {failedTasks.map((t) => (
                    <div
                      key={t.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center gap-2">
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--danger)]" />
                          <span className="truncate text-sm font-medium text-[var(--foreground)]">
                            {t.title}
                          </span>
                        </div>
                        <div className="truncate text-xs text-[var(--danger)]">
                          {t.lastFailureSummary || "执行出错，点击查看 Trace 排查"}
                        </div>
                      </div>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() =>
                          void navigate({ to: "/tasks/$taskId", params: { taskId: t.id } })
                        }
                      >
                        查看 Trace 排障
                      </Button>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}

            {/* 4. 待验收成果 */}
            {reviewTasks.length > 0 ? (
              <section className="space-y-2.5">
                <div className="flex items-center gap-2">
                  <h2 className="text-sm font-medium text-[var(--foreground)]">待验收成果</h2>
                  <Badge size="sm" tone="info">
                    <span className="pipa-num">{reviewTasks.length}</span>
                  </Badge>
                </div>
                <div className="divide-y divide-[var(--border-subtle)] rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
                  {reviewTasks.map((t) => (
                    <div
                      key={t.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="truncate text-sm font-medium text-[var(--foreground)]">
                          {t.title}
                        </div>
                        <div className="truncate text-xs text-[var(--text-secondary)]">
                          {projectMap.get(t.projectId) ?? t.projectId} ·{" "}
                          {t.roleId ? roleMap.get(t.roleId) ?? t.roleId : "主管"}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            void navigate({ to: "/tasks/$taskId", params: { taskId: t.id } })
                          }
                        >
                          查看
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          loading={completeTaskMutation.isPending}
                          onClick={() => completeTaskMutation.mutate(t.id)}
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          <span>确认完成</span>
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}

            {/* 5. 待审周期汇报（仅存在时渲染） */}
            {snap && snap.pendingReports.length > 0 ? (
              <section className="space-y-2.5">
                <h2 className="text-sm font-medium text-[var(--foreground)]">待审周期汇报</h2>
                <div className="divide-y divide-[var(--border-subtle)] rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
                  {snap.pendingReports.map((r) => (
                    <div
                      key={r.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
                    >
                      <div className="min-w-0">
                        <div className="text-sm font-medium text-[var(--foreground)]">
                          {r.periodKey}
                        </div>
                        <div className="pipa-mono text-xs text-[var(--text-muted)]">{r.docUri}</div>
                      </div>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => void navigate({ to: "/docs", search: { uri: r.docUri } })}
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        <span>打开审阅</span>
                      </Button>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}

            {/* 6. 审阅口径提议 */}
            {snap && snap.proposedRules.length > 0 ? (
              <section className="space-y-2.5">
                <h2 className="text-sm font-medium text-[var(--foreground)]">长期口径提议</h2>
                <div className="divide-y divide-[var(--border-subtle)] rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
                  {snap.proposedRules.map((rule) => (
                    <div
                      key={rule.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="text-sm font-medium text-[var(--foreground)]">
                          {rule.title}
                        </div>
                        <div className="text-xs text-[var(--text-secondary)]">{rule.ruleText}</div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => ruleMutation.mutate({ id: rule.id, approve: false })}
                        >
                          忽略
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => ruleMutation.mutate({ id: rule.id, approve: true })}
                        >
                          采纳
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}

            {/* 7. 未知外部回执 */}
            {snap && snap.unknownReceipts.length > 0 ? (
              <Alert tone="danger" title={`存在 ${snap.unknownReceipts.length} 条未知外部回执`}>
                为防止重复外发，系统已暂停自动重试，请前往任务或审计日志人工确认。
              </Alert>
            ) : null}
          </div>
        )}

        {/* 页底静默脉冲条 */}
        {bg && (bg.runningTasks > 0 || bg.watchingTasks > 0 || bg.holdingUpdatesCount > 0) ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-muted)] px-4 py-2.5 text-xs">
            <div className="flex items-center gap-2 text-[var(--text-secondary)]">
              <StatusDot status="online" showLabel={false} size="sm" pulse />
              <span className="pipa-num">
                后台静默运行中：{bg.runningTasks} 项执行中 · {bg.watchingTasks} 项外部监听
                {bg.holdingUpdatesCount > 0 ? ` · ${bg.holdingUpdatesCount} 条暂存进展` : ""}
              </span>
            </div>
            <Button variant="ghost" size="sm" onClick={() => void navigate({ to: "/tasks" })}>
              查看任务台账
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
