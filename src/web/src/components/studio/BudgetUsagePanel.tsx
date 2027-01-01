import { errorMessage } from "@/lib/utils.ts";
import type {
  BudgetConfigInput,
  BudgetGuardState,
  BudgetPeriodStatus,
  UsageAnalyticsSnapshot,
  UsageBucketItem,
} from "@pipa/protocol";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Coins, ShieldAlert, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  Card,
  CardDescription,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@/components/ui/card.tsx";
import { Field, FieldLabel } from "@/components/ui/field.tsx";
import { Frame, FramePanel } from "@/components/ui/frame.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table.tsx";
import { formatCompactTokens, formatUsd } from "../../lib/format.ts";
import { qk } from "../../lib/query.ts";
import { rpcCall } from "../../lib/rpc.ts";

export type UsageBreakdownDimension = "day" | "month" | "project" | "role";

function parseOptionalPositive(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) return NaN;
  return n;
}

function levelBadge(status: BudgetPeriodStatus) {
  if (status.level === "hard_limit") {
    return (
      <Badge size="sm" variant="error">
        已熔断
      </Badge>
    );
  }
  if (status.level === "soft_warn") {
    return (
      <Badge size="sm" variant="warning">
        预警 {Math.round((status.ratio ?? 0) * 100)}%
      </Badge>
    );
  }
  if (status.limitUsd !== null) {
    return (
      <Badge size="sm" variant="secondary" className="font-mono tabular-nums">
        {Math.round((status.ratio ?? 0) * 100)}%
      </Badge>
    );
  }
  return (
    <Badge size="sm" variant="outline">
      未设上限
    </Badge>
  );
}

function BudgetProgressBar({ status }: { status: BudgetPeriodStatus }) {
  if (status.limitUsd === null || status.ratio === null) return null;
  const pct = Math.min(100, Math.max(0, Math.round(status.ratio * 100)));
  const barClass =
    status.level === "hard_limit"
      ? "bg-destructive"
      : status.level === "soft_warn"
        ? "bg-warning"
        : "bg-primary";
  return (
    <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
      <div className={`h-full rounded-full transition-all ${barClass}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

export function selectBreakdownRows(
  summary: UsageAnalyticsSnapshot | undefined,
  dimension: UsageBreakdownDimension,
): UsageBucketItem[] {
  if (!summary) return [];
  switch (dimension) {
    case "day":
      return summary.byDay;
    case "month":
      return summary.byMonth;
    case "project":
      return summary.byProject;
    case "role":
      return summary.byRole;
  }
}

export function BudgetUsagePanel({
  summary,
  isLoading,
  days,
  onDaysChange,
  onNotice,
}: {
  summary: UsageAnalyticsSnapshot | undefined;
  isLoading: boolean;
  days: number;
  onDaysChange: (days: number) => void;
  onNotice: (tone: "success" | "info" | "danger", msg: string) => void;
}) {
  const qc = useQueryClient();
  const [dimension, setDimension] = useState<UsageBreakdownDimension>("day");

  const budget: BudgetGuardState | undefined = summary?.budget;
  const [enabled, setEnabled] = useState(true);
  const [dailyLimit, setDailyLimit] = useState("");
  const [monthlyLimit, setMonthlyLimit] = useState("");
  const [softWarnPct, setSoftWarnPct] = useState("80");
  const [timezone, setTimezone] = useState("Asia/Shanghai");
  const [allowManual, setAllowManual] = useState(true);
  const [allowCritical, setAllowCritical] = useState(true);

  useEffect(() => {
    if (!budget) return;
    setEnabled(budget.config.enabled);
    setDailyLimit(budget.config.dailyLimitUsd !== null ? String(budget.config.dailyLimitUsd) : "");
    setMonthlyLimit(
      budget.config.monthlyLimitUsd !== null ? String(budget.config.monthlyLimitUsd) : "",
    );
    setSoftWarnPct(String(Math.round(budget.config.softWarnRatio * 100)));
    setTimezone(budget.config.timezone);
    setAllowManual(budget.config.allowManualWhenExceeded);
    setAllowCritical(budget.config.allowCriticalAlertsWhenExceeded);
  }, [budget]);

  const saveBudget = useMutation({
    mutationFn: async () => {
      const parsedDaily = parseOptionalPositive(dailyLimit);
      if (Number.isNaN(parsedDaily)) throw new Error("日预算上限必须为正数（或留空）");
      const parsedMonthly = parseOptionalPositive(monthlyLimit);
      if (Number.isNaN(parsedMonthly)) throw new Error("月预算上限必须为正数（或留空）");
      const pct = Number(softWarnPct.trim());
      if (!Number.isFinite(pct) || pct <= 0 || pct >= 100) {
        throw new Error("软告警百分比需在 1 到 99 之间（例如 80）");
      }
      const payload: BudgetConfigInput = {
        enabled,
        dailyLimitUsd: parsedDaily,
        monthlyLimitUsd: parsedMonthly,
        softWarnRatio: Number((pct / 100).toFixed(4)),
        timezone: timezone.trim() || "Asia/Shanghai",
        allowManualWhenExceeded: allowManual,
        allowCriticalAlertsWhenExceeded: allowCritical,
      };
      return rpcCall("budget.update", payload, { mutate: true });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.budget() });
      void qc.invalidateQueries({ queryKey: qk.usageSummaryAll() });
      onNotice("success", "全局费用预算护栏已更新");
    },
    onError: (err) => onNotice("danger", errorMessage(err)),
  });

  if (isLoading && !summary) {
    return (
      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-semibold text-foreground">费用账本、预算护栏与缓存命中率</h2>
        <Skeleton className="h-44 w-full rounded-xl" />
      </section>
    );
  }

  const rows = selectBreakdownRows(summary, dimension);
  const rangeTotal = summary?.rangeTotal;
  const hitPct = Math.round((rangeTotal?.cacheHitRate ?? 0) * 100);

  return (
    <section className="flex flex-col gap-3" data-testid="budget-usage-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">费用账本、预算护栏与缓存命中率</h2>
          {budget?.hardCircuitOpen ? (
            <Badge size="sm" variant="error">
              <ShieldAlert className="size-3" />
              <span>硬熔断生效中</span>
            </Badge>
          ) : budget?.level === "soft_warn" ? (
            <Badge size="sm" variant="warning">
              <AlertTriangle className="size-3" />
              <span>已触发软告警</span>
            </Badge>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          {[7, 30, 90].map((d) => (
            <Button
              key={d}
              size="xs"
              variant={days === d ? "default" : "outline"}
              onClick={() => onDaysChange(d)}
            >
              近 {d} 天
            </Button>
          ))}
        </div>
      </div>

      {budget?.warningMessage ? (
        <Alert variant={budget.hardCircuitOpen ? "error" : "warning"}>
          {budget.hardCircuitOpen ? (
            <ShieldAlert className="size-4" />
          ) : (
            <AlertTriangle className="size-4" />
          )}
          <AlertTitle>{budget.hardCircuitOpen ? "预算硬熔断提示" : "预算软告警提示"}</AlertTitle>
          <AlertDescription>{budget.warningMessage}</AlertDescription>
        </Alert>
      ) : null}

      {/* 4 项轻量核心指标卡 */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card className="py-3.5">
          <CardPanel className="flex flex-col gap-1 py-0">
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>今日费用</span>
              {budget ? levelBadge(budget.daily) : null}
            </div>
            <div className="font-mono text-lg font-semibold tabular-nums text-foreground">
              {formatUsd(summary?.today.costUsd ?? 0)}
            </div>
            <div className="font-mono text-[11px] tabular-nums text-muted-foreground">
              {budget?.daily.limitUsd !== null && budget?.daily.limitUsd !== undefined
                ? `上限 ${formatUsd(budget.daily.limitUsd)}`
                : `${summary?.today.runCount ?? 0} 次调用`}
            </div>
            {budget ? <BudgetProgressBar status={budget.daily} /> : null}
          </CardPanel>
        </Card>

        <Card className="py-3.5">
          <CardPanel className="flex flex-col gap-1 py-0">
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>本月费用</span>
              {budget ? levelBadge(budget.monthly) : null}
            </div>
            <div className="font-mono text-lg font-semibold tabular-nums text-foreground">
              {formatUsd(summary?.thisMonth.costUsd ?? 0)}
            </div>
            <div className="font-mono text-[11px] tabular-nums text-muted-foreground">
              {budget?.monthly.limitUsd !== null && budget?.monthly.limitUsd !== undefined
                ? `上限 ${formatUsd(budget.monthly.limitUsd)}`
                : `${summary?.thisMonth.runCount ?? 0} 次调用`}
            </div>
            {budget ? <BudgetProgressBar status={budget.monthly} /> : null}
          </CardPanel>
        </Card>

        <Card className="py-3.5">
          <CardPanel className="flex flex-col gap-1 py-0">
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>近 {days} 天用量</span>
              <Coins className="size-3.5 text-muted-foreground" />
            </div>
            <div className="font-mono text-lg font-semibold tabular-nums text-foreground">
              {formatCompactTokens(rangeTotal?.totalTokens ?? 0)}
            </div>
            <div className="font-mono text-[11px] tabular-nums text-muted-foreground">
              入 {formatCompactTokens(rangeTotal?.inputTokens ?? 0)} / 出{" "}
              {formatCompactTokens(rangeTotal?.outputTokens ?? 0)} · {formatUsd(rangeTotal?.costUsd ?? 0)}
            </div>
          </CardPanel>
        </Card>

        <Card className="py-3.5">
          <CardPanel className="flex flex-col gap-1 py-0">
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>Prompt Cache 命中率</span>
              <Sparkles className="size-3.5 text-muted-foreground" />
            </div>
            <div className="font-mono text-lg font-semibold tabular-nums text-foreground">
              {hitPct}%
            </div>
            <div className="font-mono text-[11px] tabular-nums text-muted-foreground">
              读 {formatCompactTokens(rangeTotal?.cacheReadTokens ?? 0)} / 写{" "}
              {formatCompactTokens(rangeTotal?.cacheWriteTokens ?? 0)}
            </div>
          </CardPanel>
        </Card>
      </div>

      {/* 全局日/月预算上限配置 */}
      <Card className="py-4">
        <CardHeader className="py-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="text-sm">全局日 / 月预算护栏</CardTitle>
              <CardDescription className="text-xs">
                达到软告警线推送提醒；达到 100% 硬熔断线自动暂停非关键后台采集与非紧急提醒。
              </CardDescription>
            </div>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <span>启用护栏</span>
              <Switch checked={enabled} onCheckedChange={setEnabled} aria-label="启用预算护栏" />
            </label>
          </div>
        </CardHeader>
        <CardPanel className="pt-3 pb-0">
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (!saveBudget.isPending) saveBudget.mutate();
            }}
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Field>
                <FieldLabel>日预算上限 (USD)</FieldLabel>
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="留空不限"
                  className="font-mono"
                  value={dailyLimit}
                  onChange={(e) => setDailyLimit(e.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel>月预算上限 (USD)</FieldLabel>
                <Input
                  type="number"
                  step="0.1"
                  min="0"
                  placeholder="留空不限"
                  className="font-mono"
                  value={monthlyLimit}
                  onChange={(e) => setMonthlyLimit(e.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel>软告警阈值 (%)</FieldLabel>
                <Input
                  type="number"
                  step="1"
                  min="1"
                  max="99"
                  className="font-mono"
                  value={softWarnPct}
                  onChange={(e) => setSoftWarnPct(e.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel>归期时区</FieldLabel>
                <Input
                  className="font-mono"
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                />
              </Field>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
              <div className="flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
                <label className="flex items-center gap-2">
                  <Switch
                    checked={allowManual}
                    onCheckedChange={setAllowManual}
                    aria-label="熔断时放行手动发起"
                  />
                  <span>熔断时放行用户手动发起（保留提示）</span>
                </label>
                <label className="flex items-center gap-2">
                  <Switch
                    checked={allowCritical}
                    onCheckedChange={setAllowCritical}
                    aria-label="熔断时放行关键告警"
                  />
                  <span>熔断时放行关键告警（审批/未知回执）</span>
                </label>
              </div>
              <Button type="submit" size="sm" loading={saveBudget.isPending}>
                保存预算策略
              </Button>
            </div>
          </form>
        </CardPanel>
      </Card>

      {/* 日 / 月 / 项目 / 角色 多维明细表 */}
      <Frame>
        <FramePanel className="flex flex-col gap-3 p-3 sm:p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="用量聚合维度">
              {(
                [
                  ["day", "按日"],
                  ["month", "按月"],
                  ["project", "按项目"],
                  ["role", "按角色"],
                ] as const
              ).map(([key, label]) => (
                <Button
                  key={key}
                  size="xs"
                  role="tab"
                  aria-selected={dimension === key}
                  variant={dimension === key ? "default" : "ghost"}
                  onClick={() => setDimension(key)}
                >
                  {label}
                </Button>
              ))}
            </div>
            <span className="font-mono text-[11px] text-muted-foreground">
              时区 {summary?.timezone ?? timezone} · 共 {rows.length} 项
            </span>
          </div>

          {rows.length === 0 ? (
            <div className="py-6 text-center text-xs text-muted-foreground">
              当前统计窗口内尚无 Token 与费用消耗记录。
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>
                    {dimension === "day"
                      ? "日期"
                      : dimension === "month"
                        ? "月份"
                        : dimension === "project"
                          ? "项目"
                          : "角色"}
                  </TableHead>
                  <TableHead className="text-right">调用</TableHead>
                  <TableHead className="text-right">输入 / 输出</TableHead>
                  <TableHead className="text-right">缓存读 / 写</TableHead>
                  <TableHead className="text-right">缓存命中率</TableHead>
                  <TableHead className="text-right">费用</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => (
                  <TableRow key={row.key}>
                    <TableCell>
                      <div className="font-medium text-foreground">{row.label}</div>
                      {row.subtitle ? (
                        <div className="font-mono text-[11px] text-muted-foreground">
                          {row.subtitle}
                        </div>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums">
                      {row.runCount}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums">
                      {formatCompactTokens(row.inputTokens)} / {formatCompactTokens(row.outputTokens)}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums">
                      {formatCompactTokens(row.cacheReadTokens)} /{" "}
                      {formatCompactTokens(row.cacheWriteTokens)}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums">
                      {Math.round(row.cacheHitRate * 100)}%
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs font-medium tabular-nums">
                      {formatUsd(row.costUsd)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </FramePanel>
      </Frame>
    </section>
  );
}
