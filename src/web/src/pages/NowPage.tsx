// 页面 1：今日待决（Now）— 待审周期汇报、Action Gate 审批卡、口径提议卡、漏档告警与待核实回执
import type { NowSnapshot } from "@pipa/protocol";
import {
  AlertTriangle,
  BookCheck,
  CheckCircle2,
  FileText,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  XCircle,
} from "lucide-react";
import { useState } from "react";
import { rpcCall } from "../lib/rpc.ts";

interface NowPageProps {
  snapshot: NowSnapshot | null;
  loading: boolean;
  onRefresh: () => Promise<void>;
  onOpenDoc: (uri: string) => void;
}

export function NowPage({ snapshot, loading, onRefresh, onOpenDoc }: NowPageProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const runAction = async (id: string, fn: () => Promise<void>, okText: string) => {
    setBusyId(id);
    setToast(null);
    try {
      await fn();
      setToast(okText);
      await onRefresh();
    } catch (err) {
      setToast(`操作失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const pendingCount =
    (snapshot?.pendingReports.length ?? 0) +
    (snapshot?.gates.length ?? 0) +
    (snapshot?.proposedRules.length ?? 0) +
    (snapshot?.unknownReceipts.length ?? 0);

  return (
    <div className="mx-auto max-w-5xl px-4 py-6 sm:px-6">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-stone-900">今日待决</h1>
          <p className="mt-1 text-sm text-stone-500">
            克制打扰：仅展示需要你审阅锁版、拍板授权或核实收敛的事项。
          </p>
        </div>
        <button
          type="button"
          onClick={() => void onRefresh()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-sm text-stone-700 hover:bg-stone-50 disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          刷新
        </button>
      </div>

      {toast && (
        <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-900">
          {toast}
        </div>
      )}

      {pendingCount === 0 && !loading && (
        <div className="rounded-2xl border border-stone-200 bg-white p-10 text-center">
          <CheckCircle2 className="mx-auto h-10 w-10 text-emerald-600" />
          <p className="mt-3 text-base font-medium text-stone-800">今日全部清零，暂无待决事项</p>
          <p className="mt-1 text-sm text-stone-500">
            后台定时巡检与文档留档正常运行，有需要拍板的内容会主动推送至此。
          </p>
        </div>
      )}

      <div className="space-y-6">
        {/* 1. 待审周期汇报 */}
        {(snapshot?.pendingReports.length ?? 0) > 0 && (
          <section className="rounded-2xl border border-stone-200 bg-white p-5 shadow-xs">
            <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-stone-800">
              <BookCheck className="h-4 w-4 text-amber-600" />
              待审周期汇报（{snapshot!.pendingReports.length}）
            </div>
            <div className="divide-y divide-stone-100">
              {snapshot!.pendingReports.map((rep) => (
                <div
                  key={rep.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-stone-900">{rep.periodKey}</span>
                      <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">
                        {rep.status === "in_review" ? "待你审阅锁版" : "草稿中"}
                      </span>
                      {rep.auditResult && !rep.auditResult.clean && (
                        <span className="rounded-full bg-rose-100 px-2 py-0.5 text-xs font-medium text-rose-700">
                          {rep.auditResult.gaps.length} 项核对提醒
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 truncate font-mono text-xs text-stone-500">{rep.docUri}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => onOpenDoc(rep.docUri)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-stone-800"
                  >
                    <FileText className="h-3.5 w-3.5" />
                    去文档审阅锁版
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* 2. 待拍板 Action Gate 门控 */}
        {(snapshot?.gates.length ?? 0) > 0 && (
          <section className="rounded-2xl border border-stone-200 bg-white p-5 shadow-xs">
            <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-stone-800">
              <ShieldAlert className="h-4 w-4 text-rose-600" />
              外部不可逆动作审批（Action Gate · {snapshot!.gates.length}）
            </div>
            <div className="space-y-3">
              {snapshot!.gates.map((gate) => (
                <div
                  key={gate.id}
                  className="rounded-xl border border-stone-200 bg-stone-50/70 p-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-stone-900">{gate.title}</span>
                        <span className="rounded bg-stone-200 px-1.5 py-0.5 font-mono text-[11px] text-stone-600">
                          goal v{gate.goalRevision} · #{gate.payloadHash.slice(0, 8)}
                        </span>
                      </div>
                      <p className="mt-1 text-sm text-stone-600">{gate.preview}</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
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
                                  decision: "approved",
                                },
                                { mutate: true },
                              ),
                            `已批准并触发执行：${gate.title}`,
                          )
                        }
                        className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                      >
                        <ShieldCheck className="h-3.5 w-3.5" />
                        批准执行
                      </button>
                      <button
                        type="button"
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
                        className="inline-flex items-center gap-1 rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-100 disabled:opacity-50"
                      >
                        <XCircle className="h-3.5 w-3.5" />
                        拒绝
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* 3. 重复纠偏升格为长期口径提议卡 */}
        {(snapshot?.proposedRules.length ?? 0) > 0 && (
          <section className="rounded-2xl border border-stone-200 bg-white p-5 shadow-xs">
            <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-stone-800">
              <Sparkles className="h-4 w-4 text-indigo-600" />
              长期口径规则提议（{snapshot!.proposedRules.length}）
            </div>
            <div className="space-y-3">
              {snapshot!.proposedRules.map((rule) => (
                <div
                  key={rule.id}
                  className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-indigo-100 bg-indigo-50/40 p-4"
                >
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-stone-900">{rule.title}</span>
                      <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-[11px] font-medium text-indigo-800">
                        {rule.scope}
                      </span>
                      <span className="text-xs text-stone-500">已出现 {rule.occurrences} 次</span>
                    </div>
                    <p className="mt-1 text-sm text-stone-700">{rule.ruleText}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busyId === rule.id}
                      onClick={() =>
                        void runAction(
                          rule.id,
                          () => rpcCall("rules.approve", { id: rule.id }, { mutate: true }),
                          `已升格为长期生效口径：${rule.title}`,
                        )
                      }
                      className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                    >
                      采纳为长期口径
                    </button>
                    <button
                      type="button"
                      disabled={busyId === rule.id}
                      onClick={() =>
                        void runAction(
                          rule.id,
                          () => rpcCall("rules.reject", { id: rule.id }, { mutate: true }),
                          `已忽略口径提议：${rule.title}`,
                        )
                      }
                      className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-100 disabled:opacity-50"
                    >
                      忽略
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* 4. 未知外部回执（unknown_halt，自动重发 0 次）待核实收敛 */}
        {(snapshot?.unknownReceipts.length ?? 0) > 0 && (
          <section className="rounded-2xl border border-rose-200 bg-rose-50/40 p-5">
            <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-rose-900">
              <AlertTriangle className="h-4 w-4 text-rose-600" />
              待核实外部回执（unknown_halt · 自动重发 0 次）
            </div>
            <div className="space-y-3">
              {snapshot!.unknownReceipts.map((rcpt) => (
                <div
                  key={rcpt.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-200 bg-white p-4"
                >
                  <div>
                    <div className="font-medium text-stone-900">
                      {rcpt.action} ·{" "}
                      <span className="font-mono text-xs text-stone-500">gate={rcpt.gateId}</span>
                    </div>
                    <p className="mt-1 text-xs text-rose-700">
                      {rcpt.lastError || "外部响应超时，送达状态未知，已停止自动重试。"}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busyId === rcpt.id}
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
                      className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700"
                    >
                      确认已送达
                    </button>
                    <button
                      type="button"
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
                      className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-100"
                    >
                      确认失败
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* 5. 0-Token 漏档告警 */}
        {(snapshot?.auditAlerts.length ?? 0) > 0 && (
          <section className="rounded-2xl border border-amber-200 bg-amber-50/40 p-5">
            <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-amber-900">
              <AlertTriangle className="h-4 w-4 text-amber-600" />
              0-Token 漏档与结构核对告警
            </div>
            <div className="space-y-2.5">
              {snapshot!.auditAlerts.map((alert) => (
                <div
                  key={alert.reportId}
                  className="rounded-xl border border-amber-200 bg-white p-3.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium text-stone-900">{alert.periodKey}</span>
                    <button
                      type="button"
                      onClick={() => onOpenDoc(alert.docUri)}
                      className="text-xs font-medium text-amber-700 hover:underline"
                    >
                      打开补证 →
                    </button>
                  </div>
                  <ul className="mt-1.5 space-y-1 text-xs text-stone-600">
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
    </div>
  );
}
