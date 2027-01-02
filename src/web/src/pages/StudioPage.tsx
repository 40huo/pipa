import { PIPA_VERSION } from "@pipa/protocol";
import { Download, Plus, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button.tsx";
import {
  Card,
  CardDescription,
  CardFooter,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@/components/ui/card.tsx";
import { LlmProviderDialog } from "../components/studio/LlmProviderDialog.tsx";
import { AgentsStudioPanel } from "../components/studio/AgentsStudioPanel.tsx";
import { qk } from "../lib/query.ts";
import { buildExportUrl } from "../lib/rpc.ts";
import { useStudio, type StudioPageProps } from "./studio/useStudio.ts";
import { AutomationsPanel } from "./studio/AutomationsPanel.tsx";
import { ModelsPanel } from "./studio/ModelsPanel.tsx";
import { IntegrationsPanel } from "./studio/IntegrationsPanel.tsx";
import { ScheduleDialog } from "./studio/ScheduleDialog.tsx";
import { ImChannelDialog } from "./studio/ImChannelDialog.tsx";

export type { StudioTab } from "./studio/useStudio.ts";

export function StudioPage(props: StudioPageProps) {
  const {
    activeTab, qc, sectionMeta, rolesQuery, llmQuery, settingsQuery, showNotice,
    setWakeupCreateOpen, llmEditor, setLlmEditor, openCreateImDialog, automations, models,
    integrations, schedule, channel,
  } = useStudio(props);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* 顶栏 44px 与左侧栏底线齐平，直接展示当前配置分区标题、副说明与专属操作 */}
      <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-border bg-background px-4 sm:px-5">
        <div className="flex min-w-0 items-baseline gap-2.5">
          <h1 className="shrink-0 text-sm font-semibold tracking-tight text-foreground">
            {sectionMeta.title}
          </h1>
          <p className="hidden truncate text-xs text-muted-foreground sm:block">
            {sectionMeta.description}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {activeTab === "automations" ? (
            <Button size="sm" onClick={() => setWakeupCreateOpen(true)}>
              <Plus />
              <span>新建唤醒规则</span>
            </Button>
          ) : null}
          {activeTab === "models" ? (
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  void qc.invalidateQueries({ queryKey: qk.runtimes() });
                  void qc.invalidateQueries({ queryKey: qk.usageSummaryAll() });
                  void qc.invalidateQueries({ queryKey: qk.budget() });
                }}
              >
                <RefreshCw />
                <span className="max-sm:sr-only">刷新</span>
              </Button>
              <Button size="sm" onClick={() => setLlmEditor({})}>
                <Plus />
                <span>添加供应商</span>
              </Button>
            </>
          ) : null}
          {activeTab === "integrations" ? (
            <Button size="sm" onClick={() => openCreateImDialog()}>
              <Plus />
              <span>添加通道</span>
            </Button>
          ) : null}
          {activeTab === "system" ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void qc.invalidateQueries({ queryKey: qk.settings() })}
            >
              <RefreshCw />
              <span>刷新状态</span>
            </Button>
          ) : null}
        </div>
      </header>

      <div className="pipa-scroll-thin min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-5">
        <div className="mx-auto max-w-5xl">
          {/* 1. 角色、Skills、MCP */}
          {activeTab === "agents" ? (
            <AgentsStudioPanel
              roles={rolesQuery.data ?? []}
              onRolesChanged={async () => {
                await Promise.all([
                  qc.invalidateQueries({ queryKey: qk.roles() }),
                  qc.invalidateQueries({ queryKey: qk.projectDetailsAll() }),
                ]);
              }}
              onNotice={showNotice}
            />
          ) : null}

          {/* 2. 自动化（Wakeups + Inbox 采集器 + 汇报模板库） */}
          {activeTab === "automations" ? (
            <AutomationsPanel {...automations} />
          ) : null}

          {/* 3. 模型与节点 */}
          {activeTab === "models" ? (
            <ModelsPanel {...models} />
          ) : null}

          {/* 4. 外部通道 */}
          {activeTab === "integrations" ? (
            <IntegrationsPanel {...integrations} />
          ) : null}

          {/* 5. 系统与数据主权导出 */}
          {activeTab === "system" ? (
            <div className="flex flex-col gap-4">
              <Card className="py-4">
                <CardHeader className="py-0">
                  <CardTitle className="text-sm">运行时信息</CardTitle>
                </CardHeader>
                <CardPanel className="grid grid-cols-1 gap-3 pt-2 text-sm sm:grid-cols-3">
                  <div>
                    <div className="text-xs text-muted-foreground">运行时</div>
                    <div className="font-mono text-xs text-foreground">
                      {settingsQuery.data?.runtime ?? "bun-daemon"}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-muted-foreground">版本</div>
                    <div className="font-mono text-xs text-foreground">
                      {settingsQuery.data?.version ?? PIPA_VERSION}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-muted-foreground">默认模型</div>
                    <div className="truncate font-mono text-xs text-foreground">
                      {settingsQuery.data?.defaultModel ?? "-"}
                    </div>
                  </div>
                </CardPanel>
              </Card>

              <Card className="py-4">
                <CardHeader className="py-0">
                  <CardTitle className="text-sm">数据主权一键导出</CardTitle>
                  <CardDescription className="text-xs">
                    导出全部纯 Markdown 文档树、任务与执行 Trace 账本，随时零锁定迁移或备份。
                  </CardDescription>
                </CardHeader>
                <CardFooter className="flex-wrap gap-2 pt-3 pb-0">
                  <Button
                    size="sm"
                    render={<a href={buildExportUrl("tar.gz")} download />}
                  >
                    <Download />
                    <span>导出 Markdown + JSON (.tar.gz)</span>
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    render={<a href={buildExportUrl("json")} download />}
                  >
                    <Download />
                    <span>导出 JSON 快照</span>
                  </Button>
                </CardFooter>
              </Card>
            </div>
          ) : null}
        </div>
      </div>

      <ScheduleDialog {...schedule} />

      {llmEditor ? (
        <LlmProviderDialog
          provider={llmEditor.provider}
          first={!llmQuery.data?.providers.length}
          onClose={() => setLlmEditor(null)}
        />
      ) : null}

      <ImChannelDialog {...channel} />
    </div>
  );
}
