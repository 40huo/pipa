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
import type { useAgentSettings } from "./useAgentSettings.ts";

const INJECT_MODE_ITEMS = [
  { value: "on_demand", label: "on_demand（渐进披露，推荐）" },
  { value: "always", label: "always（常驻系统提示词）" },
];

const MCP_TRANSPORT_ITEMS = [
  { value: "stdio", label: "stdio（子进程）" },
  { value: "http", label: "http（远程端点）" },
];

export function CapabilityEditors({
  editingSkill, setEditingSkill, editingMcp, setEditingMcp, saving, handleSaveSkill, handleSaveMcp,
}: ReturnType<typeof useAgentSettings>["capabilityEditors"]) {
  return (
    <>
      {/* Skill 编辑弹窗 */}
      <Dialog open={Boolean(editingSkill)} onOpenChange={(next) => !next && setEditingSkill(null)}>
        <DialogPopup className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>
              {editingSkill?.id ? `编辑技能：${editingSkill.name}` : "新建技能（SKILL.md）"}
            </DialogTitle>
            <DialogDescription>配置技能元数据与 Markdown 规范正文。</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {editingSkill ? (
              <div className="flex flex-col gap-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field>
                    <FieldLabel>名称 *</FieldLabel>
                    <Input
                      value={editingSkill.name}
                      onChange={(e) => setEditingSkill({ ...editingSkill, name: e.target.value })}
                    />
                  </Field>
                  <Field>
                    <FieldLabel>Slug *</FieldLabel>
                    <Input
                      value={editingSkill.slug}
                      onChange={(e) => setEditingSkill({ ...editingSkill, slug: e.target.value })}
                      className="font-mono"
                    />
                  </Field>
                </div>
                <div className="grid items-end gap-3 sm:grid-cols-2">
                  <Field>
                    <FieldLabel>注入模式</FieldLabel>
                    <Select
                      items={INJECT_MODE_ITEMS}
                      value={editingSkill.injectMode}
                      onValueChange={(v) => {
                        if (v) {
                          setEditingSkill({
                            ...editingSkill,
                            injectMode: v as "on_demand" | "always",
                          });
                        }
                      }}
                    >
                      <SelectTrigger aria-label="注入模式" className="min-w-0">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectPopup>
                        {INJECT_MODE_ITEMS.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </Field>
                  <label className="inline-flex cursor-pointer items-center gap-2 pb-1.5 text-xs">
                    <Checkbox
                      checked={editingSkill.enabled}
                      onCheckedChange={(v) =>
                        setEditingSkill({ ...editingSkill, enabled: Boolean(v) })
                      }
                    />
                    <span>启用此技能</span>
                  </label>
                </div>
                <Field>
                  <FieldLabel>摘要描述</FieldLabel>
                  <Input
                    value={editingSkill.description}
                    onChange={(e) =>
                      setEditingSkill({ ...editingSkill, description: e.target.value })
                    }
                    placeholder="供模型决定是否按需读取此技能"
                  />
                </Field>
                <Field>
                  <FieldLabel>技能正文（Markdown）*</FieldLabel>
                  <Textarea
                    rows={7}
                    value={editingSkill.contentMd}
                    onChange={(e) =>
                      setEditingSkill({ ...editingSkill, contentMd: e.target.value })
                    }
                    className="font-mono text-xs"
                  />
                </Field>
              </div>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>取消</DialogClose>
            <Button
              loading={saving}
              disabled={!editingSkill?.name.trim() || !editingSkill?.slug.trim()}
              onClick={() => void handleSaveSkill()}
            >
              保存技能
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      {/* MCP 编辑弹窗 */}
      <Dialog open={Boolean(editingMcp)} onOpenChange={(next) => !next && setEditingMcp(null)}>
        <DialogPopup className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>
              {editingMcp?.id ? `编辑 MCP：${editingMcp.name}` : "添加 MCP Server"}
            </DialogTitle>
            <DialogDescription>
              配置 stdio 或 HTTP MCP 服务，凭证仅加密落盘不回显。
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {editingMcp ? (
              <div className="flex flex-col gap-3">
                <div className="grid gap-3 sm:grid-cols-3">
                  <Field>
                    <FieldLabel>名称 *</FieldLabel>
                    <Input
                      value={editingMcp.name}
                      onChange={(e) => setEditingMcp({ ...editingMcp, name: e.target.value })}
                    />
                  </Field>
                  <Field>
                    <FieldLabel>Slug *</FieldLabel>
                    <Input
                      value={editingMcp.slug}
                      onChange={(e) => setEditingMcp({ ...editingMcp, slug: e.target.value })}
                      className="font-mono"
                    />
                  </Field>
                  <Field>
                    <FieldLabel>传输协议</FieldLabel>
                    <Select
                      items={MCP_TRANSPORT_ITEMS}
                      value={editingMcp.transport}
                      onValueChange={(v) => {
                        if (v) {
                          setEditingMcp({
                            ...editingMcp,
                            transport: v as "stdio" | "http",
                          });
                        }
                      }}
                    >
                      <SelectTrigger aria-label="传输协议" className="min-w-0">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectPopup>
                        {MCP_TRANSPORT_ITEMS.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </Field>
                </div>

                {editingMcp.transport === "stdio" ? (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field>
                      <FieldLabel>命令 *</FieldLabel>
                      <Input
                        value={editingMcp.command}
                        onChange={(e) => setEditingMcp({ ...editingMcp, command: e.target.value })}
                        placeholder="npx / uvx / bun"
                        className="font-mono"
                      />
                    </Field>
                    <Field>
                      <FieldLabel>参数（空格分隔）</FieldLabel>
                      <Input
                        value={editingMcp.argsText}
                        onChange={(e) => setEditingMcp({ ...editingMcp, argsText: e.target.value })}
                        placeholder="-y @modelcontextprotocol/server"
                        className="font-mono"
                      />
                    </Field>
                  </div>
                ) : (
                  <Field>
                    <FieldLabel>HTTP URL *</FieldLabel>
                    <Input
                      type="url"
                      value={editingMcp.url}
                      onChange={(e) => setEditingMcp({ ...editingMcp, url: e.target.value })}
                      placeholder="https://mcp.example.com/rpc"
                      className="font-mono"
                    />
                  </Field>
                )}

                <div className="grid gap-3 sm:grid-cols-2">
                  <Field>
                    <FieldLabel>环境变量（KEY=VALUE）</FieldLabel>
                    <Textarea
                      rows={3}
                      value={editingMcp.envText}
                      onChange={(e) => setEditingMcp({ ...editingMcp, envText: e.target.value })}
                      placeholder="API_TOKEN=xxx"
                      className="font-mono text-xs"
                    />
                    <FieldDescription>留空保留旧值</FieldDescription>
                  </Field>
                  <Field>
                    <FieldLabel>Headers（Key: Value）</FieldLabel>
                    <Textarea
                      rows={3}
                      value={editingMcp.headersText}
                      onChange={(e) =>
                        setEditingMcp({ ...editingMcp, headersText: e.target.value })
                      }
                      placeholder="Authorization: Bearer xxx"
                      className="font-mono text-xs"
                    />
                    <FieldDescription>留空保留旧值</FieldDescription>
                  </Field>
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <Field>
                    <FieldLabel>工具白名单（逗号分隔）</FieldLabel>
                    <Input
                      value={editingMcp.toolAllowlistText}
                      onChange={(e) =>
                        setEditingMcp({ ...editingMcp, toolAllowlistText: e.target.value })
                      }
                      placeholder="留空表示全部允许"
                      className="font-mono text-xs"
                    />
                  </Field>
                  <Field>
                    <FieldLabel>强制过 Gate 工具</FieldLabel>
                    <Input
                      value={editingMcp.requireGateToolsText}
                      onChange={(e) =>
                        setEditingMcp({ ...editingMcp, requireGateToolsText: e.target.value })
                      }
                      placeholder="send_email, create_order"
                      className="font-mono text-xs"
                    />
                  </Field>
                </div>

                <label className="inline-flex cursor-pointer items-center gap-2 text-xs">
                  <Checkbox
                    checked={editingMcp.enabled}
                    onCheckedChange={(v) => setEditingMcp({ ...editingMcp, enabled: Boolean(v) })}
                  />
                  <span>启用此 MCP 服务</span>
                </label>
              </div>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>取消</DialogClose>
            <Button
              loading={saving}
              disabled={!editingMcp?.name.trim() || !editingMcp?.slug.trim()}
              onClick={() => void handleSaveMcp()}
            >
              保存 MCP
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
