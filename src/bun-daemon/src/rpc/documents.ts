import type { DocKind, ReportCadenceUpsertInput } from "@pipa/protocol";
import type { RpcContext } from "./router.ts";

export async function documentsRpc({ orch, req, p, ok, mutate }: RpcContext) {
  switch (req.method) {
    case "bb.list":
      return ok(
        await orch.bb.list({
          projectId:
            p.projectId === null ? null : p.projectId ? String(p.projectId) : undefined,
          docKind: p.docKind as DocKind | undefined,
          prefix: p.prefix ? String(p.prefix) : undefined,
          includePreview: Boolean(p.includePreview),
          limit: typeof p.limit === "number" ? p.limit : 200,
        }),
      );
    case "bb.get":
      return ok(await orch.bb.read(String(p.uri ?? "")));
    case "bb.put":
      return ok(
        await mutate(async () => {
          if (p.actor !== "agent") await orch.recordUserActivity();
          const write = {
            uri: String(p.uri ?? ""),
            body: String(p.body ?? ""),
            title: p.title ? String(p.title) : undefined,
            tags: Array.isArray(p.tags) ? (p.tags as string[]) : undefined,
            expectedRev: typeof p.expectedRev === "number" ? p.expectedRev : undefined,
            ifVersion: typeof p.ifVersion === "string" ? p.ifVersion : undefined,
            projectId: p.projectId ? String(p.projectId) : undefined,
            docKind: p.docKind as
              | "global"
              | "charter"
              | "project_doc"
              | "task_detail"
              | "report"
              | "template"
              | "scratch"
              | undefined,
            message: p.message ? String(p.message) : undefined,
            updatedBy: p.actor === "agent" ? "agent" : String(p.updatedBy ?? "human"),
          };
          return p.actor === "agent"
            ? (await orch.workspace.writeAgentDoc(write)).result
            : orch.bb.write(write);
        }),
      );
    case "bb.delete":
      return ok(
        await orch.bb.deleteDoc(String(p.uri ?? ""), p.actor === "agent" ? "agent" : "human"),
      );
    case "bb.search":
      return ok(
        await orch.bb.search({
          query: String(p.query ?? ""),
          tags: Array.isArray(p.tags) ? (p.tags as string[]) : undefined,
          prefix: p.prefix ? String(p.prefix) : undefined,
          projectId: p.projectId ? String(p.projectId) : undefined,
          limit: typeof p.limit === "number" ? p.limit : undefined,
        }),
      );
    case "bb.delta":
      return ok(await orch.bb.delta(Number(p.sinceBbSeq ?? 0), Number(p.limit ?? 100)));
    case "docs.revisions":
      return ok(await orch.bb.listRevisions(String(p.uri ?? "")));
    case "docs.revision.get":
      return ok(await orch.bb.getRevision(String(p.uri ?? ""), Number(p.rev ?? 1)));
    case "docs.diff":
      return ok(
        await orch.bb.diffRevisions(
          String(p.uri ?? ""),
          Number(p.fromRev ?? 1),
          Number(p.toRev ?? 1),
        ),
      );
    case "docs.restore":
      return ok(
        await mutate(() =>
          orch.bb.restoreRevision(
            String(p.uri ?? ""),
            Number(p.targetRev ?? 1),
            "human",
            p.message ? String(p.message) : undefined,
          ),
        ),
      );
    case "docs.comments.list":
      return ok(
        await orch.comments.list(
          String(p.uri ?? ""),
          p.status === "open" || p.status === "resolved" ? p.status : undefined,
        ),
      );
    case "docs.comments.add":
      return ok(
        await mutate(() =>
          orch.comments.addComment({
            uri: String(p.uri ?? ""),
            docRev: typeof p.docRev === "number" ? p.docRev : undefined,
            anchorQuote: String(p.anchorQuote ?? ""),
            anchorContext: p.anchorContext ? String(p.anchorContext) : undefined,
            body: String(p.body ?? ""),
            author: p.author ? String(p.author) : "human",
            parentId: p.parentId ? String(p.parentId) : null,
          }),
        ),
      );
    case "docs.comments.resolve":
      return ok(
        await mutate(() =>
          orch.comments.resolve(String(p.id ?? ""), p.resolvedBy ? String(p.resolvedBy) : "human"),
        ),
      );
    case "docs.comments.reopen":
      return ok(await mutate(() => orch.comments.reopen(String(p.id ?? ""))));

    case "cadences.presets.list":
      return ok(orch.reports.listPresets());
    case "cadences.presets.install":
      return ok(await mutate(() => orch.reports.installPreset(String(p.presetId ?? ""))));
    case "cadences.list":
      return ok(await orch.reports.listCadences());
    case "cadences.upsert":
      return ok(
        await mutate(() =>
          orch.reports.upsertCadence(p as unknown as ReportCadenceUpsertInput),
        ),
      );
    case "cadences.delete":
      return ok(
        await mutate(() =>
          orch.reports.deleteCadence(
            String(p.id ?? ""),
            p.actor === "agent" ? "agent" : "human",
          ),
        ),
      );
    case "reports.list":
      return ok(
        await orch.reports.listReports({
          cadenceId: p.cadenceId ? String(p.cadenceId) : undefined,
          status: p.status as "draft" | "in_review" | "approved" | undefined,
        }),
      );
    case "reports.get":
      return ok(
        p.docUri
          ? await orch.reports.getReportByDocUri(String(p.docUri))
          : await orch.reports.getReport(String(p.id ?? "")),
      );
    case "reports.generate":
      return ok(
        await mutate(() =>
          orch.reports.generateReport({
            cadenceId: String(p.cadenceId ?? ""),
            periodKey: p.periodKey ? String(p.periodKey) : undefined,
            periodStart: typeof p.periodStart === "number" ? p.periodStart : undefined,
            periodEnd: typeof p.periodEnd === "number" ? p.periodEnd : undefined,
            refMs: typeof p.refMs === "number" ? p.refMs : undefined,
            author: p.author ? String(p.author) : "human",
            customBody: typeof p.customBody === "string" ? p.customBody : undefined,
            submitForReview: Boolean(p.submitForReview),
          }),
        ),
      );
    case "reports.audit":
      return ok(await orch.reports.auditReport(String(p.reportId ?? p.id ?? "")));
    case "reports.submitReview":
      return ok(
        await mutate(() => orch.reports.submitForReview(String(p.reportId ?? p.id ?? ""))),
      );
    case "reports.requestRevision":
      return ok(
        await mutate(() => orch.reports.requestRevision(String(p.reportId ?? p.id ?? ""))),
      );
    case "reports.approve":
      return ok(
        await mutate(() =>
          orch.reports.approveReport(String(p.reportId ?? p.id ?? ""), {
            actor: p.actor === "agent" ? "agent" : "human",
            approvedBy: p.approvedBy ? String(p.approvedBy) : "human",
            expectedRev: typeof p.expectedRev === "number" ? p.expectedRev : undefined,
          }),
        ),
      );

    case "rules.list":
      return ok(
        await orch.rules.list({
          scope: p.scope ? String(p.scope) : undefined,
          status: p.status as "proposed" | "active" | "rejected" | undefined,
        }),
      );
    case "rules.propose":
      return ok(
        await mutate(() =>
          orch.rules.proposeOrAccumulate({
            scope: String(p.scope ?? "global"),
            title: String(p.title ?? ""),
            ruleText: String(p.ruleText ?? ""),
            triggerPattern: p.triggerPattern ? String(p.triggerPattern) : undefined,
            evidenceCommentId: p.evidenceCommentId ? String(p.evidenceCommentId) : undefined,
            createdBy: p.createdBy ? String(p.createdBy) : "human",
          }),
        ),
      );
    case "rules.approve":
      return ok(
        await mutate(() =>
          orch.rules.approve(
            String(p.id ?? ""),
            p.actor === "agent" ? "agent" : "human",
            p.approvedBy ? String(p.approvedBy) : "human",
          ),
        ),
      );
    case "rules.reject":
      return ok(
        await mutate(() =>
          orch.rules.reject(String(p.id ?? ""), p.actor === "agent" ? "agent" : "human"),
        ),
      );
  }
}
