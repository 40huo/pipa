// Studio · 角色与能力配置面板（全 Coss UI 原语，内置角色隐藏删除按钮）
// 覆盖：Runtime SPI 健康探测、Roles / Skills / MCP CRUD 与无密钥 YAML/SKILL.md 开源包导入导出
import type {
  AgentPackage,
  AgentRole,
  McpServer,
  McpServerInput,
  RoleInput,
  Skill,
  SkillInput,
} from "@pipa/protocol";
import {
  BookMarked,
  Bot,
  Cpu,
  Download,
  Edit3,
  Info,
  PackageOpen,
  Plug,
  Plus,
  RefreshCw,
  Shield,
  Trash2,
  Upload,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardDescription,
  CardFooter,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Frame, FrameHeader, FramePanel, FrameTitle } from "@/components/ui/frame";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { BUILTIN_TOOL_OPTIONS } from "../../lib/format.ts";
import { type RuntimeHealthItem, rpcCall } from "../../lib/rpc.ts";
import { CodeBlock } from "../CodeBlock.tsx";
import { CopyButton } from "../CopyButton.tsx";

interface AgentsStudioPanelProps {
  roles: AgentRole[];
  onRolesChanged: () => Promise<void>;
  onNotice: (tone: "success" | "info" | "danger", msg: string) => void;
}

type SubTab = "roles" | "skills" | "mcp" | "packages";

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

const INJECT_MODE_ITEMS = [
  { value: "on_demand", label: "on_demand（渐进披露，推荐）" },
  { value: "always", label: "always（常驻系统提示词）" },
];

const MCP_TRANSPORT_ITEMS = [
  { value: "stdio", label: "stdio（子进程）" },
  { value: "http", label: "http（远程端点）" },
];

function parseCsv(text: string): string[] {
  return text
    .split(/[\n,，]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseKeyValues(text: string, sep: "=" | ":"): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf(sep);
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function AgentsStudioPanel({
  roles,
  onRolesChanged,
  onNotice,
}: AgentsStudioPanelProps) {
  const [subTab, setSubTab] = useState<SubTab>("roles");
  const [skills, setSkills] = useState<Skill[]>([]);
  const [mcps, setMcps] = useState<McpServer[]>([]);
  const [runtimes, setRuntimes] = useState<RuntimeHealthItem[]>([]);
  const [loadingRt, setLoadingRt] = useState(false);

  const [editingRole, setEditingRole] = useState<{
    id?: string;
    slug: string;
    name: string;
    kind: "concierge" | "worker";
    description: string;
    enabled: boolean;
    systemPrompt: string;
    runtimeId: string;
    executionTarget: string;
    modelRef: string;
    thinkingLevel: "off" | "low" | "medium" | "high";
    builtinTools: string[];
    skillIds: string[];
    mcpServerIds: string[];
    allowShell: boolean;
    allowedWorkdirsText: string;
    allowExternalActions: boolean;
    maxRunMinutes: number;
    maxCostUsd: number;
  } | null>(null);

  const [editingSkill, setEditingSkill] = useState<{
    id?: string;
    slug: string;
    name: string;
    description: string;
    injectMode: "on_demand" | "always";
    sourceUri: string;
    enabled: boolean;
    contentMd: string;
  } | null>(null);

  const [editingMcp, setEditingMcp] = useState<{
    id?: string;
    slug: string;
    name: string;
    transport: "stdio" | "http";
    command: string;
    argsText: string;
    url: string;
    envText: string;
    headersText: string;
    toolAllowlistText: string;
    requireGateToolsText: string;
    enabled: boolean;
  } | null>(null);

  const [exportRoleId, setExportRoleId] = useState("");
  const [exportSkillIds, setExportSkillIds] = useState<string[]>([]);
  const [exportedPkg, setExportedPkg] = useState<AgentPackage | null>(null);

  const [importRoleYaml, setImportRoleYaml] = useState("");
  const [importSkillsText, setImportSkillsText] = useState("");
  const [importJsonText, setImportJsonText] = useState("");

  const [saving, setSaving] = useState(false);

  const roleSelectItems = useMemo(
    () => roles.map((r) => ({ value: r.id, label: `${r.name} (${r.slug})` })),
    [roles],
  );

  const loadAssets = useCallback(async () => {
    setLoadingRt(true);
    try {
      const [sk, mp, rt] = await Promise.all([
        rpcCall<Skill[]>("skills.list"),
        rpcCall<McpServer[]>("mcp.list"),
        rpcCall<RuntimeHealthItem[]>("runtimes.list"),
      ]);
      setSkills(sk);
      setMcps(mp);
      setRuntimes(rt);
    } catch (err) {
      onNotice("danger", `加载能力配置失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoadingRt(false);
    }
  }, [onNotice]);

  useEffect(() => {
    void loadAssets();
  }, [loadAssets]);

  const openRoleEditor = (r?: AgentRole) => {
    if (r) {
      setEditingRole({
        id: r.id,
        slug: r.slug,
        name: r.name,
        kind: r.kind,
        description: r.description,
        enabled: r.enabled,
        systemPrompt: r.systemPrompt,
        runtimeId: r.runtimeId,
        executionTarget: r.executionTarget,
        modelRef: r.modelRef ?? "",
        thinkingLevel: r.thinkingLevel,
        builtinTools: [...r.builtinTools],
        skillIds: [...r.skillIds],
        mcpServerIds: [...r.mcpServerIds],
        allowShell: r.policy.allowShell,
        allowedWorkdirsText: r.policy.allowedWorkdirs.join("\n"),
        allowExternalActions: r.policy.allowExternalActions,
        maxRunMinutes: r.policy.maxRunMinutes,
        maxCostUsd: r.policy.maxCostUsd,
      });
    } else {
      setEditingRole({
        slug: "",
        name: "",
        kind: "worker",
        description: "",
        enabled: true,
        systemPrompt: "",
        runtimeId: "pi-durable",
        executionTarget: "server",
        modelRef: "",
        thinkingLevel: "off",
        builtinTools: ["bb_read", "bb_write", "bb_search"],
        skillIds: [],
        mcpServerIds: [],
        allowShell: false,
        allowedWorkdirsText: "",
        allowExternalActions: false,
        maxRunMinutes: 30,
        maxCostUsd: 5,
      });
    }
  };

  const handleSaveRole = async () => {
    if (!editingRole) return;
    setSaving(true);
    try {
      const payload: RoleInput = {
        id: editingRole.id,
        slug: editingRole.slug.trim(),
        name: editingRole.name.trim(),
        kind: editingRole.kind,
        description: editingRole.description.trim(),
        enabled: editingRole.enabled,
        systemPrompt: editingRole.systemPrompt,
        runtimeId: editingRole.runtimeId.trim() as AgentRole["runtimeId"],
        executionTarget: editingRole.executionTarget.trim() as AgentRole["executionTarget"],
        modelRef: editingRole.modelRef.trim() ? editingRole.modelRef.trim() : null,
        thinkingLevel: editingRole.thinkingLevel,
        builtinTools:
          editingRole.kind === "worker"
            ? editingRole.builtinTools.filter((t) => t !== "dispatch_task")
            : editingRole.builtinTools,
        skillIds: editingRole.skillIds,
        mcpServerIds: editingRole.mcpServerIds,
        policy: {
          allowShell: editingRole.allowShell,
          allowedWorkdirs: parseCsv(editingRole.allowedWorkdirsText),
          allowExternalActions: editingRole.allowExternalActions,
          maxRunMinutes: Number(editingRole.maxRunMinutes) || 30,
          maxCostUsd: Number(editingRole.maxCostUsd) || 5,
        },
      };
      await rpcCall("roles.upsert", payload as unknown as Record<string, unknown>, {
        mutate: true,
      });
      setEditingRole(null);
      onNotice(
        "success",
        payload.kind === "concierge"
          ? "已保存总管家配置并热同步到活跃会话"
          : `已保存角色：${payload.name}`,
      );
      await onRolesChanged();
    } catch (err) {
      onNotice("danger", `保存角色失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleToggleRole = async (r: AgentRole, enabled: boolean) => {
    try {
      await rpcCall(
        "roles.upsert",
        { id: r.id, slug: r.slug, name: r.name, enabled },
        { mutate: true },
      );
      onNotice("success", `已${enabled ? "启用" : "停用"}角色：${r.name}`);
      await onRolesChanged();
    } catch (err) {
      onNotice("danger", `切换角色状态失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleDeleteRole = async (r: AgentRole) => {
    await rpcCall("roles.delete", { id: r.id }, { mutate: true });
    onNotice("info", `已删除角色：${r.name}`);
    await onRolesChanged();
  };

  const handleSaveSkill = async () => {
    if (!editingSkill) return;
    setSaving(true);
    try {
      const payload: SkillInput = {
        id: editingSkill.id,
        slug: editingSkill.slug.trim(),
        name: editingSkill.name.trim(),
        description: editingSkill.description.trim(),
        injectMode: editingSkill.injectMode,
        sourceUri: editingSkill.sourceUri.trim() || null,
        enabled: editingSkill.enabled,
        contentMd: editingSkill.contentMd,
      };
      await rpcCall("skills.upsert", payload as unknown as Record<string, unknown>, {
        mutate: true,
      });
      setEditingSkill(null);
      onNotice("success", `已保存技能：${payload.name}`);
      await loadAssets();
    } catch (err) {
      onNotice("danger", `保存技能失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteSkill = async (s: Skill) => {
    await rpcCall("skills.delete", { id: s.id }, { mutate: true });
    onNotice("info", `已删除技能：${s.name}`);
    await loadAssets();
  };

  const handleSaveMcp = async () => {
    if (!editingMcp) return;
    setSaving(true);
    try {
      const payload: McpServerInput = {
        id: editingMcp.id,
        slug: editingMcp.slug.trim(),
        name: editingMcp.name.trim(),
        transport: editingMcp.transport,
        command: editingMcp.transport === "stdio" ? editingMcp.command.trim() || null : null,
        args:
          editingMcp.transport === "stdio"
            ? editingMcp.argsText
                .split(/\s+/)
                .map((s) => s.trim())
                .filter(Boolean)
            : [],
        url: editingMcp.transport === "http" ? editingMcp.url.trim() || null : null,
        env: parseKeyValues(editingMcp.envText, "="),
        headers: parseKeyValues(editingMcp.headersText, ":"),
        toolAllowlist: parseCsv(editingMcp.toolAllowlistText),
        requireGateTools: parseCsv(editingMcp.requireGateToolsText),
        enabled: editingMcp.enabled,
      };
      await rpcCall("mcp.upsert", payload as unknown as Record<string, unknown>, {
        mutate: true,
      });
      setEditingMcp(null);
      onNotice("success", `已保存 MCP 服务：${payload.name}`);
      await loadAssets();
    } catch (err) {
      onNotice("danger", `保存 MCP 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteMcp = async (m: McpServer) => {
    await rpcCall("mcp.delete", { id: m.id }, { mutate: true });
    onNotice("info", `已删除 MCP 服务：${m.name}`);
    await loadAssets();
  };

  const handleExportPackage = async (roleId?: string, skillIds?: string[]) => {
    try {
      const params: Record<string, unknown> = {};
      if (roleId) params.roleId = roleId;
      else if (skillIds && skillIds.length > 0) params.skillIds = skillIds;
      const pkg = await rpcCall<AgentPackage>("agents.export", params);
      setExportedPkg(pkg);
      setSubTab("packages");
      onNotice("success", "已生成脱敏开源角色 / 技能包（零密钥、零本机路径）");
    } catch (err) {
      onNotice("danger", `导出失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleImportPackage = async () => {
    try {
      let pkg: AgentPackage;
      if (importJsonText.trim()) {
        pkg = JSON.parse(importJsonText.trim()) as AgentPackage;
      } else {
        const skillsArr = importSkillsText
          .split(/\n===SKILL===\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        pkg = {
          roleYaml: importRoleYaml.trim() || undefined,
          skills: skillsArr,
        };
      }
      await rpcCall("agents.import", pkg as unknown as Record<string, unknown>, { mutate: true });
      setImportJsonText("");
      setImportRoleYaml("");
      setImportSkillsText("");
      onNotice("success", "导入成功！导入角色默认停用，请审阅提示词与权限后再手动启用。");
      await Promise.all([onRolesChanged(), loadAssets()]);
    } catch (err) {
      onNotice("danger", `导入失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleDownloadExported = () => {
    if (!exportedPkg) return;
    const blob = new Blob([JSON.stringify(exportedPkg, null, 2)], {
      type: "application/json;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `pipa-agent-package-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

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
                      {r.policy.allowExternalActions ? (
                        <Badge size="sm" variant="warning">
                          <Shield className="size-3" />
                          <span>外写过 Gate</span>
                        </Badge>
                      ) : null}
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

        {/* 导入导出 */}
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
      </Tabs>

      {/* 角色编辑弹窗 */}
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
                      <FieldLabel>允许工作目录（逗号或换行分隔）</FieldLabel>
                      <Input
                        value={editingRole.allowedWorkdirsText}
                        onChange={(e) =>
                          setEditingRole({ ...editingRole, allowedWorkdirsText: e.target.value })
                        }
                        placeholder="/workspace/project-a"
                        className="font-mono text-xs"
                      />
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
    </div>
  );
}
