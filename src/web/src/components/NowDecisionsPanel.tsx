// 今日待决拍板面板（内嵌于 /inbox?view=decisions，原 /now 重定向至此）
import type { ActionGate, ActionGateGrantScope, InboxItem } from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Inbox,
  MessageSquare,
  ShieldAlert,
  Sparkles,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx";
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
import { Frame, FrameHeader, FramePanel, FrameTitle } from "@/components/ui/frame.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { toastManager } from "@/components/ui/toast.tsx";
import { errorMessage } from "@/lib/utils.ts";
import {
  MemoryProposalCard,
  type MemoryProposalConflict,
} from "../components/MemoryProposalCard.tsx";
import {
  SkillProposalCard,
  type SkillProposalConflict,
} from "../components/SkillProposalCard.tsx";
import { StatusDot } from "../components/StatusDot.tsx";
import { formatDateTime } from "../lib/format.ts";
import { api, qk } from "../lib/query.ts";
import { rpcCall } from "../lib/rpc.ts";
import { computeDecisionCount } from "../lib/workflows-view.ts";

interface NowDecisionsPanelProps {
  onOpenInboxPlan?: () => void;
}

export function canGrantTaskSimilar(gate: ActionGate): boolean {
  return Boolean(gate.businessTaskId && gate.scopeSummary);
}

export interface ActionGateCardProps {
  gate: ActionGate;
  projectTitle: string;
  pending?: boolean;
  onResolve: (input: {
    gate: ActionGate;
    decision: "approved" | "rejected";
    grantScope?: ActionGateGrantScope;
  }) => void;
}

export function ActionGateCard({
  gate,
  projectTitle,
  pending = false,
  onResolve,
}: ActionGateCardProps) {
  const supportsTaskSimilar = canGrantTaskSimilar(gate);
  return (
    <div className="flex flex-col gap-2.5 p-4" data-testid="action-gate-card">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldAlert className="size-4 shrink-0 text-warning-foreground" />
            <span className="text-sm font-medium text-foreground">{gate.title}</span>
            <Badge size="sm" variant="warning">
              {gate.kind === "approve" ? "外部动作审批" : "请求人工接管"}
            </Badge>
            {gate.taskTitle ? (
              <Badge size="sm" variant="secondary">
                任务：{gate.taskTitle}
              </Badge>
            ) : null}
          </div>
          <div className="text-xs text-muted-foreground">
            {projectTitle} ·{" "}
            <span className="font-mono tabular-nums">{formatDateTime(gate.createdAt)}</span>
          </div>
        </div>
        <div className="flex flex-wrap shrink-0 items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            loading={pending}
            onClick={() => onResolve({ gate, decision: "rejected" })}
          >
            拒绝
          </Button>
          <Button
            variant={supportsTaskSimilar ? "outline" : "default"}
            size="sm"
            loading={pending}
            onClick={() => onResolve({ gate, decision: "approved", grantScope: "once" })}
          >
            仅本次批准
          </Button>
          {supportsTaskSimilar ? (
            <Button
              size="sm"
              loading={pending}
              title={`本任务内同类操作允许：${gate.scopeSummary}`}
              onClick={() =>
                onResolve({ gate, decision: "approved", grantScope: "task_similar" })
              }
            >
              本任务同类允许
            </Button>
          ) : null}
        </div>
      </div>
      {supportsTaskSimilar ? (
        <div
          className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-border/80 bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
          data-testid="gate-scope-summary"
        >
          <span className="font-medium text-foreground">本任务同类范围：</span>
          <span className="font-mono text-foreground">{gate.scopeSummary}</span>
          <span>（仅限当前任务，任务结束自动失效，不跨任务复用）</span>
        </div>
      ) : null}
      {gate.preview ? (
        <div className="whitespace-pre-wrap rounded-lg border border-border bg-code p-3 font-mono text-xs text-muted-foreground">
          {gate.preview}
        </div>
      ) : null}
    </div>
  );
}

export function NowDecisionsPanel({ onOpenInboxPlan }: NowDecisionsPanelProps) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [memoryConflicts, setMemoryConflicts] = useState<Record<string, MemoryProposalConflict>>({});
  const [skillConflicts, setSkillConflicts] = useState<Record<string, SkillProposalConflict>>({});

  const snapQuery = useQuery({ queryKey: qk.now(), queryFn: api.now });
  const rolesQuery = useQuery({ queryKey: qk.roles(), queryFn: api.roles });

  const resolveGateMutation = useMutation({
    mutationFn: (input: {
      gate: ActionGate;
      decision: "approved" | "rejected";
      grantScope?: ActionGateGrantScope;
    }) =>
      rpcCall(
        "gates.resolve",
        {
          gateId: input.gate.id,
          payloadHash: input.gate.payloadHash,
          decision: input.decision,
          grantScope: input.grantScope,
          expectedGoalRevision: input.gate.goalRevision,
        },
        { mutate: true },
      ),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: qk.now() });
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      toastManager.add({
        title:
          vars.decision === "rejected"
            ? "已拒绝操作"
            : vars.grantScope === "task_similar"
              ? "已批准并允许本任务内同类操作"
              : "已批准本次执行",
        type: vars.decision === "approved" ? "success" : "info",
      });
    },
    onError: (err) => toastManager.add({ title: errorMessage(err), type: "error" }),
  });

  const completeTaskMutation = useMutation({
    mutationFn: (taskId: string) =>
      rpcCall("tasks.complete", { id: taskId, actor: "human" }, { mutate: true }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.now() });
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      toastManager.add({ title: "已确认完成任务", type: "success" });
    },
    onError: err => toastManager.add({ title: errorMessage(err), type: "error" }),
  });

  const ruleMutation = useMutation({
    mutationFn: (input: { id: string; approve: boolean }) =>
      rpcCall(
        input.approve ? "rules.approve" : "rules.reject",
        { id: input.id, actor: "human" },
        { mutate: true },
      ),
    onSuccess: (_d, vars) => {
      void qc.invalidateQueries({ queryKey: qk.now() });
      toastManager.add({
        title: vars.approve ? "已采纳审阅口径" : "已忽略提议",
        type: "info",
      });
    },
  });

  const adoptMemoryMutation = useMutation({
    mutationFn: (item: InboxItem) =>
      rpcCall("inbox.memoryProposals.adopt", { id: item.id, actor: "human" }, { mutate: true }),
    onSuccess: (res, item) => {
      if (!res.ok) {
        setMemoryConflicts((prev) => ({ ...prev, [item.id]: res }));
        toastManager.add({
          title: "目标记忆文档已更新（OCC 冲突）",
          description: `期望版本 ${res.expectedVersion}，当前版本 ${res.currentVersion}`,
          type: "warning",
        });
        return;
      }
      setMemoryConflicts((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      void qc.invalidateQueries({ queryKey: qk.now() });
      void qc.invalidateQueries({ queryKey: qk.inboxItemsAll() });
      void qc.invalidateQueries({ queryKey: qk.docsList() });
      toastManager.add({
        title: "已采纳并原子写入记忆文档",
        description: `${res.entry.uri} (r${res.entry.rev})`,
        type: "success",
      });
    },
    onError: (err) => toastManager.add({ title: errorMessage(err), type: "error" }),
  });

  const dismissMemoryMutation = useMutation({
    mutationFn: (item: InboxItem) =>
      rpcCall("inbox.memoryProposals.dismiss", { id: item.id, actor: "human" }, { mutate: true }),
    onSuccess: (_d, item) => {
      setMemoryConflicts((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      void qc.invalidateQueries({ queryKey: qk.now() });
      void qc.invalidateQueries({ queryKey: qk.inboxItemsAll() });
      toastManager.add({ title: "已忽略该记忆提案（留痕归档，不再重复打扰）", type: "info" });
    },
    onError: (err) => toastManager.add({ title: errorMessage(err), type: "error" }),
  });

  const adoptSkillMutation = useMutation({
    mutationFn: (input: { item: InboxItem; bindRoleIds?: string[] }) =>
      rpcCall(
        "inbox.skillProposals.adopt",
        { id: input.item.id, actor: "human", bindRoleIds: input.bindRoleIds },
        { mutate: true },
      ),
    onSuccess: (res, vars) => {
      if (!res.ok) {
        setSkillConflicts((prev) => ({ ...prev, [vars.item.id]: res }));
        toastManager.add({
          title: "目标技能文档已更新（OCC 冲突）",
          description: `期望版本 ${res.expectedVersion}，当前版本 ${res.currentVersion}`,
          type: "warning",
        });
        return;
      }
      setSkillConflicts((prev) => {
        const next = { ...prev };
        delete next[vars.item.id];
        return next;
      });
      void qc.invalidateQueries({ queryKey: qk.now() });
      void qc.invalidateQueries({ queryKey: qk.inboxItemsAll() });
      void qc.invalidateQueries({ queryKey: qk.docsList() });
      void qc.invalidateQueries({ queryKey: qk.skills() });
      void qc.invalidateQueries({ queryKey: qk.roles() });
      toastManager.add({
        title: "已采纳并原子写入技能库",
        description: `${res.entry.uri} (r${res.entry.rev})`,
        type: "success",
      });
    },
    onError: (err) => toastManager.add({ title: errorMessage(err), type: "error" }),
  });

  const dismissSkillMutation = useMutation({
    mutationFn: (item: InboxItem) =>
      rpcCall("inbox.skillProposals.dismiss", { id: item.id, actor: "human" }, { mutate: true }),
    onSuccess: (_d, item) => {
      setSkillConflicts((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      void qc.invalidateQueries({ queryKey: qk.now() });
      void qc.invalidateQueries({ queryKey: qk.inboxItemsAll() });
      toastManager.add({ title: "已忽略该技能提案（留痕归档，不再重复打扰）", type: "info" });
    },
    onError: (err) => toastManager.add({ title: errorMessage(err), type: "error" }),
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

  const totalPending = computeDecisionCount(snap);
  const bg = snap?.backgroundSummary;

  return (
    <div className="pipa-scroll-thin min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-4xl flex-col gap-4 px-4 py-5 sm:px-5">
        {snapQuery.error ? (
          <Alert variant="error">
            <AlertCircle />
            <AlertTitle>加载待决快照失败</AlertTitle>
            <AlertDescription>
              {snapQuery.error instanceof Error
                ? snapQuery.error.message
                : String(snapQuery.error)}
            </AlertDescription>
          </Alert>
        ) : null}

        {snapQuery.isLoading ? (
          <div className="flex flex-col gap-3">
            <Skeleton className="h-24 w-full rounded-xl" />
            <Skeleton className="h-24 w-full rounded-xl" />
          </div>
        ) : totalPending === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Sparkles />
              </EmptyMedia>
              <EmptyTitle>全部待决已清空</EmptyTitle>
              <EmptyDescription>
                目前没有需要你介入的审批、受阻任务或待验收成果。
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              {onOpenInboxPlan ? (
                <Button variant="outline" onClick={onOpenInboxPlan}>
                  <Inbox />
                  <span>查看线索队列</span>
                </Button>
              ) : null}
              <Button variant="outline" onClick={() => void navigate({ to: "/chat" })}>
                <MessageSquare />
                <span>打开对话</span>
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <div className="flex flex-col gap-4">
            {/* 1. Action Gates */}
            {snap && snap.gates.length > 0 ? (
              <Frame>
                <FrameHeader className="flex-row items-center gap-2">
                  <FrameTitle>待批准操作</FrameTitle>
                  <Badge size="sm" variant="destructive" className="font-mono tabular-nums">
                    {snap.gates.length}
                  </Badge>
                </FrameHeader>
                <FramePanel className="divide-y divide-border p-0">
                  {snap.gates.map((gate) => (
                    <ActionGateCard
                      key={gate.id}
                      gate={gate}
                      projectTitle={projectMap.get(gate.projectId) ?? gate.projectId}
                      pending={resolveGateMutation.isPending}
                      onResolve={(input) => resolveGateMutation.mutate(input)}
                    />
                  ))}
                </FramePanel>
              </Frame>
            ) : null}

            {/* 2. 需要你介入 */}
            {needsHumanTasks.length > 0 ? (
              <Frame>
                <FrameHeader className="flex-row items-center gap-2">
                  <FrameTitle>需要你介入</FrameTitle>
                  <Badge size="sm" variant="warning" className="font-mono tabular-nums">
                    {needsHumanTasks.length}
                  </Badge>
                </FrameHeader>
                <FramePanel className="divide-y divide-border p-0">
                  {needsHumanTasks.map((t) => (
                    <div
                      key={t.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                    >
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <div className="truncate text-sm font-medium text-foreground">
                          {t.title}
                        </div>
                        <div className="truncate text-xs text-muted-foreground">
                          {projectMap.get(t.projectId) ?? t.projectId} ·{" "}
                          {t.waitSummary || t.note || "等待人工补充信息或拍板"}
                        </div>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          void navigate({ to: "/tasks/$taskId", params: { taskId: t.id } })
                        }
                      >
                        查看详情
                      </Button>
                    </div>
                  ))}
                </FramePanel>
              </Frame>
            ) : null}

            {/* 3. 执行受阻 */}
            {failedTasks.length > 0 ? (
              <Frame>
                <FrameHeader className="flex-row items-center gap-2">
                  <FrameTitle>执行受阻</FrameTitle>
                  <Badge size="sm" variant="error" className="font-mono tabular-nums">
                    {failedTasks.length}
                  </Badge>
                </FrameHeader>
                <FramePanel className="divide-y divide-border p-0">
                  {failedTasks.map((t) => (
                    <div
                      key={t.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                    >
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <div className="flex items-center gap-1.5">
                          <AlertTriangle className="size-3.5 shrink-0 text-destructive-foreground" />
                          <span className="truncate text-sm font-medium text-foreground">
                            {t.title}
                          </span>
                        </div>
                        <div className="truncate text-xs text-destructive-foreground">
                          {t.lastFailureSummary || "执行出错，点击查看 Trace 排查"}
                        </div>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          void navigate({ to: "/tasks/$taskId", params: { taskId: t.id } })
                        }
                      >
                        查看 Trace
                      </Button>
                    </div>
                  ))}
                </FramePanel>
              </Frame>
            ) : null}

            {/* 4. 待验收成果 */}
            {reviewTasks.length > 0 ? (
              <Frame>
                <FrameHeader className="flex-row items-center gap-2">
                  <FrameTitle>待验收成果</FrameTitle>
                  <Badge size="sm" variant="info" className="font-mono tabular-nums">
                    {reviewTasks.length}
                  </Badge>
                </FrameHeader>
                <FramePanel className="divide-y divide-border p-0">
                  {reviewTasks.map((t) => (
                    <div
                      key={t.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                    >
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-sm font-medium text-foreground">
                            {t.title}
                          </span>
                          {t.parentTaskId && t.requiresHumanReview ? (
                            <Badge size="sm" variant="warning">
                              人工卡点
                            </Badge>
                          ) : null}
                        </div>
                        <div className="truncate text-xs text-muted-foreground">
                          {projectMap.get(t.projectId) ?? t.projectId} ·{" "}
                          {t.roleId ? (roleMap.get(t.roleId) ?? t.roleId) : "主管"}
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
                          variant="outline"
                          size="sm"
                          loading={completeTaskMutation.isPending}
                          onClick={() => completeTaskMutation.mutate(t.id)}
                        >
                          <CheckCircle2 />
                          <span>确认完成</span>
                        </Button>
                      </div>
                    </div>
                  ))}
                </FramePanel>
              </Frame>
            ) : null}

            {/* 5. 待审周期汇报 */}
            {snap && snap.pendingReports.length > 0 ? (
              <Frame>
                <FrameHeader>
                  <FrameTitle>待审周期汇报</FrameTitle>
                </FrameHeader>
                <FramePanel className="divide-y divide-border p-0">
                  {snap.pendingReports.map((r) => (
                    <div
                      key={r.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                    >
                      <div className="min-w-0">
                        <div className="text-sm font-medium text-foreground">{r.periodKey}</div>
                        <div className="truncate font-mono text-xs text-muted-foreground">
                          {r.docUri}
                        </div>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => void navigate({ to: "/docs", search: { uri: r.docUri } })}
                      >
                        <ExternalLink />
                        <span>打开审阅</span>
                      </Button>
                    </div>
                  ))}
                </FramePanel>
              </Frame>
            ) : null}

            {/* 6. 审阅口径提议 */}
            {snap && snap.proposedRules.length > 0 ? (
              <Frame>
                <FrameHeader>
                  <FrameTitle>长期口径提议</FrameTitle>
                </FrameHeader>
                <FramePanel className="divide-y divide-border p-0">
                  {snap.proposedRules.map((rule) => (
                    <div
                      key={rule.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                    >
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <div className="text-sm font-medium text-foreground">{rule.title}</div>
                        <div className="text-xs text-muted-foreground">{rule.ruleText}</div>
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
                          variant="outline"
                          size="sm"
                          onClick={() => ruleMutation.mutate({ id: rule.id, approve: true })}
                        >
                          采纳
                        </Button>
                      </div>
                    </div>
                  ))}
                </FramePanel>
              </Frame>
            ) : null}

            {/* 6b. 闲时记忆更新提案 */}
            {snap && (snap.memoryProposals?.length ?? 0) > 0 ? (
              <Frame>
                <FrameHeader className="flex-row items-center gap-2">
                  <FrameTitle>记忆更新提案</FrameTitle>
                  <Badge size="sm" variant="info" className="font-mono tabular-nums">
                    {snap.memoryProposals!.length}
                  </Badge>
                </FrameHeader>
                <FramePanel className="divide-y divide-border p-0">
                  {snap.memoryProposals!.map((proposal) => (
                    <MemoryProposalCard
                      key={proposal.id}
                      item={proposal}
                      conflict={memoryConflicts[proposal.id] ?? null}
                      adopting={
                        adoptMemoryMutation.isPending &&
                        adoptMemoryMutation.variables?.id === proposal.id
                      }
                      dismissing={
                        dismissMemoryMutation.isPending &&
                        dismissMemoryMutation.variables?.id === proposal.id
                      }
                      onAdopt={(it) => adoptMemoryMutation.mutate(it)}
                      onDismiss={(it) => dismissMemoryMutation.mutate(it)}
                      onOpenDoc={(uri) => void navigate({ to: "/docs", search: { uri } })}
                    />
                  ))}
                </FramePanel>
              </Frame>
            ) : null}

            {/* 6c. 闲时技能沉淀提案 */}
            {snap && (snap.skillProposals?.length ?? 0) > 0 ? (
              <Frame>
                <FrameHeader className="flex-row items-center gap-2">
                  <FrameTitle>技能沉淀提案</FrameTitle>
                  <Badge size="sm" variant="info" className="font-mono tabular-nums">
                    {snap.skillProposals!.length}
                  </Badge>
                </FrameHeader>
                <FramePanel className="divide-y divide-border p-0">
                  {snap.skillProposals!.map((proposal) => (
                    <SkillProposalCard
                      key={proposal.id}
                      item={proposal}
                      roles={rolesQuery.data ?? []}
                      conflict={skillConflicts[proposal.id] ?? null}
                      adopting={
                        adoptSkillMutation.isPending &&
                        adoptSkillMutation.variables?.item.id === proposal.id
                      }
                      dismissing={
                        dismissSkillMutation.isPending &&
                        dismissSkillMutation.variables?.id === proposal.id
                      }
                      onAdopt={(it, opts) =>
                        adoptSkillMutation.mutate({ item: it, bindRoleIds: opts?.bindRoleIds })
                      }
                      onDismiss={(it) => dismissSkillMutation.mutate(it)}
                      onOpenDoc={(uri) => void navigate({ to: "/docs", search: { uri } })}
                    />
                  ))}
                </FramePanel>
              </Frame>
            ) : null}

            {/* 7. 未知外部回执 */}
            {snap && snap.unknownReceipts.length > 0 ? (
              <Alert variant="error">
                <AlertCircle />
                <AlertTitle>存在 {snap.unknownReceipts.length} 条未知外部回执</AlertTitle>
                <AlertDescription>
                  为防止重复外发，系统已暂停自动重试，请前往任务或审计日志人工确认。
                </AlertDescription>
              </Alert>
            ) : null}

            {/* 8. 审计告警 */}
            {snap && snap.auditAlerts.length > 0 ? (
              <Alert variant="warning">
                <AlertTriangle />
                <AlertTitle>存在 {snap.auditAlerts.length} 条审计告警</AlertTitle>
                <AlertDescription>请检查最近异常操作记录。</AlertDescription>
              </Alert>
            ) : null}
          </div>
        )}

        {/* 页底静默脉冲条 */}
        {bg && (bg.runningTasks > 0 || bg.watchingTasks > 0 || bg.holdingUpdatesCount > 0) ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/50 px-4 py-2 text-xs">
            <div className="flex items-center gap-2 text-muted-foreground">
              <StatusDot status="online" showLabel={false} pulse />
              <span className="font-mono tabular-nums">
                后台静默运行中：{bg.runningTasks} 执行中 · {bg.watchingTasks} 外部监听
                {bg.holdingUpdatesCount > 0 ? ` · ${bg.holdingUpdatesCount} 暂存进展` : ""}
              </span>
            </div>
            <Button variant="ghost" size="xs" onClick={() => void navigate({ to: "/tasks" })}>
              查看任务
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
