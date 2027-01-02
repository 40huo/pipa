import { BookMarked, Download, Edit3, Info, Plug, Shield, Trash2 } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Card, CardFooter, CardHeader, CardPanel, CardTitle } from "@/components/ui/card.tsx";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { TabsPanel } from "@/components/ui/tabs.tsx";
import { getCapabilityBadges } from "../../lib/format.ts";
import type { useAgentSettings } from "./useAgentSettings.ts";

export function AgentCatalog({
  roles, skills, mcps, setEditingSkill, setEditingMcp, openRoleEditor, handleToggleRole,
  handleDeleteRole, handleDeleteSkill, handleDeleteMcp, handleExportPackage,
}: ReturnType<typeof useAgentSettings>["catalog"]) {
  return (
    <>
      {/* Roles（内置角色隐藏删除按钮） */}
      <TabsPanel value="roles" className="m-0">
        <div className="grid gap-3 md:grid-cols-2">
          {roles.map((r) => {
            const isProtected = r.isBuiltin || r.kind === "concierge";
            return (
              <Card key={r.id} className="justify-between gap-3 py-4">
                <CardHeader className="py-0">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <CardTitle className="text-sm">{r.name}</CardTitle>
                        <Badge size="sm" variant={r.kind === "concierge" ? "info" : "secondary"}>
                          {r.kind === "concierge" ? "总管家" : "Worker"}
                        </Badge>
                        {r.isBuiltin ? (
                          <Badge size="sm" variant="outline">
                            内置
                          </Badge>
                        ) : null}
                      </div>
                      <div className="mt-1 truncate font-mono text-[11px] text-muted-foreground">
                        {r.slug} · {r.runtimeId} · {r.executionTarget}
                        {r.modelRef ? ` · ${r.modelRef}` : ""}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-0.5">
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`导出角色 ${r.name}`}
                        onClick={() => void handleExportPackage(r.id)}
                      >
                        <Download />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`编辑角色 ${r.name}`}
                        onClick={() => openRoleEditor(r)}
                      >
                        <Edit3 />
                      </Button>
                      {!isProtected ? (
                        <AlertDialog>
                          <AlertDialogTrigger
                            render={
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                aria-label={`删除角色 ${r.name}`}
                              />
                            }
                          >
                            <Trash2 />
                          </AlertDialogTrigger>
                          <AlertDialogPopup>
                            <AlertDialogHeader>
                              <AlertDialogTitle>删除角色「{r.name}」？</AlertDialogTitle>
                              <AlertDialogDescription>
                                历史 TaskRuns 留档会永久保留。
                              </AlertDialogDescription>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                              <AlertDialogClose render={<Button variant="outline" />}>
                                取消
                              </AlertDialogClose>
                              <AlertDialogClose
                                render={
                                  <Button
                                    variant="destructive"
                                    onClick={() => void handleDeleteRole(r)}
                                  />
                                }
                              >
                                删除
                              </AlertDialogClose>
                            </AlertDialogFooter>
                          </AlertDialogPopup>
                        </AlertDialog>
                      ) : null}
                    </div>
                  </div>
                </CardHeader>

                <CardPanel className="flex flex-col gap-2.5 py-0">
                  <p className="text-xs text-muted-foreground">
                    {r.description || "暂无职责描述"}
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {getCapabilityBadges(r.policy).map((b) => (
                      <Badge key={b.label} size="sm" variant={b.variant}>
                        {b.shield ? <Shield className="size-3" /> : null}
                        <span>{b.label}</span>
                      </Badge>
                    ))}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <Badge size="sm" variant="secondary" className="font-mono tabular-nums">
                      工具 {r.builtinTools.length}
                    </Badge>
                    <Badge size="sm" variant="secondary" className="font-mono tabular-nums">
                      Skills {r.skillIds.length}
                    </Badge>
                    <Badge size="sm" variant="secondary" className="font-mono tabular-nums">
                      MCP {r.mcpServerIds.length}
                    </Badge>
                    <Badge size="sm" variant="secondary" className="font-mono tabular-nums">
                      {r.policy.maxRunMinutes}m / ${r.policy.maxCostUsd}
                    </Badge>
                  </div>
                </CardPanel>

                <CardFooter className="justify-between border-t border-border pt-3 pb-0 text-xs text-muted-foreground">
                  <span className="font-mono">思考：{r.thinkingLevel}</span>
                  <label
                    className={
                      r.kind === "concierge"
                        ? "inline-flex items-center gap-2 opacity-75"
                        : "inline-flex cursor-pointer items-center gap-2"
                    }
                  >
                    <span>{r.enabled ? "已启用" : "已停用"}</span>
                    <Switch
                      checked={r.enabled}
                      disabled={r.kind === "concierge"}
                      aria-label={`切换 ${r.name}`}
                      onCheckedChange={(checked) => void handleToggleRole(r, checked)}
                    />
                  </label>
                </CardFooter>
              </Card>
            );
          })}
        </div>
      </TabsPanel>

      {/* Skills */}
      <TabsPanel value="skills" className="m-0">
        {skills.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <BookMarked />
              </EmptyMedia>
              <EmptyTitle>暂无自定义技能</EmptyTitle>
              <EmptyDescription>
                技能兼容开源 SKILL.md 规范，支持 on_demand 渐进披露或 always 常驻注入。
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {skills.map((s) => (
              <Card key={s.id} className="justify-between gap-2.5 py-4">
                <CardHeader className="py-0">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <CardTitle className="text-sm">{s.name}</CardTitle>
                        <Badge size="sm" variant={s.injectMode === "always" ? "info" : "secondary"}>
                          {s.injectMode === "always" ? "常驻注入" : "按需披露"}
                        </Badge>
                        {!s.enabled ? (
                          <Badge size="sm" variant="outline">
                            停用
                          </Badge>
                        ) : null}
                      </div>
                      <div className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                        {s.slug}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`导出技能 ${s.name}`}
                        onClick={() => void handleExportPackage(undefined, [s.id])}
                      >
                        <Download />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`编辑技能 ${s.name}`}
                        onClick={() =>
                          setEditingSkill({
                            id: s.id,
                            slug: s.slug,
                            name: s.name,
                            description: s.description,
                            injectMode: s.injectMode,
                            sourceUri: s.sourceUri ?? "",
                            enabled: s.enabled,
                            contentMd: s.contentMd,
                          })
                        }
                      >
                        <Edit3 />
                      </Button>
                      <AlertDialog>
                        <AlertDialogTrigger
                          render={
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              aria-label={`删除技能 ${s.name}`}
                            />
                          }
                        >
                          <Trash2 />
                        </AlertDialogTrigger>
                        <AlertDialogPopup>
                          <AlertDialogHeader>
                            <AlertDialogTitle>删除技能「{s.name}」？</AlertDialogTitle>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogClose render={<Button variant="outline" />}>
                              取消
                            </AlertDialogClose>
                            <AlertDialogClose
                              render={
                                <Button
                                  variant="destructive"
                                  onClick={() => void handleDeleteSkill(s)}
                                />
                              }
                            >
                              删除
                            </AlertDialogClose>
                          </AlertDialogFooter>
                        </AlertDialogPopup>
                      </AlertDialog>
                    </div>
                  </div>
                </CardHeader>
                <CardPanel className="flex flex-col gap-2 py-0">
                  <p className="text-xs text-muted-foreground">{s.description || "无描述"}</p>
                  <pre className="line-clamp-3 overflow-hidden rounded-md border border-border bg-code p-2 font-mono text-[11px] text-muted-foreground">
                    {s.contentMd}
                  </pre>
                </CardPanel>
              </Card>
            ))}
          </div>
        )}
      </TabsPanel>

      {/* MCP Servers */}
      <TabsPanel value="mcp" className="m-0 flex flex-col gap-4">
        <Alert variant="info">
          <Info />
          <AlertTitle>MCP 密钥加密存储</AlertTitle>
          <AlertDescription>
            环境变量与请求头采用 AES-GCM 加密落盘，前端永不回显明文；写入与删除需后端开启{" "}
            <code className="font-mono">PIPA_MASTER_SECRET</code> 鉴权。
          </AlertDescription>
        </Alert>

        {mcps.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Plug />
              </EmptyMedia>
              <EmptyTitle>尚未配置外部 MCP Server</EmptyTitle>
              <EmptyDescription>
                支持 stdio 与 HTTP 懒连接、工具白名单、高危工具 Action Gate 包装与 8KB Auto-Spill。
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {mcps.map((m) => (
              <Card key={m.id} className="gap-2.5 py-4">
                <CardHeader className="py-0">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <CardTitle className="text-sm">{m.name}</CardTitle>
                        <Badge size="sm" variant="secondary" className="font-mono">
                          {m.transport}
                        </Badge>
                        {!m.enabled ? (
                          <Badge size="sm" variant="outline">
                            停用
                          </Badge>
                        ) : null}
                      </div>
                      <div className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                        {m.slug}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`编辑 MCP ${m.name}`}
                        onClick={() =>
                          setEditingMcp({
                            id: m.id,
                            slug: m.slug,
                            name: m.name,
                            transport: m.transport,
                            command: m.command ?? "",
                            argsText: m.args.join(" "),
                            url: m.url ?? "",
                            envText: "",
                            headersText: "",
                            toolAllowlistText: m.toolAllowlist.join(", "),
                            requireGateToolsText: m.requireGateTools.join(", "),
                            enabled: m.enabled,
                          })
                        }
                      >
                        <Edit3 />
                      </Button>
                      <AlertDialog>
                        <AlertDialogTrigger
                          render={
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              aria-label={`删除 MCP ${m.name}`}
                            />
                          }
                        >
                          <Trash2 />
                        </AlertDialogTrigger>
                        <AlertDialogPopup>
                          <AlertDialogHeader>
                            <AlertDialogTitle>删除 MCP 服务「{m.name}」？</AlertDialogTitle>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogClose render={<Button variant="outline" />}>
                              取消
                            </AlertDialogClose>
                            <AlertDialogClose
                              render={
                                <Button
                                  variant="destructive"
                                  onClick={() => void handleDeleteMcp(m)}
                                />
                              }
                            >
                              删除
                            </AlertDialogClose>
                          </AlertDialogFooter>
                        </AlertDialogPopup>
                      </AlertDialog>
                    </div>
                  </div>
                </CardHeader>
                <CardPanel className="flex flex-col gap-2 py-0">
                  <div className="truncate rounded-md border border-border bg-code px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">
                    {m.transport === "stdio"
                      ? `${m.command ?? ""} ${m.args.join(" ")}`.trim()
                      : (m.url ?? "")}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {m.hasEnv ? (
                      <Badge size="sm" variant="success">
                        Env 已加密
                      </Badge>
                    ) : null}
                    {m.hasHeaders ? (
                      <Badge size="sm" variant="success">
                        Headers 已加密
                      </Badge>
                    ) : null}
                    {m.toolAllowlist.length > 0 ? (
                      <Badge size="sm" variant="secondary" className="font-mono tabular-nums">
                        白名单 {m.toolAllowlist.length}
                      </Badge>
                    ) : null}
                    {m.requireGateTools.length > 0 ? (
                      <Badge size="sm" variant="warning" className="font-mono tabular-nums">
                        Gate {m.requireGateTools.length}
                      </Badge>
                    ) : null}
                  </div>
                </CardPanel>
              </Card>
            ))}
          </div>
        )}
      </TabsPanel>
    </>
  );
}
