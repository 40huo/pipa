import type {
  ActionGate,
  ExecutionReceipt,
  InboxItem,
  NowSnapshot,
  ReportAuditResult,
  ReportRecord,
  ReviewRule,
  ScheduleRecord,
} from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import { deriveGateScope } from "./gates.ts";
import { parseStoredJson } from "./stored-json.ts";
import type { WorkspaceService } from "./workspace.ts";

// Now 保留历史记录的空值和数字转换规则，不能直接用新写入时的默认值替换。
export async function buildNowSnapshot(
  db: UnifiedDB,
  workspace: Pick<WorkspaceService, "listProjects" | "listTasks" | "graph">,
  nowMs: number,
  runnerOfflineAlertMs: number,
): Promise<NowSnapshot> {
  const [
    evHead,
    bbHead,
    projects,
    candidateTasks,
    gateRows,
    schedRows,
    reportRows,
    ruleRows,
    memoryProposalRows,
    skillProposalRows,
    receiptRows,
    bgCounts,
    holdingRow,
  ] = await Promise.all([
    db.first<{ seq: number | null }>(`SELECT MAX(seq) AS seq FROM events`),
    db.first<{ value: number }>(`SELECT value FROM meta_counters WHERE key = 'bb_seq'`),
    workspace.listProjects("active"),
    workspace.listTasks({ status: ["waiting", "in_review"], limit: 100 }),
    db.query<Record<string, unknown>>(
      `SELECT g.*,
              COALESCE(g.business_task_id, tr.task_id) AS linked_task_id,
              t.title AS linked_task_title
       FROM action_gates g
       LEFT JOIN task_runs tr ON g.focus_id = 'run:' || tr.id
       LEFT JOIN tasks t ON t.id = COALESCE(g.business_task_id, tr.task_id)
       WHERE g.status = 'pending'
       ORDER BY g.created_at DESC`,
    ),
    db.query<Record<string, unknown>>(
      `SELECT * FROM schedules WHERE status = 'active' ORDER BY next_fire_at ASC LIMIT 50`,
    ),
    db.query<Record<string, unknown>>(
      `SELECT * FROM reports WHERE status IN ('draft', 'in_review') ORDER BY period_end DESC LIMIT 30`,
    ),
    db.query<Record<string, unknown>>(
      `SELECT * FROM review_rules WHERE status = 'proposed' ORDER BY occurrences DESC, updated_at DESC LIMIT 30`,
    ),
    db.query<Record<string, unknown>>(
      `SELECT id,collector_id,source_kind,source_ref,dedupe_key,title,body_md,external_url,trust_level,
              suggested_project_id,suggested_priority,status,snooze_until,promoted_task_id,plan_id,
              raw_payload_json,created_at,updated_at
       FROM inbox_items
       WHERE source_kind = 'memory_proposal' AND status = 'new'
       ORDER BY created_at DESC, rowid DESC
       LIMIT 30`,
    ),
    db.query<Record<string, unknown>>(
      `SELECT id,collector_id,source_kind,source_ref,dedupe_key,title,body_md,external_url,trust_level,
              suggested_project_id,suggested_priority,status,snooze_until,promoted_task_id,plan_id,
              raw_payload_json,created_at,updated_at
       FROM inbox_items
       WHERE source_kind = 'skill_proposal' AND status = 'new'
       ORDER BY created_at DESC, rowid DESC
       LIMIT 30`,
    ),
    db.query<Record<string, unknown>>(
      `SELECT * FROM execution_receipts WHERE delivery_status = 'unknown_halt' ORDER BY updated_at DESC LIMIT 30`,
    ),
    db.first<{
      running_tasks: number;
      watching_tasks: number;
      runner_waiting_tasks: number;
    }>(
      `SELECT
         SUM(CASE WHEN status IN ('todo', 'doing') THEN 1 ELSE 0 END) AS running_tasks,
         SUM(CASE WHEN status = 'waiting' AND wait_reason = 'watch_url' THEN 1 ELSE 0 END) AS watching_tasks,
         SUM(CASE WHEN status = 'waiting' AND wait_reason = 'runner_offline' THEN 1 ELSE 0 END) AS runner_waiting_tasks
       FROM tasks WHERE collector_id IS NULL`,
    ),
    db.first<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM concierge_held_updates WHERE flushed_at IS NULL`,
    ),
  ]);

  const gatedTaskIds = new Set<string>();
  for (const r of gateRows) {
    if (r.linked_task_id) gatedTaskIds.add(String(r.linked_task_id));
  }

  const pendingTasks = candidateTasks
    .filter((task) => {
      // 关联 pending ActionGate 的任务统一收口到审批卡片，不重复刷卡
      if (gatedTaskIds.has(task.id)) return false;
      if (task.status === "in_review") return true;
      if (task.status === "waiting") {
        if (task.waitReason === "watch_url" || task.waitReason === "action_gate") return false;
        if (task.waitReason === "runner_offline") {
          return nowMs - task.updatedAt >= runnerOfflineAlertMs;
        }
        if (task.waitReason === "needs_human" || task.waitReason === "failed") return true;
        // 兼容存量无 wait_reason 的等待任务（无活跃外部监听时保持可见）
        return (task.activeWatchCount ?? 0) === 0;
      }
      return false;
    })
    .slice(0, 50);

  const pendingReports: ReportRecord[] = reportRows.map((r) => ({
    id: String(r.id),
    cadenceId: String(r.cadence_id),
    periodKey: String(r.period_key),
    periodStart: Number(r.period_start),
    periodEnd: Number(r.period_end),
    docUri: String(r.doc_uri),
    status: r.status as ReportRecord["status"],
    approvedRev: r.approved_rev != null ? Number(r.approved_rev) : null,
    approvedSha256: r.approved_sha256 ? String(r.approved_sha256) : null,
    approvedBy: r.approved_by ? String(r.approved_by) : null,
    approvedAt: r.approved_at != null ? Number(r.approved_at) : null,
    sourceRunIds: parseStoredJson<string[]>(r.source_run_ids_json, []),
    sourceReportRefs: parseStoredJson(r.source_report_refs_json, []),
    auditResult: parseStoredJson<ReportAuditResult | null>(r.audit_gaps_json, null),
    semanticReview: parseStoredJson(r.semantic_review_json, null),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  }));

  const auditAlerts = pendingReports
    .filter((r) => r.auditResult && !r.auditResult.clean && r.auditResult.gaps.length > 0)
    .map((r) => ({
      reportId: r.id,
      periodKey: r.periodKey,
      docUri: r.docUri,
      gaps: r.auditResult!.gaps,
    }));

  const proposedRules: ReviewRule[] = ruleRows.map((r) => ({
    id: String(r.id),
    scope: String(r.scope),
    title: String(r.title),
    ruleText: String(r.rule_text),
    status: r.status as ReviewRule["status"],
    triggerPattern: String(r.trigger_pattern ?? ""),
    evidenceCommentIds: parseStoredJson<string[]>(r.evidence_comment_ids_json, []),
    occurrences: Number(r.occurrences ?? 1),
    createdBy: String(r.created_by),
    approvedBy: r.approved_by ? String(r.approved_by) : null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  }));

  const mapProposalRow = (sourceKind: "memory_proposal" | "skill_proposal") => (r: Record<string, unknown>): InboxItem => ({
    id: String(r.id),
    collectorId: r.collector_id ? String(r.collector_id) : null,
    sourceKind,
    sourceRef: r.source_ref ? String(r.source_ref) : null,
    dedupeKey: String(r.dedupe_key),
    title: String(r.title),
    bodyMd: String(r.body_md ?? ""),
    externalUrl: r.external_url ? String(r.external_url) : null,
    trustLevel: (r.trust_level === "human" ? "human" : "external_untrusted") as InboxItem["trustLevel"],
    suggestedProjectId: r.suggested_project_id ? String(r.suggested_project_id) : null,
    suggestedPriority: String(r.suggested_priority ?? "none") as InboxItem["suggestedPriority"],
    status: String(r.status) as InboxItem["status"],
    snoozeUntil: r.snooze_until != null ? Number(r.snooze_until) : null,
    promotedTaskId: r.promoted_task_id ? String(r.promoted_task_id) : null,
    planId: r.plan_id ? String(r.plan_id) : null,
    rawPayload: parseStoredJson(r.raw_payload_json, null),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  });
  const memoryProposals: InboxItem[] = memoryProposalRows.map(mapProposalRow("memory_proposal"));
  const skillProposals: InboxItem[] = skillProposalRows.map(mapProposalRow("skill_proposal"));

  const unknownReceipts: ExecutionReceipt[] = receiptRows.map((r) => ({
    id: String(r.id),
    gateId: String(r.gate_id),
    idempotencyKey: String(r.idempotency_key),
    action: String(r.action),
    payloadHash: String(r.payload_hash),
    goalRevision: Number(r.goal_revision ?? 1),
    snapshotHash: r.snapshot_hash ? String(r.snapshot_hash) : null,
    sessionStatus: r.session_status as ExecutionReceipt["sessionStatus"],
    modelStatus: r.model_status as ExecutionReceipt["modelStatus"],
    deliveryStatus: r.delivery_status as ExecutionReceipt["deliveryStatus"],
    externalRef: r.external_ref ? String(r.external_ref) : null,
    attempts: Number(r.attempts ?? 1),
    lastError: r.last_error ? String(r.last_error) : null,
    claimedAt: Number(r.claimed_at),
    settledAt: r.settled_at != null ? Number(r.settled_at) : null,
    updatedAt: Number(r.updated_at),
  }));

  return {
    ...workspace.graph.db.get<Pick<NowSnapshot, "inboxNewCount" | "pendingPlansCount" | "activeWakeupsCount">>(`
      SELECT (SELECT count(*) FROM inbox_items WHERE status='new') inboxNewCount,
        (SELECT count(*) FROM inbox_plans WHERE status IN ('draft','partially_promoted')) pendingPlansCount,
        (SELECT count(*) FROM wakeups WHERE status='active') activeWakeupsCount`)!,
    headEventSeq: evHead?.seq ?? 0,
    headBbSeq: bbHead?.value ?? 0,
    projects,
    pendingTasks,
    gates: gateRows.map((r) => {
      const payloadJson = String(r.payload_json);
      const fallbackScope =
        !r.scope_summary && !r.scope_fingerprint
          ? deriveGateScope({
              toolName: r.tool_name ? String(r.tool_name) : null,
              title: String(r.title),
              payload: parseStoredJson(payloadJson, null),
            })
          : null;
      return {
        id: String(r.id),
        projectId: String(r.project_id),
        focusId: String(r.focus_id),
        taskId: r.task_id ? String(r.task_id) : undefined,
        businessTaskId: r.linked_task_id ? String(r.linked_task_id) : null,
        toolName: r.tool_name ? String(r.tool_name) : (fallbackScope?.toolName ?? null),
        scopeFingerprint: r.scope_fingerprint
          ? String(r.scope_fingerprint)
          : (fallbackScope?.fingerprint ?? null),
        scopeSummary: r.scope_summary ? String(r.scope_summary) : (fallbackScope?.summary ?? null),
        grantScope: r.grant_scope ? (String(r.grant_scope) as ActionGate["grantScope"]) : null,
        kind: r.kind as ActionGate["kind"],
        title: String(r.title),
        preview: String(r.preview),
        payloadJson,
        payloadHash: String(r.payload_hash),
        goalRevision: Number(r.goal_revision ?? 1),
        snapshotHash: r.snapshot_hash ? String(r.snapshot_hash) : null,
        status: r.status as ActionGate["status"],
        resolution: r.resolution ? String(r.resolution) : null,
        createdAt: Number(r.created_at),
        resolvedAt: r.resolved_at != null ? Number(r.resolved_at) : null,
        ...(r.linked_task_title ? { taskTitle: String(r.linked_task_title) } : {}),
      };
    }),
    activeSchedules: schedRows.map((r) => ({
      id: String(r.id),
      target: String(r.target),
      taskId: r.task_id ? String(r.task_id) : null,
      roleId: r.role_id ? String(r.role_id) : null,
      title: String(r.title),
      kind: r.kind as ScheduleRecord["kind"],
      expr: String(r.expr),
      timezone: String(r.timezone),
      startAt: r.start_at != null ? Number(r.start_at) : null,
      endAt: r.end_at != null ? Number(r.end_at) : null,
      activeWindow: r.active_window ? String(r.active_window) : null,
      maxRuns: r.max_runs != null ? Number(r.max_runs) : null,
      runsCount: Number(r.runs_count),
      nextFireAt: r.next_fire_at != null ? Number(r.next_fire_at) : null,
      lastFiredAt: r.last_fired_at != null ? Number(r.last_fired_at) : null,
      misfirePolicy: r.misfire_policy as ScheduleRecord["misfirePolicy"],
      graceSec: Number(r.grace_sec),
      scriptUri: r.script_uri ? String(r.script_uri) : null,
      wakePrompt: String(r.wake_prompt),
      status: r.status as ScheduleRecord["status"],
      createdBy: String(r.created_by),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    })),
    pendingReports,
    proposedRules,
    memoryProposals,
    skillProposals,
    unknownReceipts,
    auditAlerts,
    backgroundSummary: {
      runningTasks: Number(bgCounts?.running_tasks ?? 0),
      watchingTasks: Number(bgCounts?.watching_tasks ?? 0),
      runnerWaitingTasks: Number(bgCounts?.runner_waiting_tasks ?? 0),
      holdingUpdatesCount: Number(holdingRow?.cnt ?? 0),
    },
  };
}
