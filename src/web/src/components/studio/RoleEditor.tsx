import type { RoleCapabilities } from "@pipa/protocol";
import { ChevronDown, Info, ShieldAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Checkbox } from "@/components/ui/checkbox.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog.tsx";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Radio, RadioGroup } from "@/components/ui/radio-group.tsx";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { cn } from "@/lib/utils.ts";
import {
  BLACKBOARD_ACCESS_OPTIONS,
  BUILTIN_TOOL_OPTIONS,
  capabilityToolsForProfile,
  type CapabilityOption,
  EXTERNAL_ACCESS_OPTIONS,
  isCapabilityManagedTool,
  SHELL_ACCESS_OPTIONS,
  WORKSPACE_ACCESS_OPTIONS,
} from "../../lib/format.ts";
import {
  applyRoleCapabilityChange,
  type RoleEditorDraft,
  type useAgentSettings,
} from "./useAgentSettings.ts";

const ROLE_KIND_ITEMS = [
  { value: "worker", label: "Worker（按需派发）" },
  { value: "concierge", label: "Concierge（全局总管家）" },
];

const THINKING_ITEMS = [
  { value: "off", label: "off" },
  { value: "low", label: "low" },
  { value: "medium", label: "medium" },
  { value: "high", label: "high" },
];

function countWorkdirAliases(text: string): number {
  return text
    .split(/[\n,，]+/)
    .map((s) => s.trim())
    .filter(Boolean).length;
}

function CapabilityTierGroup<T extends string>({
  title,
  value,
  options,
  disabled,
  note,
  onChange,
}: {
  title: string;
  value: T;
  options: CapabilityOption<T>[];
  disabled?: boolean;
  note?: string;
  onChange: (next: T) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-xs font-medium text-foreground">{title}</span>
        {note ? <span className="text-[11px] text-muted-foreground">{note}</span> : null}
      </div>
      <RadioGroup
        aria-label={title}
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          if (typeof next === "string") onChange(next as T);
        }}
        className={cn(
          "grid gap-2",
          options.length === 2 ? "grid-cols-1 sm:grid-cols-2" : "grid-cols-1 sm:grid-cols-3",
        )}
      >
        {options.map((opt) => {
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

/** 可复用的角色编辑器主体：供弹窗与 SSR 测试直接渲染验证。 */
export function RoleEditorFormBody({
  skills,
  mcps,
  editingRole,
  setEditingRole,
  defaultAdvancedOpen = false,
}: {
  skills: ReturnType<typeof useAgentSettings>["roleEditor"]["skills"];
  mcps: ReturnType<typeof useAgentSettings>["roleEditor"]["mcps"];
  editingRole: RoleEditorDraft;
  setEditingRole: (next: RoleEditorDraft) => void;
  defaultAdvancedOpen?: boolean;
}) {
  const [advancedOpen, setAdvancedOpen] = useState(defaultAdvancedOpen);
  const roleKey = `${editingRole.id ?? "new"}:${editingRole.slug}`;

  useEffect(() => {
    setAdvancedOpen(defaultAdvancedOpen);
  }, [roleKey, defaultAdvancedOpen]);

  const effectiveCaps: RoleCapabilities = useMemo(
    () => ({
      workspaceAccess: editingRole.kind === "concierge" ? "none" : editingRole.workspaceAccess,
      shellAccess: editingRole.shellAccess,
      externalAccess: editingRole.externalAccess,
      blackboardAccess: editingRole.blackboardAccess,
    }),
    [
      editingRole.kind,
      editingRole.workspaceAccess,
      editingRole.shellAccess,
      editingRole.externalAccess,
      editingRole.blackboardAccess,
    ],
  );

  const effectiveSummary = useMemo(() => {
    const profileAllowed = new Set(capabilityToolsForProfile(effectiveCaps));
    const activeTools = editingRole.builtinTools.filter(
      (t) => !isCapabilityManagedTool(t) || profileAllowed.has(t),
    );
    const trimmedTools = [...profileAllowed].filter((t) => !editingRole.builtinTools.includes(t));
    return {
      activeTools: [...new Set(activeTools)],
      trimmedTools,
    };
  }, [editingRole.builtinTools, effectiveCaps]);

  const aliasCount = countWorkdirAliases(editingRole.allowedWorkdirsText);

  const setCapability = <K extends keyof RoleCapabilities>(key: K, value: RoleCapabilities[K]) => {
    setEditingRole(applyRoleCapabilityChange(editingRole, key, value));
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-3 sm:grid-cols-3">
        <Field>
          <FieldLabel>角色名称 *</FieldLabel>
          <Input
            value={editingRole.name}
            onChange={(e) => setEditingRole({ ...editingRole, name: e.target.value })}
            placeholder="例如：研发工程师"
          />
        </Field>
        <Field>
          <FieldLabel>Slug *</FieldLabel>
          <Input
            value={editingRole.slug}
            onChange={(e) => setEditingRole({ ...editingRole, slug: e.target.value })}
            placeholder="developer"
            className="font-mono"
          />
        </Field>
        <Field>
          <FieldLabel>角色定位</FieldLabel>
          <Select
            items={ROLE_KIND_ITEMS}
            value={editingRole.kind}
            onValueChange={(v) => {
              if (v) {
                const nextKind = v as "concierge" | "worker";
                setEditingRole({
                  ...editingRole,
                  kind: nextKind,
                  ...(nextKind === "concierge" ? { workspaceAccess: "none" as const } : {}),
                });
              }
            }}
          >
            <SelectTrigger aria-label="角色定位" className="min-w-0">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {ROLE_KIND_ITEMS.map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </Field>
      </div>

      <Field>
        <FieldLabel>职责描述（供总管家选角路由）</FieldLabel>
        <Input
          value={editingRole.description}
          onChange={(e) => setEditingRole({ ...editingRole, description: e.target.value })}
          placeholder="一句话说明什么任务应该派给这个角色…"
        />
      </Field>

      <Field>
        <FieldLabel>System Prompt（支持 Markdown）</FieldLabel>
        <Textarea
          rows={4}
          value={editingRole.systemPrompt}
          onChange={(e) => setEditingRole({ ...editingRole, systemPrompt: e.target.value })}
          className="font-mono text-xs"
        />
      </Field>

      {/* 四维正交能力档位配置：替代旧版 allowShell 与 sandbox_exec 双重勾选 */}
      <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs font-medium text-foreground">四维能力档位</div>
          <span className="text-[11px] text-muted-foreground">
            Worker 派生深度恒为 1，任何角色不可标 done 或删档
          </span>
        </div>

        <CapabilityTierGroup
          title="代码工作区"
          value={effectiveCaps.workspaceAccess}
          options={WORKSPACE_ACCESS_OPTIONS}
          disabled={editingRole.kind === "concierge"}
          note={
            editingRole.kind === "concierge"
              ? "总管家全局不绑定仓库；项目对话内按绑定仓库自动只读"
              : undefined
          }
          onChange={(v) => setCapability("workspaceAccess", v)}
        />

        <CapabilityTierGroup
          title="命令行执行"
          value={effectiveCaps.shellAccess}
          options={SHELL_ACCESS_OPTIONS}
          onChange={(v) => setCapability("shellAccess", v)}
        />

        <CapabilityTierGroup
          title="外部世界访问"
          value={effectiveCaps.externalAccess}
          options={EXTERNAL_ACCESS_OPTIONS}
          onChange={(v) => setCapability("externalAccess", v)}
        />

        <CapabilityTierGroup
          title="黑板文档"
          value={effectiveCaps.blackboardAccess}
          options={BLACKBOARD_ACCESS_OPTIONS}
          onChange={(v) => setCapability("blackboardAccess", v)}
        />

        {/* 联动生效工具摘要 */}
        <div className="flex flex-col gap-1.5 border-t border-border pt-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span className="font-medium text-foreground">
              当前生效工具摘要（{effectiveSummary.activeTools.length}）
            </span>
            {effectiveSummary.trimmedTools.length > 0 ? (
              <span className="inline-flex items-center gap-1 text-warning-foreground">
                <ShieldAlert className="size-3" />
                已在高级白名单收窄 {effectiveSummary.trimmedTools.length} 个工具
              </span>
            ) : (
              <span className="text-muted-foreground">与档位自动同步，运行时再取项目权限交集</span>
            )}
          </div>
          <div className="flex flex-wrap gap-1">
            {effectiveSummary.activeTools.length === 0 ? (
              <span className="text-[11px] text-muted-foreground">无可用内置工具</span>
            ) : (
              effectiveSummary.activeTools.map((toolId) => (
                <Badge key={toolId} size="sm" variant="secondary" className="font-mono text-[10px]">
                  {toolId}
                </Badge>
              ))
            )}
          </div>
        </div>
      </div>

      {/* 运行与预算 */}
      <div className="grid gap-3 sm:grid-cols-4">
        <Field>
          <FieldLabel>Runtime 引擎</FieldLabel>
          <Input
            value={editingRole.runtimeId}
            onChange={(e) => setEditingRole({ ...editingRole, runtimeId: e.target.value })}
            className="font-mono text-xs"
          />
        </Field>
        <Field>
          <FieldLabel>执行位置</FieldLabel>
          <Input
            value={editingRole.executionTarget}
            onChange={(e) => setEditingRole({ ...editingRole, executionTarget: e.target.value })}
            className="font-mono text-xs"
          />
        </Field>
        <Field>
          <FieldLabel>覆盖模型（可选）</FieldLabel>
          <Input
            value={editingRole.modelRef}
            onChange={(e) => setEditingRole({ ...editingRole, modelRef: e.target.value })}
            placeholder="provider/model"
            className="font-mono text-xs"
          />
        </Field>
        <Field>
          <FieldLabel>思考等级</FieldLabel>
          <Select
            items={THINKING_ITEMS}
            value={editingRole.thinkingLevel}
            onValueChange={(v) => {
              if (v) {
                setEditingRole({
                  ...editingRole,
                  thinkingLevel: v as "off" | "low" | "medium" | "high",
                });
              }
            }}
          >
            <SelectTrigger aria-label="思考等级" className="min-w-0">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {THINKING_ITEMS.map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </Field>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/25 px-3 py-2.5 text-xs">
        <label className="inline-flex cursor-pointer items-center gap-2">
          <Checkbox
            checked={editingRole.enabled}
            onCheckedChange={(v) => setEditingRole({ ...editingRole, enabled: Boolean(v) })}
          />
          <span>启用此角色</span>
        </label>
        <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
          <span>单次上限</span>
          <Input
            type="number"
            size="sm"
            min={1}
            aria-label="最大执行分钟数"
            value={editingRole.maxRunMinutes}
            onChange={(e) =>
              setEditingRole({ ...editingRole, maxRunMinutes: Number(e.target.value) })
            }
            className="w-20 font-mono tabular-nums"
          />
          <span>分钟</span>
          <Input
            type="number"
            size="sm"
            min={0.1}
            step={0.5}
            aria-label="最大执行费用"
            value={editingRole.maxCostUsd}
            onChange={(e) =>
              setEditingRole({ ...editingRole, maxCostUsd: Number(e.target.value) })
            }
            className="w-20 font-mono tabular-nums"
          />
          <span>USD</span>
        </div>
      </div>

      {/* Skills & MCP */}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/25 p-3">
          <div className="text-xs font-medium text-foreground">绑定 Skills</div>
          {skills.length === 0 ? (
            <div className="text-xs text-muted-foreground">暂无可选技能</div>
          ) : (
            <div className="flex max-h-28 flex-col gap-1.5 overflow-y-auto">
              {skills.map((s) => {
                const checked = editingRole.skillIds.includes(s.id);
                return (
                  <label key={s.id} className="inline-flex cursor-pointer items-center gap-2 text-xs">
                    <Checkbox
                      checked={checked}
                      onCheckedChange={() =>
                        setEditingRole({
                          ...editingRole,
                          skillIds: checked
                            ? editingRole.skillIds.filter((id) => id !== s.id)
                            : [...editingRole.skillIds, s.id],
                        })
                      }
                    />
                    <span>
                      {s.name} ({s.injectMode})
                    </span>
                  </label>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/25 p-3">
          <div className="text-xs font-medium text-foreground">绑定 MCP Servers</div>
          {mcps.length === 0 ? (
            <div className="text-xs text-muted-foreground">暂无可选 MCP 服务</div>
          ) : (
            <div className="flex max-h-28 flex-col gap-1.5 overflow-y-auto">
              {mcps.map((m) => {
                const checked = editingRole.mcpServerIds.includes(m.id);
                return (
                  <label key={m.id} className="inline-flex cursor-pointer items-center gap-2 text-xs">
                    <Checkbox
                      checked={checked}
                      onCheckedChange={() =>
                        setEditingRole({
                          ...editingRole,
                          mcpServerIds: checked
                            ? editingRole.mcpServerIds.filter((id) => id !== m.id)
                            : [...editingRole.mcpServerIds, m.id],
                        })
                      }
                    />
                    <span>
                      {m.name} ({m.transport})
                    </span>
                  </label>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* 默认折叠的高级权限配置：单工具精细白名单 + 远端 ACP 目录别名 */}
      <Collapsible
        open={advancedOpen}
        onOpenChange={setAdvancedOpen}
        className="rounded-lg border border-border bg-muted/15"
      >
        <CollapsibleTrigger
          type="button"
          className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-3 py-2.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-accent/40"
        >
          <span className="flex flex-wrap items-center gap-2">
            <span>高级权限配置</span>
            <span className="font-normal text-muted-foreground">
              单工具精细白名单覆盖 · 跨项目 / 远端 Runner ACP 目录别名
            </span>
            {aliasCount > 0 ? (
              <Badge size="sm" variant="outline" className="font-mono tabular-nums">
                别名 {aliasCount}
              </Badge>
            ) : null}
          </span>
          <ChevronDown
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform",
              advancedOpen && "rotate-180",
            )}
          />
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <div className="flex flex-col gap-4 border-t border-border p-3">
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
                <span className="font-medium text-foreground">单工具精细白名单覆盖</span>
                <span className="text-[11px] text-muted-foreground">
                  运行时强制与上方四维能力档位取交集，勾选超出档位的工具不会扩权
                </span>
              </div>
              <div className="grid gap-1.5 sm:grid-cols-3">
                {BUILTIN_TOOL_OPTIONS.filter(
                  (opt) => !opt.conciergeOnly || editingRole.kind === "concierge",
                ).map((opt) => {
                  const checked = editingRole.builtinTools.includes(opt.id);
                  return (
                    <label
                      key={opt.id}
                      title={opt.hint}
                      className="flex cursor-pointer items-center gap-2 rounded-md border border-border bg-background/60 px-2.5 py-1.5 text-xs"
                    >
                      <Checkbox
                        checked={checked}
                        onCheckedChange={() =>
                          setEditingRole({
                            ...editingRole,
                            builtinTools: checked
                              ? editingRole.builtinTools.filter((t) => t !== opt.id)
                              : [...editingRole.builtinTools, opt.id],
                          })
                        }
                      />
                      <span className="truncate font-mono">{opt.label}</span>
                    </label>
                  );
                })}
              </div>
            </div>

            <Field className="gap-1.5">
              <FieldLabel>高级：跨项目 / 远端 Runner ACP 目录别名（allowedWorkdirs）</FieldLabel>
              <Textarea
                rows={2}
                value={editingRole.allowedWorkdirsText}
                onChange={(e) =>
                  setEditingRole({ ...editingRole, allowedWorkdirsText: e.target.value })
                }
                placeholder="repo, web（逗号或换行分隔）"
                className="font-mono text-xs"
              />
              <FieldDescription className="flex items-start gap-1.5">
                <Info className="mt-0.5 size-3.5 shrink-0" />
                <span>
                  本地项目开发只需在项目设置绑定目录，无需在此填写路径。此处仅用于跨项目或远端
                  Runner ACP 配置中 workdirs 登记的目录别名，而非宿主绝对路径。
                </span>
              </FieldDescription>
            </Field>
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}

export function RoleEditor({
  skills,
  mcps,
  editingRole,
  setEditingRole,
  saving,
  handleSaveRole,
}: ReturnType<typeof useAgentSettings>["roleEditor"]) {
  return (
    <Dialog open={Boolean(editingRole)} onOpenChange={(next) => !next && setEditingRole(null)}>
      <DialogPopup className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            {editingRole?.id ? `编辑角色：${editingRole.name}` : "新建自定义角色"}
          </DialogTitle>
          <DialogDescription>
            通过四维正交能力档位定义角色权限边界，运行时自动与项目安全模式及隔离规则取交集。
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {editingRole ? (
            <RoleEditorFormBody
              skills={skills}
              mcps={mcps}
              editingRole={editingRole}
              setEditingRole={setEditingRole}
            />
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>取消</DialogClose>
          <Button
            loading={saving}
            disabled={!editingRole?.name.trim() || !editingRole?.slug.trim()}
            onClick={() => void handleSaveRole()}
          >
            保存角色
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
