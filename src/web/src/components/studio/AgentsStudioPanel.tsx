import { BookMarked, Bot, CircleDot, Cpu, PackageOpen, Plug, Plus, RefreshCw } from "lucide-react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Frame, FrameHeader, FramePanel, FrameTitle } from "@/components/ui/frame.tsx";
import { Tabs, TabsList, TabsTab } from "@/components/ui/tabs.tsx";
import { useAgentSettings, type AgentsStudioPanelProps, type SubTab } from "./useAgentSettings.ts";
import { AgentCatalog } from "./AgentCatalog.tsx";
import { AgentPackagePanel } from "./AgentPackagePanel.tsx";
import { RoleEditor } from "./RoleEditor.tsx";
import { CapabilityEditors } from "./CapabilityEditors.tsx";
import { TeachRecorderDialog } from "./TeachRecorderDialog.tsx";

export function AgentsStudioPanel(props: AgentsStudioPanelProps) {
  const {
    roles, subTab, setSubTab, skills, projects, mcps, runtimes, loadingRt,
    teachOpen, setTeachOpen, setEditingSkill, setEditingMcp,
    loadAssets, openRoleEditor, onRolesChanged, onNotice,
    catalog, packages, roleEditor, capabilityEditors,
  } = useAgentSettings(props);

  return (
    <div className="flex flex-col gap-5">
      {/* Runtime SPI 健康状态 */}
      <Frame>
        <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Cpu className="size-4 text-muted-foreground" />
            <FrameTitle>已注册 Agent Runtime（SPI 健康探测）</FrameTitle>
          </div>
          <Button
            variant="outline"
            size="xs"
            loading={loadingRt}
            onClick={() => void loadAssets()}
          >
            <RefreshCw />
            <span>刷新探测</span>
          </Button>
        </FrameHeader>
        <FramePanel className="grid gap-3 md:grid-cols-3">
          {runtimes.length === 0 ? (
            <div className="text-xs text-muted-foreground">暂无已注册 Runtime</div>
          ) : (
            runtimes.map((rt) => (
              <div
                key={rt.id}
                className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/40 p-3 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono font-medium text-foreground">{rt.id}</span>
                  <Badge size="sm" variant={rt.ok ? "success" : "error"}>
                    {rt.ok ? "正常" : "异常"}
                  </Badge>
                </div>
                <div className="text-muted-foreground">
                  类型：{rt.kind}
                  {rt.version ? ` · v${rt.version}` : ""}
                  {rt.detail ? ` · ${rt.detail}` : ""}
                </div>
                <div className="flex flex-wrap gap-1 pt-0.5">
                  {rt.capabilities.durablePause ? (
                    <Badge size="sm" variant="secondary">
                      持久化休眠
                    </Badge>
                  ) : null}
                  {rt.capabilities.streaming ? (
                    <Badge size="sm" variant="secondary">
                      流式
                    </Badge>
                  ) : null}
                  {rt.capabilities.supportsMcpAttach ? (
                    <Badge size="sm" variant="secondary">
                      MCP 注入
                    </Badge>
                  ) : null}
                  {rt.capabilities.supportsSteer ? (
                    <Badge size="sm" variant="secondary">
                      插话纠偏
                    </Badge>
                  ) : null}
                </div>
              </div>
            ))
          )}
        </FramePanel>
      </Frame>

      {/* 能力子 Tabs */}
      <Tabs value={subTab} onValueChange={(v) => setSubTab(v as SubTab)} className="gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="overflow-x-auto">
            <TabsList>
              <TabsTab value="roles" size="sm">
                <Bot />
                <span>角色 ({roles.length})</span>
              </TabsTab>
              <TabsTab value="skills" size="sm">
                <BookMarked />
                <span>技能库 ({skills.length})</span>
              </TabsTab>
              <TabsTab value="mcp" size="sm">
                <Plug />
                <span>MCP ({mcps.length})</span>
              </TabsTab>
              <TabsTab value="packages" size="sm">
                <PackageOpen />
                <span>导入导出</span>
              </TabsTab>
            </TabsList>
          </div>

          {subTab === "roles" ? (
            <Button size="sm" onClick={() => openRoleEditor()}>
              <Plus />
              <span>新建角色</span>
            </Button>
          ) : subTab === "skills" ? (
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => setTeachOpen(true)}
              >
                <CircleDot />
                <span>示教录制</span>
              </Button>
              <Button
                size="sm"
                onClick={() =>
                  setEditingSkill({
                    slug: "",
                    name: "",
                    description: "",
                    injectMode: "on_demand",
                    sourceUri: "",
                    enabled: true,
                    contentMd: "# 技能说明\n\n在此编写操作规范与检查清单...\n",
                  })
                }
              >
                <Plus />
                <span>新建技能</span>
              </Button>
            </div>
          ) : subTab === "mcp" ? (
            <Button
              size="sm"
              onClick={() =>
                setEditingMcp({
                  slug: "",
                  name: "",
                  transport: "stdio",
                  command: "",
                  argsText: "",
                  url: "",
                  envText: "",
                  headersText: "",
                  toolAllowlistText: "",
                  requireGateToolsText: "",
                  enabled: true,
                })
              }
            >
              <Plus />
              <span>添加 MCP</span>
            </Button>
          ) : null}
        </div>

        <AgentCatalog {...catalog} />
        <AgentPackagePanel {...packages} />
      </Tabs>

      <RoleEditor {...roleEditor} />
      <CapabilityEditors {...capabilityEditors} />
      <TeachRecorderDialog
        open={teachOpen}
        onOpenChange={setTeachOpen}
        roles={roles}
        projects={projects}
        onNotice={onNotice}
        onApproved={async () => {
          await Promise.all([loadAssets(), onRolesChanged()]);
        }}
      />
    </div>
  );
}
