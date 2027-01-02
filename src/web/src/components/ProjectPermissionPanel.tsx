// 项目安全模式选择器与权威生效权限矩阵（直接消费后端 permissionSummary，前端不推导业务权限）
import type {
  EffectiveRolePermission,
  ProjectPermissionMode,
  ProjectPermissionSummary,
} from "@pipa/protocol";
import { Shield, ShieldAlert, ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge.tsx";
import { Radio, RadioGroup } from "@/components/ui/radio-group.tsx";
import { cn } from "@/lib/utils.ts";
import { PROJECT_PERMISSION_MODE_OPTIONS } from "../lib/format.ts";

interface ProjectPermissionModeSelectorProps {
  value: ProjectPermissionMode;
  onChange: (next: ProjectPermissionMode) => void;
  disabled?: boolean;
  compact?: boolean;
  ariaLabel?: string;
}

export function ProjectPermissionModeSelector({
  value,
  onChange,
  disabled,
  compact = false,
  ariaLabel = "项目安全模式",
}: ProjectPermissionModeSelectorProps) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">项目安全模式</span>
      </div>
      <RadioGroup
        aria-label={ariaLabel}
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          if (next === "standard" || next === "read_only" || next === "strict") {
            onChange(next);
          }
        }}
        className={cn("grid gap-1.5", compact ? "grid-cols-1" : "grid-cols-1 sm:grid-cols-3")}
      >
        {PROJECT_PERMISSION_MODE_OPTIONS.map((opt) => {
          const selected = value === opt.value;
          return (
            <label
              key={opt.value}
              className={cn(
                "flex cursor-pointer items-start gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors",
                disabled && "cursor-not-allowed opacity-60",
                selected
                  ? "border-primary bg-primary/5 text-foreground ring-1 ring-primary/20"
                  : "border-border bg-muted/25 text-muted-foreground hover:bg-accent/40 hover:text-foreground",
              )}
            >
              <Radio value={opt.value} className="mt-0.5 shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="text-xs font-medium leading-tight text-foreground">
                  {opt.label}
                </div>
                <div className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
                  {opt.description}
                </div>
              </div>
            </label>
          );
        })}
      </RadioGroup>
    </div>
  );
}

function modeMeta(mode: ProjectPermissionMode) {
  return (
    PROJECT_PERMISSION_MODE_OPTIONS.find((opt) => opt.value === mode) ??
    PROJECT_PERMISSION_MODE_OPTIONS[0]!
  );
}

function workspaceBadge(access: EffectiveRolePermission["workspaceAccess"]) {
  switch (access) {
    case "worktree_write":
      return { label: "Worktree 可写", variant: "info" as const };
    case "read_only":
      return { label: "代码只读", variant: "secondary" as const };
    case "none":
      return { label: "无代码访问", variant: "outline" as const };
  }
}

function PermissionRow({
  role,
  isLead,
}: {
  role: EffectiveRolePermission;
  isLead?: boolean;
}) {
  const ws = workspaceBadge(role.workspaceAccess);
  return (
    <div
      data-permission-role={role.slug}
      className="flex flex-col gap-1.5 px-3.5 py-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="truncate font-medium text-foreground">{role.name}</span>
          {isLead ? (
            <Badge size="sm" variant="info">
              主管
            </Badge>
          ) : (
            <span className="font-mono text-[10px] text-muted-foreground">{role.slug}</span>
          )}
        </div>
        <Badge size="sm" variant={ws.variant}>
          {ws.label}
        </Badge>
      </div>

      <div className="text-[11px] leading-snug text-muted-foreground">{role.summary}</div>

      {role.requiresManualDispatch || role.requiresShellApproval ? (
        <div className="flex flex-wrap gap-1">
          {role.requiresManualDispatch ? (
            <Badge size="sm" variant="warning">
              人工确认派工
            </Badge>
          ) : null}
          {role.requiresShellApproval ? (
            <Badge size="sm" variant="warning">
              写命令需审批
            </Badge>
          ) : null}
        </div>
      ) : null}

      {role.reasons.length > 0 ? (
        <div className="text-[10px] leading-snug text-muted-foreground/85">
          {role.reasons.join("；")}
        </div>
      ) : null}
    </div>
  );
}

interface ProjectPermissionMatrixProps {
  summary?: ProjectPermissionSummary | null;
}

export function ProjectPermissionMatrix({ summary }: ProjectPermissionMatrixProps) {
  if (!summary) {
    return (
      <div className="px-3.5 py-3 text-xs text-muted-foreground">
        暂无后端权限矩阵数据，请刷新项目详情后重试。
      </div>
    );
  }

  const mode = modeMeta(summary.permissionMode);
  const ModeIcon =
    summary.permissionMode === "read_only"
      ? Shield
      : summary.permissionMode === "strict"
        ? ShieldAlert
        : ShieldCheck;

  return (
    <div className="flex flex-col divide-y divide-border" data-slot="permission-matrix">
      <div className="flex flex-wrap items-center justify-between gap-2 bg-muted/25 px-3.5 py-2 text-[11px]">
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
          <ModeIcon className="size-3.5 text-muted-foreground" />
          <span>{mode.shortLabel}</span>
        </span>
        <Badge size="sm" variant={summary.repoConfigured ? "success" : "outline"}>
          {summary.repoConfigured ? "已绑定仓库" : "未绑定仓库"}
        </Badge>
      </div>

      {summary.lead ? (
        <PermissionRow role={summary.lead} isLead />
      ) : (
        <div className="px-3.5 py-2.5 text-[11px] text-muted-foreground">
          当前项目主管未启用。
        </div>
      )}

      {summary.workers.length === 0 ? (
        <div className="px-3.5 py-2.5 text-[11px] text-muted-foreground">
          暂无启用的 Worker 角色。
        </div>
      ) : (
        summary.workers.map((worker) => (
          <PermissionRow key={worker.roleId} role={worker} />
        ))
      )}
    </div>
  );
}
