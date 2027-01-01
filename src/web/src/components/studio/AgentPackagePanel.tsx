import { Download, Upload } from "lucide-react";
import { Button } from "@/components/ui/button.tsx";
import {
  Card,
  CardDescription,
  CardFooter,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@/components/ui/card.tsx";
import { Checkbox } from "@/components/ui/checkbox.tsx";
import { Field, FieldLabel } from "@/components/ui/field.tsx";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.tsx";
import { TabsPanel } from "@/components/ui/tabs.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { CodeBlock } from "../CodeBlock.tsx";
import { CopyButton } from "../CopyButton.tsx";
import type { useAgentSettings } from "./useAgentSettings.ts";

export function AgentPackagePanel({
  skills, exportRoleId, setExportRoleId, exportSkillIds, setExportSkillIds, exportedPkg,
  importRoleYaml, setImportRoleYaml, importSkillsText, setImportSkillsText, importJsonText,
  setImportJsonText, roleSelectItems, handleExportPackage, handleImportPackage,
  handleDownloadExported,
}: ReturnType<typeof useAgentSettings>["packages"]) {
  return (
    <TabsPanel value="packages" className="m-0">
      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="gap-3 py-4">
          <CardHeader className="py-0">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Download className="size-4 text-success-foreground" />
              <span>导出无密钥角色 / 技能包</span>
            </CardTitle>
            <CardDescription className="text-xs">
              自动剥离 MCP 凭证、模型密钥与本机路径，并拦截正文中的疑似 Token。
            </CardDescription>
          </CardHeader>
          <CardPanel className="flex flex-col gap-3 py-0">
            <div className="flex gap-2">
              <div className="min-w-0 flex-1">
                <Select
                  items={roleSelectItems}
                  value={exportRoleId}
                  onValueChange={(v) => setExportRoleId(v ?? "")}
                >
                  <SelectTrigger size="sm" aria-label="选择导出角色" className="min-w-0">
                    <SelectValue placeholder="选择角色（含绑定技能）…" />
                  </SelectTrigger>
                  <SelectPopup>
                    {roleSelectItems.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              <Button
                size="sm"
                disabled={!exportRoleId}
                onClick={() => void handleExportPackage(exportRoleId)}
              >
                导出角色
              </Button>
            </div>

            {skills.length > 0 ? (
              <div className="flex flex-col gap-2 border-t border-border pt-3">
                <div className="text-xs text-muted-foreground">或仅导出选定技能</div>
                <div className="flex flex-wrap gap-3">
                  {skills.map((s) => {
                    const checked = exportSkillIds.includes(s.id);
                    return (
                      <label
                        key={s.id}
                        className="inline-flex cursor-pointer items-center gap-1.5 text-xs"
                      >
                        <Checkbox
                          checked={checked}
                          onCheckedChange={() =>
                            setExportSkillIds((prev) =>
                              checked ? prev.filter((id) => id !== s.id) : [...prev, s.id],
                            )
                          }
                        />
                        <span>{s.name}</span>
                      </label>
                    );
                  })}
                </div>
                <div>
                  <Button
                    variant="outline"
                    size="xs"
                    disabled={exportSkillIds.length === 0}
                    onClick={() => void handleExportPackage(undefined, exportSkillIds)}
                  >
                    导出所选技能
                  </Button>
                </div>
              </div>
            ) : null}

            {exportedPkg ? (
              <div className="flex flex-col gap-2 border-t border-border pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    已导出（{exportedPkg.roleYaml ? "1 角色 + " : ""}
                    <span className="font-mono tabular-nums">{exportedPkg.skills.length}</span>{" "}
                    技能）
                  </span>
                  <div className="flex items-center gap-1.5">
                    <CopyButton
                      value={JSON.stringify(exportedPkg, null, 2)}
                      label="复制 JSON"
                      size="xs"
                    />
                    <Button variant="outline" size="xs" onClick={handleDownloadExported}>
                      <Download />
                      <span>下载</span>
                    </Button>
                  </div>
                </div>
                {exportedPkg.roleYaml ? (
                  <CodeBlock code={exportedPkg.roleYaml} language="yaml" maxLines={10} />
                ) : null}
                {exportedPkg.skills.map((sk, i) => (
                  <CodeBlock key={i} code={sk} language="markdown" maxLines={8} />
                ))}
              </div>
            ) : null}
          </CardPanel>
        </Card>

        <Card className="gap-3 py-4">
          <CardHeader className="py-0">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Upload className="size-4 text-info-foreground" />
              <span>导入开源角色 / 技能包</span>
            </CardTitle>
            <CardDescription className="text-xs">
              导入角色默认停用且不授权 Shell 或外部写动作，需审阅后手动开启。
            </CardDescription>
          </CardHeader>
          <CardPanel className="flex flex-col gap-3 py-0">
            <Field>
              <FieldLabel>方式 A：粘贴完整 JSON 角色包</FieldLabel>
              <Textarea
                rows={4}
                value={importJsonText}
                onChange={(e) => setImportJsonText(e.target.value)}
                placeholder='{"roleYaml": "...", "skills": ["---\nslug: ...\n---\n..."]}'
                className="font-mono text-xs"
              />
            </Field>
            <Field>
              <FieldLabel>方式 B：粘贴角色 YAML（可选）</FieldLabel>
              <Textarea
                rows={3}
                value={importRoleYaml}
                onChange={(e) => setImportRoleYaml(e.target.value)}
                placeholder="角色 YAML（可选）"
                className="font-mono text-xs"
              />
            </Field>
            <Field>
              <FieldLabel>SKILL.md（多技能用 ===SKILL=== 分隔）</FieldLabel>
              <Textarea
                rows={3}
                value={importSkillsText}
                onChange={(e) => setImportSkillsText(e.target.value)}
                placeholder={"---\nslug: my-skill\nname: 我的技能\ndescription: 规范说明\n---\n# 正文"}
                className="font-mono text-xs"
              />
            </Field>
          </CardPanel>
          <CardFooter className="pt-1 pb-0">
            <Button
              size="sm"
              disabled={!importJsonText.trim() && !importRoleYaml.trim() && !importSkillsText.trim()}
              onClick={() => void handleImportPackage()}
            >
              <Upload />
              <span>校验并导入</span>
            </Button>
          </CardFooter>
        </Card>
      </div>
    </TabsPanel>
  );
}
