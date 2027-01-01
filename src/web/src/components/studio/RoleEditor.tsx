import { Button } from "@/components/ui/button.tsx";
import { Checkbox } from "@/components/ui/checkbox.tsx";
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
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { BUILTIN_TOOL_OPTIONS } from "../../lib/format.ts";
import type { useAgentSettings } from "./useAgentSettings.ts";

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

export function RoleEditor({
  skills, mcps, editingRole, setEditingRole, saving, handleSaveRole,
}: ReturnType<typeof useAgentSettings>["roleEditor"]) {
  return (
    <Dialog open={Boolean(editingRole)} onOpenChange={(next) => !next && setEditingRole(null)}>
      <DialogPopup className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {editingRole?.id ? `编辑角色：${editingRole.name}` : "新建自定义角色"}
          </DialogTitle>
          <DialogDescription>
            配置角色提示词、Runtime 引擎、工具白名单、绑定技能与 MCP 服务。
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {editingRole ? (
            <div className="flex flex-col gap-4">
              <div className="grid gap-3 sm:grid-cols-3">
                <Field>
                  <FieldLabel>角色名称 *</FieldLabel>
                  <Input
                    value={editingRole.name}
                    onChange={(e) => setEditingRole({ ...editingRole, name: e.target.value })}
                    placeholder="例如：竞品研究员"
                  />
                </Field>
                <Field>
                  <FieldLabel>Slug *</FieldLabel>
                  <Input
                    value={editingRole.slug}
                    onChange={(e) => setEditingRole({ ...editingRole, slug: e.target.value })}
                    placeholder="competitor-analyst"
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
                        setEditingRole({
                          ...editingRole,
                          kind: v as "concierge" | "worker",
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
                  onChange={(e) =>
                    setEditingRole({ ...editingRole, systemPrompt: e.target.value })
                  }
                  className="font-mono text-xs"
                />
              </Field>

              <div className="grid gap-3 sm:grid-cols-4">
                <Field>
                  <FieldLabel>Runtime 引擎</FieldLabel>
                  <Input
                    value={editingRole.runtimeId}
                    onChange={(e) =>
                      setEditingRole({ ...editingRole, runtimeId: e.target.value })
                    }
                    className="font-mono text-xs"
                  />
                </Field>
                <Field>
                  <FieldLabel>执行位置</FieldLabel>
                  <Input
                    value={editingRole.executionTarget}
                    onChange={(e) =>
                      setEditingRole({ ...editingRole, executionTarget: e.target.value })
                    }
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

              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
                  <span className="font-medium text-foreground">内置工具白名单</span>
                  <span className="text-muted-foreground">
                    Worker 派生深度恒为 1，任何角色不可标 done 或删档
                  </span>
                </div>
                <div className="grid gap-2 sm:grid-cols-3">
                  {BUILTIN_TOOL_OPTIONS.filter(
                    (opt) => !opt.conciergeOnly || editingRole.kind === "concierge",
                  ).map((opt) => {
                    const checked = editingRole.builtinTools.includes(opt.id);
                    return (
                      <label
                        key={opt.id}
                        title={opt.hint}
                        className="flex cursor-pointer items-center gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs"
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
                        <span className="font-mono">{opt.label}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/30 p-3">
                  <div className="text-xs font-medium text-foreground">绑定 Skills</div>
                  {skills.length === 0 ? (
                    <div className="text-xs text-muted-foreground">暂无可选技能</div>
                  ) : (
                    <div className="flex max-h-28 flex-col gap-1.5 overflow-y-auto">
                      {skills.map((s) => {
                        const checked = editingRole.skillIds.includes(s.id);
                        return (
                          <label
                            key={s.id}
                            className="inline-flex cursor-pointer items-center gap-2 text-xs"
                          >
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

                <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/30 p-3">
                  <div className="text-xs font-medium text-foreground">绑定 MCP Servers</div>
                  {mcps.length === 0 ? (
                    <div className="text-xs text-muted-foreground">暂无可选 MCP 服务</div>
                  ) : (
                    <div className="flex max-h-28 flex-col gap-1.5 overflow-y-auto">
                      {mcps.map((m) => {
                        const checked = editingRole.mcpServerIds.includes(m.id);
                        return (
                          <label
                            key={m.id}
                            className="inline-flex cursor-pointer items-center gap-2 text-xs"
                          >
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

              <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-muted/30 p-3">
                <div className="text-xs font-medium text-foreground">安全与预算策略</div>
                <div className="grid gap-2.5 sm:grid-cols-2">
                  <label className="inline-flex cursor-pointer items-center gap-2 text-xs">
                    <Checkbox
                      checked={editingRole.enabled}
                      onCheckedChange={(v) =>
                        setEditingRole({ ...editingRole, enabled: Boolean(v) })
                      }
                    />
                    <span>启用此角色</span>
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-2 text-xs">
                    <Checkbox
                      checked={editingRole.allowExternalActions}
                      onCheckedChange={(v) =>
                        setEditingRole({ ...editingRole, allowExternalActions: Boolean(v) })
                      }
                    />
                    <span>允许外部写动作（仍过 Gate）</span>
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-2 text-xs">
                    <Checkbox
                      checked={editingRole.allowShell}
                      onCheckedChange={(v) =>
                        setEditingRole({ ...editingRole, allowShell: Boolean(v) })
                      }
                    />
                    <span>允许受控 Shell（仅受信角色）</span>
                  </label>
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Input
                      type="number"
                      size="sm"
                      min={1}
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
                      value={editingRole.maxCostUsd}
                      onChange={(e) =>
                        setEditingRole({ ...editingRole, maxCostUsd: Number(e.target.value) })
                      }
                      className="w-20 font-mono tabular-nums"
                    />
                    <span>USD</span>
                  </div>
                </div>
                {editingRole.allowShell ? (
                  <Field>
                    <FieldLabel>允许工作目录别名（逗号或换行分隔）</FieldLabel>
                    <Input
                      value={editingRole.allowedWorkdirsText}
                      onChange={(e) =>
                        setEditingRole({ ...editingRole, allowedWorkdirsText: e.target.value })
                      }
                      placeholder="repo, web"
                      className="font-mono text-xs"
                    />
                    <FieldDescription>
                      填写 ACP 或远端 Runner 配置中 workdirs 登记的目录别名，而非宿主绝对路径。
                    </FieldDescription>
                  </Field>
                ) : null}
              </div>
            </div>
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
