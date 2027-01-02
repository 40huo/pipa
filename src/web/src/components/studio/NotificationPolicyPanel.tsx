import { errorMessage } from "@/lib/utils.ts";
import type { NotificationPolicy, NotificationPolicyInput } from "@pipa/protocol";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Bell, Moon } from "lucide-react";
import { useEffect, useState } from "react";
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
import { Input } from "@/components/ui/input.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { qk } from "../../lib/query.ts";
import { rpcCall } from "../../lib/rpc.ts";

const HH_MM_RE = /^(\d{2}):(\d{2})$/;

export function isValidHhMm(raw: string): boolean {
  const m = HH_MM_RE.exec(raw.trim());
  if (!m) return false;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h >= 0 && h <= 23 && min >= 0 && min <= 59;
}

export function isQuietHoursWindowActive(
  policy: Pick<
    NotificationPolicy,
    "quietHoursEnabled" | "quietHoursStart" | "quietHoursEnd" | "quietHoursTimezone"
  >,
  nowMs = Date.now(),
): boolean {
  if (!policy.quietHoursEnabled) return false;
  if (!isValidHhMm(policy.quietHoursStart) || !isValidHhMm(policy.quietHoursEnd)) return false;
  const [sh, sm] = policy.quietHoursStart.trim().split(":").map(Number);
  const [eh, em] = policy.quietHoursEnd.trim().split(":").map(Number);
  const startMin = sh! * 60 + sm!;
  const endMin = eh! * 60 + em!;
  if (startMin === endMin) return false;
  let nowMin: number;
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: policy.quietHoursTimezone || "Asia/Shanghai",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(nowMs));
    const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0) % 24;
    const min = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
    nowMin = h * 60 + min;
  } catch {
    return false;
  }
  return startMin < endMin
    ? nowMin >= startMin && nowMin < endMin
    : nowMin >= startMin || nowMin < endMin;
}

export function NotificationPolicyPanel({
  policy,
  isLoading,
  onNotice,
}: {
  policy: NotificationPolicy | undefined;
  isLoading: boolean;
  onNotice: (tone: "success" | "info" | "danger", msg: string) => void;
}) {
  const qc = useQueryClient();
  const [quietEnabled, setQuietEnabled] = useState(false);
  const [quietStart, setQuietStart] = useState("23:00");
  const [quietEnd, setQuietEnd] = useState("08:00");
  const [quietTimezone, setQuietTimezone] = useState("Asia/Shanghai");
  const [suppressImWhenWebActive, setSuppressImWhenWebActive] = useState(true);
  const [typingYieldSec, setTypingYieldSec] = useState("15");

  useEffect(() => {
    if (!policy) return;
    setQuietEnabled(policy.quietHoursEnabled);
    setQuietStart(policy.quietHoursStart);
    setQuietEnd(policy.quietHoursEnd);
    setQuietTimezone(policy.quietHoursTimezone);
    setSuppressImWhenWebActive(policy.suppressImWhenWebActive);
    setTypingYieldSec(String(Math.round(policy.typingYieldTtlMs / 1000)));
  }, [policy]);

  const savePolicy = useMutation({
    mutationFn: async () => {
      if (!isValidHhMm(quietStart)) {
        throw new Error("免打扰开始时间格式需为 HH:mm（例如 23:00）");
      }
      if (!isValidHhMm(quietEnd)) {
        throw new Error("免打扰结束时间格式需为 HH:mm（例如 08:00）");
      }
      const sec = Number(typingYieldSec.trim());
      if (!Number.isFinite(sec) || sec < 3 || sec > 60) {
        throw new Error("打字礼让超时需在 3 到 60 秒之间");
      }
      const payload: NotificationPolicyInput = {
        quietHoursEnabled: quietEnabled,
        quietHoursStart: quietStart.trim(),
        quietHoursEnd: quietEnd.trim(),
        quietHoursTimezone: quietTimezone.trim() || "Asia/Shanghai",
        suppressImWhenWebActive,
        typingYieldTtlMs: Math.round(sec * 1000),
      };
      return rpcCall("notifications.policy.update", payload, { mutate: true });
    },
    onSuccess: (updated) => {
      qc.setQueryData(qk.notificationPolicy(), updated);
      void qc.invalidateQueries({ queryKey: qk.conciergeStatus() });
      onNotice("success", "通知与免打扰策略已保存");
    },
    onError: (err) => onNotice("danger", errorMessage(err)),
  });

  if (isLoading && !policy) {
    return (
      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-semibold text-foreground">通知与免打扰策略</h2>
        <Skeleton className="h-44 w-full rounded-xl" />
      </section>
    );
  }

  const effectivePolicy: NotificationPolicy = policy ?? {
    quietHoursEnabled: quietEnabled,
    quietHoursStart: quietStart,
    quietHoursEnd: quietEnd,
    quietHoursTimezone: quietTimezone,
    suppressImWhenWebActive,
    typingYieldTtlMs: Math.round(Number(typingYieldSec || "15") * 1000),
    updatedAt: 0,
  };
  const quietNow = isQuietHoursWindowActive(effectivePolicy);

  return (
    <section className="flex flex-col gap-3" data-testid="notification-policy-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">通知与免打扰策略</h2>
          {effectivePolicy.quietHoursEnabled ? (
            quietNow ? (
              <Badge size="sm" variant="warning">
                <Moon className="size-3" />
                <span>免打扰中</span>
              </Badge>
            ) : (
              <Badge size="sm" variant="secondary">
                <Bell className="size-3" />
                <span>时段外·正常推送</span>
              </Badge>
            )
          ) : (
            <Badge size="sm" variant="outline">
              未开启免打扰
            </Badge>
          )}
        </div>
      </div>

      <Card className="py-4">
        <CardHeader className="py-0">
          <CardTitle className="text-sm">Quiet Hours、在场分流与打字礼让</CardTitle>
          <CardDescription className="text-xs">
            免打扰与打字期普通推送自动暂缓进待汇报池；L2 关键告警（ActionGate 审批、未知回执止血、预算硬熔断与紧急级别）始终穿透直达 IM。
          </CardDescription>
        </CardHeader>
        <CardPanel className="flex flex-col gap-4 pt-3 pb-0">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col gap-0.5">
              <span className="text-xs font-medium text-foreground">启用全局免打扰时段（Quiet Hours）</span>
              <span className="text-[11px] text-muted-foreground">
                支持跨午夜时段，例如 23:00 至 08:00；L0 静默仅落账本，L1 仅留待汇报池。
              </span>
            </div>
            <Switch
              checked={quietEnabled}
              onCheckedChange={setQuietEnabled}
              aria-label="启用全局免打扰时段"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
            <Field>
              <FieldLabel htmlFor="quiet-start">开始时间</FieldLabel>
              <Input
                id="quiet-start"
                type="text"
                placeholder="23:00"
                value={quietStart}
                onChange={(e) => setQuietStart(e.target.value)}
                disabled={!quietEnabled}
                className="font-mono"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="quiet-end">结束时间</FieldLabel>
              <Input
                id="quiet-end"
                type="text"
                placeholder="08:00"
                value={quietEnd}
                onChange={(e) => setQuietEnd(e.target.value)}
                disabled={!quietEnabled}
                className="font-mono"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="quiet-tz">判定时区</FieldLabel>
              <Input
                id="quiet-tz"
                type="text"
                placeholder="Asia/Shanghai"
                value={quietTimezone}
                onChange={(e) => setQuietTimezone(e.target.value)}
                disabled={!quietEnabled}
                className="font-mono"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="typing-ttl">打字礼让 TTL（秒）</FieldLabel>
              <Input
                id="typing-ttl"
                type="number"
                min={3}
                max={60}
                value={typingYieldSec}
                onChange={(e) => setTypingYieldSec(e.target.value)}
                className="font-mono"
              />
            </Field>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
            <div className="flex flex-col gap-0.5">
              <span className="text-xs font-medium text-foreground">Web 活跃时抑制重复 IM 推送</span>
              <span className="text-[11px] text-muted-foreground">
                当您在 Web 端处于活跃（active）在场态时，普通通知仅站内展示，避免手机 IM 重复弹窗。
              </span>
            </div>
            <Switch
              checked={suppressImWhenWebActive}
              onCheckedChange={setSuppressImWhenWebActive}
              aria-label="Web 活跃时抑制重复 IM 推送"
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button
              size="sm"
              loading={savePolicy.isPending}
              onClick={() => savePolicy.mutate()}
            >
              保存策略
            </Button>
          </div>
        </CardPanel>
      </Card>
    </section>
  );
}
