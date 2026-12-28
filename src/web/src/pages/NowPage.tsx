// 页面 1：今日待决（Now），基于 UIArc Pro 组件与语义令牌
// v3.3 精准分区：需要你介入（needs_human/超时节点）· 执行受阻（failed）· 待验收成果（in_review）·
// 待审周期汇报 · 带 taskTitle 关联的 Action Gate · 长期口径提议 · 未知回执 · 漏档告警 + 页底后台静默脉冲条
import type { AgentRole, NowSnapshot, Task } from "@pipa/protocol";
import {
  Activity,
  AlertOctagon,
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  BookCheck,
  Bot,
  CheckCircle2,
  ClipboardCheck,
  FileText,
  Hand,
  MessageSquare,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  XCircle,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Alert } from "../components/arc/alert/alert.tsx";
import { Badge } from "../components/arc/badge/badge.tsx";
import { Button } from "../components/arc/button/button.tsx";
import { EmptyState } from "../components/arc/empty-state/empty-state.tsx";
import { formatDateTime, formatRelativeTime, getTaskStatusMeta } from "../lib/format.ts";
import { rpcCall } from "../lib/rpc.ts";

interface NowPageProps {
  snapshot: NowSnapshot | null;
  roles: AgentRole[];
  loading: boolean;
  onRefresh: () => Promise<void>;
  onOpenDoc: (uri: string) => void;
  onOpenTask: (taskId: string) => void;
  onOpenTasks: (projectId?: string) => void;
  onAskConcierge: (opts?: { projectId?: string; draft?: string }) => void;
}

export function NowPage({
  snapshot,
  roles,
  loading,
  onRefresh,
  onOpenDoc,
  onOpenTask,
  onOpenTasks,
  onAskConcierge,
}: NowPageProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: "success" | "danger"; text: string } | null>(
    null,
  );

  const projectMap = useMemo(
    () => new Map((snapshot?.projects ?? []).map((p) => [p.id, p])),
    [snapshot?.projects],
  );
  const roleMap = useMemo(
    () => new Map(roles.flatMap((r) => [[r.id, r], [r.slug, r]])),
    [roles],
  );

  const runAction = async (id: string, fn: () => Promise<void>, okText: string) => {
    setBusyId(id);
    setFeedback(null);
    try {
      await fn();
      setFeedback({ tone: "success", text: okText });
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: "danger",
        text: `操作失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setBusyId(null);
    }
  };

  // 将后端收窄后的 pendingTasks 拆为「需要你介入 / 执行受阻 / 待验收成果」三类清晰分区
  const { needsHumanTasks, failedTasks, inReviewTasks } = useMemo(() => {
    const all = snapshot?.pendingTasks ?? [];
    const needsHuman: Task[] = [];
    const failed: Task[] = [];
    const inReview: Task[] = [];
    for (const t of all) {
      if (t.status === "in_review") {
        inReview.push(t);
      } else if (t.waitReason === "failed") {
        failed.push(t);
      } else {
        needsHuman.push(t);
      }
    }
    return { needsHumanTasks: needsHuman, failedTasks: failed, inReviewTasks: inReview };
  }, [snapshot?.pendingTasks]);

  const pendingCount =
    (snapshot?.pendingTasks?.length ?? 0) +
    (snapshot?.pendingReports.length ?? 0) +
    (snapshot?.gates.length ?? 0) +
    (snapshot?.proposedRules.length ?? 0) +
    (snapshot?.unknownReceipts.length ?? 0) +
    (snapshot?.auditAlerts.length ?? 0);

  const bgSummary = snapshot?.backgroundSummary;
  const bgPulseSegments = useMemo(() => {
    if (!bgSummary) return [];
    const segs: string[] = [];
    if (bgSummary.runningTasks > 0) segs.push(`${bgSummary.runningTasks} 项执行中`);
    if (bgSummary.watchingTasks > 0) {
      segs.push(`${bgSummary.watchingTasks} 项等待外部事件（自动唤醒）`);
    }
    if (bgSummary.runnerWaitingTasks > 0) {
      segs.push(`${bgSummary.runnerWaitingTasks} 项等待节点重连`);
    }
    if (bgSummary.holdingUpdatesCount > 0) {
      segs.push(`${bgSummary.holdingUpdatesCount} 条进展暂存待合并`);
    }
    return segs;
  }, [bgSummary]);

  return (
    <div className="mx-auto max-w-5xl px-4 py-6 sm:px-6">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[20px] font-medium text-[var(--foreground)]">今日待决</h1>
          <p className="mt-1 text-[13px] text-[var(--text-secondary)]">
            克制打扰：仅汇聚需要你介入拍板、处理受阻或验收锁版的事项，后台流转与外部监听默认静默。
          </p>
        </div>
        <Button
          variant="secondary"
          size="sm"
          loading={loading}
          onClick={() => void onRefresh()}
        >
          <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
          刷新快照
        </Button>
      </div>

      {feedback && (
        <div className="mb-4">
          <Alert
            tone={feedback.tone}
            title={feedback.text}
            onDismiss={() => setFeedback(null)}
          />
        </div>
      )}

      {pendingCount === 0 && !loading && (
        <div className="pipa-surface p-8">
          <EmptyState
            icon={<CheckCircle2 className="h-6 w-6" strokeWidth={1.75} aria-hidden="true" />}
            title="今日全部清零，暂无待决事项"
            description="后台任务推进、外部事件监听与定时巡检均在静默运行，仅在需要你介入或交付验收时浮出至此。"
          />
        </div>
      )}

      <div className="space-y-6">
        {/* 1. 需要你介入（needs_human / 超时节点等待） */}
        {needsHumanTasks.length > 0 && (
          <section className="pipa-surface p-5">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[14px] font-medium text-[var(--foreground)]">
                <Hand
                  className="h-4 w-4 text-[var(--warning)]"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <span>需要你介入（Needs you）</span>
                <Badge size="sm" tone="warning">
                  <span className="pipa-num">{needsHumanTasks.length}</span>
                </Badge>
              </div>
              <span className="text-[12px] text-[var(--text-muted)]">
                缺人澄清、外部监听超时或节点离线超限，需要补充决策
              </span>
            </div>

            <div className="divide-y divide-[var(--border-subtle)]">
              {needsHumanTasks.map((task) => {
                const stMeta = getTaskStatusMeta(task);
                const proj = projectMap.get(task.projectId);
                const role = task.roleId ? roleMap.get(task.roleId) : undefined;
                const detailText = task.waitSummary || task.note;
                return (
                  <div
                    key={task.id}
                    className="flex flex-wrap items-start justify-between gap-3 py-3.5 first:pt-0 last:pb-0"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge size="sm" tone={stMeta.tone} dot>
                          {stMeta.label}
                        </Badge>
                        <button
                          type="button"
                          onClick={() => onOpenTask(task.id)}
                          className="truncate text-left text-[14px] font-medium text-[var(--foreground)] hover:text-[var(--accent)]"
                        >
                          {task.title}
                        </button>
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                        <span>{proj?.title ?? task.projectId}</span>
                        {role && (
                          <Badge size="sm" tone="neutral">
                            <Bot className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                            {role.name}
                          </Badge>
                        )}
                        <span
                          className="pipa-num text-[var(--text-muted)]"
                          title={formatDateTime(task.updatedAt)}
                        >
                          更新于 {formatRelativeTime(task.updatedAt)}
                        </span>
                      </div>
                      {detailText && (
                        <p className="mt-2 rounded-[var(--radius-control)] bg-[var(--surface-muted)] px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)]">
                          {detailText}
                        </p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {task.docUri && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => onOpenDoc(task.docUri)}
                        >
                          <FileText className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                          打开文档
                        </Button>
                      )}
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() =>
                          onAskConcierge({
                            projectId: task.projectId,
                            draft: `关于任务「${task.title}」：`,
                          })
                        }
                      >
                        <MessageSquare className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                        回复总管家
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={() => onOpenTask(task.id)}
                      >
                        详情与重跑
                        <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* 2. 执行受阻（failed，总管家无法自恢复） */}
        {failedTasks.length > 0 && (
          <section className="pipa-surface p-5">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[14px] font-medium text-[var(--foreground)]">
                <AlertOctagon
                  className="h-4 w-4 text-[var(--danger)]"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <span>执行受阻（Failed）</span>
                <Badge size="sm" tone="danger">
                  <span className="pipa-num">{failedTasks.length}</span>
                </Badge>
              </div>
              <span className="text-[12px] text-[var(--text-muted)]">
                自动重试未恢复或监听失败熔断，可换角重跑或取消
              </span>
            </div>

            <div className="divide-y divide-[var(--border-subtle)]">
              {failedTasks.map((task) => {
                const proj = projectMap.get(task.projectId);
                const role = task.roleId ? roleMap.get(task.roleId) : undefined;
                const failText =
                  task.lastFailureSummary || task.waitSummary || task.note || "执行失败，请进入任务抽屉查看留档。";
                return (
                  <div
                    key={task.id}
                    className="flex flex-wrap items-start justify-between gap-3 py-3.5 first:pt-0 last:pb-0"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge size="sm" tone="danger" dot>
                          执行受阻
                        </Badge>
                        <button
                          type="button"
                          onClick={() => onOpenTask(task.id)}
                          className="truncate text-left text-[14px] font-medium text-[var(--foreground)] hover:text-[var(--accent)]"
                        >
                          {task.title}
                        </button>
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                        <span>{proj?.title ?? task.projectId}</span>
                        {role && (
                          <Badge size="sm" tone="neutral">
                            <Bot className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                            {role.name}
                          </Badge>
                        )}
                        <span
                          className="pipa-num text-[var(--text-muted)]"
                          title={formatDateTime(task.updatedAt)}
                        >
                          {formatRelativeTime(task.updatedAt)}
                        </span>
                      </div>
                      <p className="mt-2 rounded-[var(--radius-control)] bg-[var(--surface-muted)] px-2.5 py-1.5 text-[12px] text-[var(--danger)]">
                        {failText}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {task.docUri && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => onOpenDoc(task.docUri)}
                        >
                          <FileText className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                          打开文档
                        </Button>
                      )}
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={() => onOpenTask(task.id)}
                      >
                        排查并重跑
                        <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* 3. 待验收成果（in_review） */}
        {inReviewTasks.length > 0 && (
          <section className="pipa-surface p-5">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[14px] font-medium text-[var(--foreground)]">
                <ClipboardCheck
                  className="h-4 w-4 text-[var(--warning)]"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <span>待验收成果</span>
                <Badge size="sm" tone="warning">
                  <span className="pipa-num">{inReviewTasks.length}</span>
                </Badge>
              </div>
              <span className="text-[12px] text-[var(--text-muted)]">
                Agent 最高推进至待审，Done 归人拍板并滚入周期汇报
              </span>
            </div>

            <div className="divide-y divide-[var(--border-subtle)]">
              {inReviewTasks.map((task) => {
                const proj = projectMap.get(task.projectId);
                const role = task.roleId ? roleMap.get(task.roleId) : undefined;
                return (
                  <div
                    key={task.id}
                    className="flex flex-wrap items-start justify-between gap-3 py-3.5 first:pt-0 last:pb-0"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge size="sm" tone="warning" dot>
                          待审
                        </Badge>
                        <button
                          type="button"
                          onClick={() => onOpenTask(task.id)}
                          className="truncate text-left text-[14px] font-medium text-[var(--foreground)] hover:text-[var(--accent)]"
                        >
                          {task.title}
                        </button>
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                        <span>{proj?.title ?? task.projectId}</span>
                        {role && (
                          <Badge size="sm" tone="neutral">
                            <Bot className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                            {role.name}
                          </Badge>
                        )}
                        <span
                          className="pipa-num text-[var(--text-muted)]"
                          title={formatDateTime(task.updatedAt)}
                        >
                          更新于 {formatRelativeTime(task.updatedAt)}
                        </span>
                      </div>
                      {task.note && (
                        <p className="mt-2 rounded-[var(--radius-control)] bg-[var(--surface-muted)] px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)]">
                          备注：{task.note}
                        </p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {task.docUri && (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => onOpenDoc(task.docUri)}
                        >
                          <FileText className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                          打开文档
                        </Button>
                      )}
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => onOpenTask(task.id)}
                      >
                        详情与重跑
                        <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        loading={busyId === task.id}
                        onClick={() =>
                          void runAction(
                            task.id,
                            () => rpcCall("tasks.complete", { id: task.id }, { mutate: true }),
                            `已人工确认完成（Done）：${task.title}`,
                          )
                        }
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                        确认 Done
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* 4. 待审周期汇报 */}
        {(snapshot?.pendingReports.length ?? 0) > 0 && (
          <section className="pipa-surface p-5">
            <div className="mb-3 flex items-center gap-2 text-[14px] font-medium text-[var(--foreground)]">
              <BookCheck
                className="h-4 w-4 text-[var(--accent)]"
                strokeWidth={1.75}
                aria-hidden="true"
              />
              <span>待审周期汇报</span>
              <Badge size="sm" tone="info">
                <span className="pipa-num">{snapshot!.pendingReports.length}</span>
              </Badge>
            </div>
            <div className="divide-y divide-[var(--border-subtle)]">
              {snapshot!.pendingReports.map((rep) => (
                <div
                  key={rep.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[14px] font-medium text-[var(--foreground)]">
                        {rep.periodKey}
                      </span>
                      <Badge size="sm" tone="warning">
                        {rep.status === "in_review" ? "待你审阅锁版" : "草稿中"}
                      </Badge>
                      {rep.auditResult && !rep.auditResult.clean && (
                        <Badge size="sm" tone="danger">
                          <span className="pipa-num">{rep.auditResult.gaps.length}</span> 项核对提醒
                        </Badge>
                      )}
                    </div>
                    <p className="pipa-mono mt-0.5 truncate text-[12px] text-[var(--text-muted)]">
                      {rep.docUri}
                    </p>
                  </div>
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => onOpenDoc(rep.docUri)}
                  >
                    <FileText className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                    去文档审阅锁版
                  </Button>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* 5. 待拍板 Action Gate 门控（含关联任务标题，与待决任务自动去重） */}
        {(snapshot?.gates.length ?? 0) > 0 && (
          <section className="pipa-surface p-5">
            <div className="mb-3 flex items-center gap-2 text-[14px] font-medium text-[var(--foreground)]">
              <ShieldAlert
                className="h-4 w-4 text-[var(--danger)]"
                strokeWidth={1.75}
                aria-hidden="true"
              />
              <span>外部不可逆动作审批（Action Gate）</span>
              <Badge size="sm" tone="danger">
                <span className="pipa-num">{snapshot!.gates.length}</span>
              </Badge>
            </div>
            <div className="space-y-3">
              {snapshot!.gates.map((gate) => (
                <div key={gate.id} className="pipa-surface-muted p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[14px] font-medium text-[var(--foreground)]">
                          {gate.title}
                        </span>
                        <Badge size="sm" tone="neutral">
                          <span className="pipa-mono">
                            goal v{gate.goalRevision} · #{gate.payloadHash.slice(0, 8)}
                          </span>
                        </Badge>
                      </div>
                      {gate.taskTitle && (
                        <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                          <span>
                            关联任务：
                            <strong className="font-medium text-[var(--foreground)]">
                              {gate.taskTitle}
                            </strong>
                          </span>
                          <button
                            type="button"
                            onClick={() => onOpenTasks(gate.projectId)}
                            className="inline-flex items-center gap-0.5 text-[var(--accent)] hover:underline"
                          >
                            查看任务台账
                            <ArrowUpRight className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                          </button>
                        </div>
                      )}
                      <p className="mt-1.5 text-[13px] text-[var(--text-secondary)]">
                        {gate.preview}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        variant="primary"
                        size="sm"
                        loading={busyId === gate.id}
                        onClick={() =>
                          void runAction(
                            gate.id,
                            () =>
                              rpcCall(
                                "gates.resolve",
                                {
                                  gateId: gate.id,
                                  payloadHash: gate.payloadHash,
                                  decision: "approved",
                                },
                                { mutate: true },
                              ),
                            `已批准并触发执行：${gate.title}`,
                          )
                        }
                      >
                        <ShieldCheck className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                        批准执行
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busyId === gate.id}
                        onClick={() =>
                          void runAction(
                            gate.id,
                            () =>
                              rpcCall(
                                "gates.resolve",
                                {
                                  gateId: gate.id,
                                  payloadHash: gate.payloadHash,
                                  decision: "rejected",
                                  resolution: "用户在 Now 页面拒绝",
                                },
                                { mutate: true },
                              ),
                            `已拒绝：${gate.title}`,
                          )
                        }
                      >
                        <XCircle className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                        拒绝
                      </Button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* 6. 长期口径规则提议 */}
        {(snapshot?.proposedRules.length ?? 0) > 0 && (
          <section className="pipa-surface p-5">
            <div className="mb-3 flex items-center gap-2 text-[14px] font-medium text-[var(--foreground)]">
              <Sparkles
                className="h-4 w-4 text-[var(--accent)]"
                strokeWidth={1.75}
                aria-hidden="true"
              />
              <span>长期口径规则提议</span>
              <Badge size="sm" tone="info">
                <span className="pipa-num">{snapshot!.proposedRules.length}</span>
              </Badge>
            </div>
            <div className="space-y-3">
              {snapshot!.proposedRules.map((rule) => (
                <div
                  key={rule.id}
                  className="pipa-surface-muted flex flex-wrap items-start justify-between gap-3 p-4"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[14px] font-medium text-[var(--foreground)]">
                        {rule.title}
                      </span>
                      <Badge size="sm" tone="info">
                        {rule.scope}
                      </Badge>
                      <span className="pipa-num text-[12px] text-[var(--text-muted)]">
                        已出现 {rule.occurrences} 次
                      </span>
                    </div>
                    <p className="mt-1.5 text-[13px] text-[var(--text-secondary)]">
                      {rule.ruleText}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      variant="primary"
                      size="sm"
                      loading={busyId === rule.id}
                      onClick={() =>
                        void runAction(
                          rule.id,
                          () => rpcCall("rules.approve", { id: rule.id }, { mutate: true }),
                          `已升格为长期生效口径：${rule.title}`,
                        )
                      }
                    >
                      采纳口径
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busyId === rule.id}
                      onClick={() =>
                        void runAction(
                          rule.id,
                          () => rpcCall("rules.reject", { id: rule.id }, { mutate: true }),
                          `已忽略口径提议：${rule.title}`,
                        )
                      }
                    >
                      忽略
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* 7. 未知外部回执（unknown_halt，自动重发 0 次） */}
        {(snapshot?.unknownReceipts.length ?? 0) > 0 && (
          <section className="pipa-surface p-5">
            <div className="mb-3 flex items-center gap-2 text-[14px] font-medium text-[var(--foreground)]">
              <AlertTriangle
                className="h-4 w-4 text-[var(--danger)]"
                strokeWidth={1.75}
                aria-hidden="true"
              />
              <span>待核实外部回执（unknown_halt · 自动重发 0 次）</span>
              <Badge size="sm" tone="danger">
                <span className="pipa-num">{snapshot!.unknownReceipts.length}</span>
              </Badge>
            </div>
            <div className="space-y-3">
              {snapshot!.unknownReceipts.map((rcpt) => (
                <div
                  key={rcpt.id}
                  className="pipa-surface-muted flex flex-wrap items-center justify-between gap-3 p-4"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-[14px] font-medium text-[var(--foreground)]">
                      {rcpt.action} ·{" "}
                      <span className="pipa-mono text-[12px] text-[var(--text-muted)]">
                        gate={rcpt.gateId}
                      </span>
                    </div>
                    <p className="mt-1 text-[12px] text-[var(--danger)]">
                      {rcpt.lastError || "外部响应超时，送达状态未知，已停止自动重试。"}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      variant="primary"
                      size="sm"
                      loading={busyId === rcpt.id}
                      onClick={() =>
                        void runAction(
                          rcpt.id,
                          () =>
                            rpcCall(
                              "receipts.reconcile",
                              {
                                receiptId: rcpt.id,
                                deliveryStatus: "delivered",
                                externalRef: "human-verified",
                              },
                              { mutate: true },
                            ),
                          "已人工核实收敛为「已送达」",
                        )
                      }
                    >
                      确认已送达
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busyId === rcpt.id}
                      onClick={() =>
                        void runAction(
                          rcpt.id,
                          () =>
                            rpcCall(
                              "receipts.reconcile",
                              {
                                receiptId: rcpt.id,
                                deliveryStatus: "failed",
                                note: "人工核实未送达",
                              },
                              { mutate: true },
                            ),
                          "已人工核实收敛为「失败」",
                        )
                      }
                    >
                      确认失败
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* 8. 0-Token 漏档告警 */}
        {(snapshot?.auditAlerts.length ?? 0) > 0 && (
          <section className="pipa-surface p-5">
            <div className="mb-3 flex items-center gap-2 text-[14px] font-medium text-[var(--foreground)]">
              <AlertTriangle
                className="h-4 w-4 text-[var(--warning)]"
                strokeWidth={1.75}
                aria-hidden="true"
              />
              <span>0-Token 漏档与结构核对告警</span>
              <Badge size="sm" tone="warning">
                <span className="pipa-num">{snapshot!.auditAlerts.length}</span>
              </Badge>
            </div>
            <div className="space-y-2.5">
              {snapshot!.auditAlerts.map((alert) => (
                <div key={alert.reportId} className="pipa-surface-muted p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[14px] font-medium text-[var(--foreground)]">
                      {alert.periodKey}
                    </span>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => onOpenDoc(alert.docUri)}
                    >
                      打开补证
                      <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                    </Button>
                  </div>
                  <ul className="mt-1.5 space-y-1 text-[12px] text-[var(--text-secondary)]">
                    {alert.gaps.map((g, i) => (
                      <li key={i}>• {g.message}</li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>

      {/* 页底常驻 1 行低对比度「后台静默推进中」脉冲摘要（清零空态亦保留） */}
      {bgSummary && (
        <footer
          aria-label="后台静默推进摘要"
          className="pipa-surface-muted mt-6 flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-[12px] text-[var(--text-secondary)]"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Activity
              className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <span className="truncate">
              {bgPulseSegments.length > 0 ? (
                <>
                  <span className="font-medium text-[var(--foreground)]">后台静默推进中：</span>
                  <span className="pipa-num">{bgPulseSegments.join(" · ")}</span>
                </>
              ) : (
                <span className="text-[var(--text-muted)]">
                  后台静默推进就绪 · 当前无进行中的自动流转或外部事件监听
                </span>
              )}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {bgSummary.holdingUpdatesCount > 0 && (
              <Button variant="ghost" size="sm" onClick={() => onAskConcierge()}>
                查看暂存进展
              </Button>
            )}
            <Button variant="ghost" size="sm" onClick={() => onOpenTasks("")}>
              查看任务台账
              <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            </Button>
          </div>
        </footer>
      )}
    </div>
  );
}
