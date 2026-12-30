// Studio · 角色与能力配置面板，基于 UIArc Pro Tabs / Dialog / Switch / Checkbox / ConfirmPopover / CopyButton / Button / Badge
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
  PackageOpen,
  Plug,
  Plus,
  RefreshCw,
  Shield,
  Trash2,
  Upload,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { BUILTIN_TOOL_OPTIONS } from "../../lib/format.ts";
import { type RuntimeHealthItem, rpcCall } from "../../lib/rpc.ts";
import { Alert } from "../arc/alert/alert.tsx";
import { Badge } from "../arc/badge/badge.tsx";
import { Button } from "../arc/button/button.tsx";
import { Checkbox } from "../arc/checkbox/checkbox.tsx";
import { ConfirmPopover } from "../arc/confirm-popover/confirm-popover.tsx";
import { CopyButton } from "../arc/copy-button/copy-button.tsx";
import { Dialog, DialogContent } from "../arc/dialog/dialog.tsx";
import { EmptyState } from "../arc/empty-state/empty-state.tsx";
import { Select } from "../arc/select/select.tsx";
import { Switch } from "../arc/switch/switch.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../arc/tabs/tabs.tsx";

interface AgentsStudioPanelProps {
  roles: AgentRole[];
  onRolesChanged: () => Promise<void>;
  onNotice: (tone: "success" | "info" | "danger", msg: string) => void;
}

type SubTab = "roles" | "skills" | "mcp" | "packages";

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

  // Role 编辑器状态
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

  // Skill 编辑器状态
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

  // MCP 编辑器状态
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

  // 开源包导入导出状态
  const [exportRoleId, setExportRoleId] = useState("");
  const [exportSkillIds, setExportSkillIds] = useState<string[]>([]);
  const [exportedPkg, setExportedPkg] = useState<AgentPackage | null>(null);

  const [importRoleYaml, setImportRoleYaml] = useState("");
  const [importSkillsText, setImportSkillsText] = useState("");
  const [importJsonText, setImportJsonText] = useState("");

  const [saving, setSaving] = useState(false);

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
    <div className="space-y-6">
      {/* Runtime SPI 健康状态 */}
      <section className="pipa-surface p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[13px] font-medium text-[var(--foreground)]">
            <Cpu className="h-4 w-4 text-[var(--accent)]" strokeWidth={1.75} aria-hidden="true" />
            <span>已注册 Agent Runtime（SPI 健康探测）</span>
          </div>
          <Button
            variant="ghost"
            size="sm"
            loading={loadingRt}
            onClick={() => void loadAssets()}
          >
            <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            刷新探测
          </Button>
        </div>

        <div className="grid gap-3 md:grid-cols-3">
          {runtimes.length === 0 ? (
            <div className="text-[12px] text-[var(--text-muted)]">暂无已注册 Runtime</div>
          ) : (
            runtimes.map((rt) => (
              <div key={rt.id} className="pipa-surface-muted p-3 text-[12px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="pipa-mono font-medium text-[var(--foreground)]">{rt.id}</span>
                  <Badge size="sm" tone={rt.ok ? "success" : "danger"} dot>
                    {rt.ok ? "正常" : "异常"}
                  </Badge>
                </div>
                <div className="mt-1 text-[var(--text-secondary)]">
                  类型：{rt.kind}
                  {rt.version ? ` · v${rt.version}` : ""}
                  {rt.detail ? ` · ${rt.detail}` : ""}
                </div>
                <div className="mt-2 flex flex-wrap gap-1">
                  {rt.capabilities.durablePause && (
                    <Badge size="sm" tone="neutral">
                      持久化休眠
                    </Badge>
                  )}
                  {rt.capabilities.streaming && (
                    <Badge size="sm" tone="neutral">
                      流式
                    </Badge>
                  )}
                  {rt.capabilities.supportsMcpAttach && (
                    <Badge size="sm" tone="neutral">
                      MCP 注入
                    </Badge>
                  )}
                  {rt.capabilities.supportsSteer && (
                    <Badge size="sm" tone="neutral">
                      插话纠偏
                    </Badge>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </section>

      {/* 能力配置子页签（Arc Tabs） */}
      <Tabs value={subTab} onValueChange={(v) => setSubTab(v as SubTab)}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <TabsList>
            <TabsTrigger value="roles">
              <Bot className="mr-1.5 inline h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              角色 ({roles.length})
            </TabsTrigger>
            <TabsTrigger value="skills">
              <BookMarked className="mr-1.5 inline h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              技能库 ({skills.length})
            </TabsTrigger>
            <TabsTrigger value="mcp">
              <Plug className="mr-1.5 inline h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              MCP ({mcps.length})
            </TabsTrigger>
            <TabsTrigger value="packages">
              <PackageOpen className="mr-1.5 inline h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              开源包导入导出
            </TabsTrigger>
          </TabsList>

          {subTab === "roles" && (
            <Button variant="primary" size="sm" onClick={() => openRoleEditor()}>
              <Plus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              新建角色
            </Button>
          )}
          {subTab === "skills" && (
            <Button
              variant="primary"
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
              <Plus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              新建技能
            </Button>
          )}
          {subTab === "mcp" && (
            <Button
              variant="primary"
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
              <Plus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              添加 MCP 服务
            </Button>
          )}
        </div>

        {/* Roles */}
        <TabsContent value="roles" className="mt-4">
          <div className="grid gap-4 md:grid-cols-2">
            {roles.map((r) => (
              <div key={r.id} className="pipa-surface flex flex-col justify-between p-4">
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[14px] font-medium text-[var(--foreground)]">
                          {r.name}
                        </span>
                        <Badge size="sm" tone={r.kind === "concierge" ? "info" : "neutral"}>
                          {r.kind === "concierge" ? "全局总管家" : "Worker"}
                        </Badge>
                        {r.isBuiltin && (
                          <Badge size="sm" tone="neutral" outline>
                            内置
                          </Badge>
                        )}
                      </div>
                      <div className="pipa-mono mt-1 truncate text-[11px] text-[var(--text-muted)]">
                        {r.slug} · {r.runtimeId} · {r.executionTarget}
                        {r.modelRef ? ` · ${r.modelRef}` : ""}
                      </div>
                    </div>

                    <div className="flex items-center gap-1">
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`导出角色 ${r.name}`}
                        onClick={() => void handleExportPackage(r.id)}
                      >
                        <Download className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`编辑角色 ${r.name}`}
                        onClick={() => openRoleEditor(r)}
                      >
                        <Edit3 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                      </Button>
                      <ConfirmPopover
                        tone="danger"
                        title={`删除角色「${r.name}」？`}
                        description="历史 TaskRuns 留档会永久保留。"
                        confirmLabel="删除"
                        cancelLabel="取消"
                        onConfirm={() => handleDeleteRole(r)}
                      >
                        <Button variant="ghost" size="sm" aria-label={`删除角色 ${r.name}`}>
                          <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                        </Button>
                      </ConfirmPopover>
                    </div>
                  </div>

                  <p className="mt-2 text-[13px] text-[var(--text-secondary)]">
                    {r.description || "暂无职责描述"}
                  </p>

                  <div className="mt-3 flex flex-wrap gap-1.5">
                    <Badge size="sm" tone="neutral">
                      工具 <span className="pipa-num">{r.builtinTools.length}</span>
                    </Badge>
                    <Badge size="sm" tone="neutral">
                      Skills <span className="pipa-num">{r.skillIds.length}</span>
                    </Badge>
                    <Badge size="sm" tone="neutral">
                      MCP <span className="pipa-num">{r.mcpServerIds.length}</span>
                    </Badge>
                    <Badge size="sm" tone="neutral">
                      <span className="pipa-num">
                        {r.policy.maxRunMinutes}m / ${r.policy.maxCostUsd}
                      </span>
                    </Badge>
                    {r.policy.allowExternalActions && (
                      <Badge size="sm" tone="warning">
                        <Shield className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                        外写过 Gate
                      </Badge>
                    )}
                  </div>
                </div>

                <div className="mt-3 flex items-center justify-between border-t border-[var(--border-subtle)] pt-3 text-[12px] text-[var(--text-muted)]">
                  <span>思考等级：{r.thinkingLevel}</span>
                  <Switch
                    label={r.enabled ? "已启用" : "已停用"}
                    checked={r.enabled}
                    onCheckedChange={(checked) => void handleToggleRole(r, checked)}
                  />
                </div>
              </div>
            ))}
          </div>
        </TabsContent>

        {/* Skills */}
        <TabsContent value="skills" className="mt-4">
          {skills.length === 0 ? (
            <div className="pipa-surface p-8">
              <EmptyState
                icon={<BookMarked className="h-5 w-5" strokeWidth={1.75} aria-hidden="true" />}
                title="暂无自定义技能"
                description="技能兼容开源 SKILL.md 规范，支持 on_demand 渐进披露或 always 常驻注入。"
              />
            </div>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {skills.map((s) => (
                <div key={s.id} className="pipa-surface flex flex-col justify-between p-4 text-[13px]">
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[14px] font-medium text-[var(--foreground)]">
                            {s.name}
                          </span>
                          <Badge size="sm" tone={s.injectMode === "always" ? "info" : "neutral"}>
                            {s.injectMode === "always" ? "常驻注入" : "按需渐进披露"}
                          </Badge>
                          {!s.enabled && (
                            <Badge size="sm" tone="neutral" outline>
                              停用
                            </Badge>
                          )}
                        </div>
                        <div className="pipa-mono mt-0.5 text-[11px] text-[var(--text-muted)]">
                          {s.slug}
                        </div>
                      </div>
                      <div className="flex items-center gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={`导出技能 ${s.name}`}
                          onClick={() => void handleExportPackage(undefined, [s.id])}
                        >
                          <Download className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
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
                          <Edit3 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                        </Button>
                        <ConfirmPopover
                          tone="danger"
                          title={`删除技能「${s.name}」？`}
                          confirmLabel="删除"
                          cancelLabel="取消"
                          onConfirm={() => handleDeleteSkill(s)}
                        >
                          <Button variant="ghost" size="sm" aria-label={`删除技能 ${s.name}`}>
                            <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                          </Button>
                        </ConfirmPopover>
                      </div>
                    </div>
                    <p className="mt-2 text-[var(--text-secondary)]">{s.description || "无描述"}</p>
                    <pre className="pipa-mono mt-2 line-clamp-3 overflow-hidden rounded-[var(--radius-control)] bg-[var(--surface-muted)] p-2.5 text-[11px] text-[var(--text-secondary)]">
                      {s.contentMd}
                    </pre>
                  </div>
                </div>
              ))}
            </div>
          )}
        </TabsContent>

        {/* MCP Servers */}
        <TabsContent value="mcp" className="mt-4 space-y-4">
          <Alert tone="info" title="MCP 密钥加密存储">
            环境变量与请求头采用 AES-GCM 加密落盘，前端永不回显明文；写入与删除需后端开启{" "}
            <code className="pipa-mono">PIPA_MASTER_SECRET</code> 鉴权。
          </Alert>

          {mcps.length === 0 ? (
            <div className="pipa-surface p-8">
              <EmptyState
                icon={<Plug className="h-5 w-5" strokeWidth={1.75} aria-hidden="true" />}
                title="尚未配置外部 MCP Server"
                description="支持 stdio 与 HTTP 懒连接、工具白名单、高危工具 Action Gate 包装与 8KB Auto-Spill。"
              />
            </div>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {mcps.map((m) => (
                <div key={m.id} className="pipa-surface p-4 text-[13px]">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[14px] font-medium text-[var(--foreground)]">
                          {m.name}
                        </span>
                        <Badge size="sm" tone="neutral">
                          <span className="pipa-mono">{m.transport}</span>
                        </Badge>
                        {!m.enabled && (
                          <Badge size="sm" tone="neutral" outline>
                            停用
                          </Badge>
                        )}
                      </div>
                      <div className="pipa-mono mt-0.5 text-[11px] text-[var(--text-muted)]">
                        {m.slug}
                      </div>
                    </div>
                    <div className="flex items-center gap-1">
                      <Button
                        variant="ghost"
                        size="sm"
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
                        <Edit3 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                      </Button>
                      <ConfirmPopover
                        tone="danger"
                        title={`删除 MCP 服务「${m.name}」？`}
                        confirmLabel="删除"
                        cancelLabel="取消"
                        onConfirm={() => handleDeleteMcp(m)}
                      >
                        <Button variant="ghost" size="sm" aria-label={`删除 MCP ${m.name}`}>
                          <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                        </Button>
                      </ConfirmPopover>
                    </div>
                  </div>

                  <div className="pipa-mono mt-2 truncate rounded-[var(--radius-control)] bg-[var(--surface-muted)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)]">
                    {m.transport === "stdio"
                      ? `${m.command ?? ""} ${m.args.join(" ")}`.trim()
                      : m.url ?? ""}
                  </div>

                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {m.hasEnv && (
                      <Badge size="sm" tone="success">
                        Env 已加密
                      </Badge>
                    )}
                    {m.hasHeaders && (
                      <Badge size="sm" tone="success">
                        Headers 已加密
                      </Badge>
                    )}
                    {m.toolAllowlist.length > 0 && (
                      <Badge size="sm" tone="neutral">
                        白名单 <span className="pipa-num">{m.toolAllowlist.length}</span> 项
                      </Badge>
                    )}
                    {m.requireGateTools.length > 0 && (
                      <Badge size="sm" tone="warning">
                        Gate 包装 <span className="pipa-num">{m.requireGateTools.length}</span> 项
                      </Badge>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </TabsContent>

        {/* Open-source package import/export */}
        <TabsContent value="packages" className="mt-4">
          <div className="grid gap-5 lg:grid-cols-2">
            {/* 导出 */}
            <div className="pipa-surface p-5 text-[13px]">
              <div className="flex items-center gap-2 text-[14px] font-medium text-[var(--foreground)]">
                <Download className="h-4 w-4 text-[var(--success)]" strokeWidth={1.75} aria-hidden="true" />
                导出无密钥角色 / 技能包（YAML + SKILL.md）
              </div>
              <p className="mt-1 text-[12px] text-[var(--text-secondary)]">
                自动剥离 MCP 凭证、模型密钥与本机路径，并拦截正文中的疑似 Token。
              </p>

              <div className="mt-4 space-y-3">
                <div className="flex gap-2">
                  <div className="min-w-0 flex-1">
                    <Select
                      label=""
                      aria-label="选择导出角色"
                      placeholder="选择角色（含绑定技能）..."
                      value={exportRoleId}
                      onValueChange={setExportRoleId}
                      options={roles.map((r) => ({
                        value: r.id,
                        label: `${r.name} (${r.slug})`,
                      }))}
                    />
                  </div>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={!exportRoleId}
                    onClick={() => void handleExportPackage(exportRoleId)}
                  >
                    导出角色
                  </Button>
                </div>

                {skills.length > 0 && (
                  <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
                    <div className="text-[12px] text-[var(--text-secondary)]">或仅导出选定技能</div>
                    <div className="flex flex-wrap gap-2">
                      {skills.map((s) => {
                        const checked = exportSkillIds.includes(s.id);
                        return (
                          <Checkbox
                            key={s.id}
                            label={s.name}
                            checked={checked}
                            onCheckedChange={() =>
                              setExportSkillIds((prev) =>
                                checked ? prev.filter((id) => id !== s.id) : [...prev, s.id],
                              )
                            }
                          />
                        );
                      })}
                    </div>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={exportSkillIds.length === 0}
                      onClick={() => void handleExportPackage(undefined, exportSkillIds)}
                    >
                      导出所选技能
                    </Button>
                  </div>
                )}

                {exportedPkg && (
                  <div className="pipa-surface-muted space-y-2.5 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[12px] font-medium text-[var(--foreground)]">
                        已导出（{exportedPkg.roleYaml ? "1 角色 + " : ""}
                        <span className="pipa-num">{exportedPkg.skills.length}</span> 技能）
                      </span>
                      <div className="flex items-center gap-1.5">
                        <CopyButton
                          value={JSON.stringify(exportedPkg, null, 2)}
                          label="复制 JSON"
                          variant="outline"
                        />
                        <Button variant="primary" size="sm" onClick={handleDownloadExported}>
                          <Download className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                          下载
                        </Button>
                      </div>
                    </div>
                    {exportedPkg.roleYaml && (
                      <pre className="pipa-mono max-h-40 overflow-auto rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-2.5 text-[11px] text-[var(--foreground)]">
                        {exportedPkg.roleYaml}
                      </pre>
                    )}
                    {exportedPkg.skills.map((sk, i) => (
                      <pre
                        key={i}
                        className="pipa-mono max-h-32 overflow-auto rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-2.5 text-[11px] text-[var(--text-secondary)]"
                      >
                        {sk}
                      </pre>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* 导入 */}
            <div className="pipa-surface p-5 text-[13px]">
              <div className="flex items-center gap-2 text-[14px] font-medium text-[var(--foreground)]">
                <Upload className="h-4 w-4 text-[var(--accent)]" strokeWidth={1.75} aria-hidden="true" />
                导入开源角色 / 技能包
              </div>
              <p className="mt-1 text-[12px] text-[var(--text-secondary)]">
                导入角色默认停用且不授权 Shell 或外部写动作，需审阅后手动开启。
              </p>

              <div className="mt-4 space-y-3">
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    方式 A：粘贴完整 JSON 角色包
                  </span>
                  <textarea
                    rows={4}
                    value={importJsonText}
                    onChange={(e) => setImportJsonText(e.target.value)}
                    placeholder='{"roleYaml": "...", "skills": ["---\nslug: ...\n---\n..."]}'
                    className="pipa-field pipa-mono w-full text-[11px]"
                  />
                </label>

                <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
                  <span className="block text-[12px] text-[var(--text-secondary)]">
                    方式 B：分别粘贴角色 YAML 与 SKILL.md（多技能用 ===SKILL=== 分隔）
                  </span>
                  <textarea
                    rows={3}
                    value={importRoleYaml}
                    onChange={(e) => setImportRoleYaml(e.target.value)}
                    placeholder="角色 YAML（可选）"
                    className="pipa-field pipa-mono w-full text-[11px]"
                  />
                  <textarea
                    rows={3}
                    value={importSkillsText}
                    onChange={(e) => setImportSkillsText(e.target.value)}
                    placeholder={"---\nslug: my-skill\nname: 我的技能\ndescription: 规范说明\n---\n# 正文"}
                    className="pipa-field pipa-mono w-full text-[11px]"
                  />
                </div>

                <Button
                  variant="primary"
                  size="sm"
                  disabled={!importJsonText.trim() && !importRoleYaml.trim() && !importSkillsText.trim()}
                  onClick={() => void handleImportPackage()}
                >
                  <Upload className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                  校验并导入
                </Button>
              </div>
            </div>
          </div>
        </TabsContent>
      </Tabs>

      {/* 角色编辑弹窗（Arc Dialog） */}
      <Dialog open={Boolean(editingRole)} onOpenChange={(next) => !next && setEditingRole(null)}>
        <DialogContent
          title={editingRole?.id ? `编辑角色：${editingRole.name}` : "新建自定义角色"}
          description="配置角色提示词、Runtime 引擎、工具白名单、绑定技能与 MCP 服务。"
          className="!max-w-2xl"
        >
          {editingRole && (
            <div className="max-h-[70vh] space-y-4 overflow-y-auto pr-1 text-[13px]">
              <div className="grid gap-3 sm:grid-cols-3">
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">角色名称 *</span>
                  <input
                    type="text"
                    value={editingRole.name}
                    onChange={(e) => setEditingRole({ ...editingRole, name: e.target.value })}
                    placeholder="例如：竞品研究员"
                    className="pipa-field w-full"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">Slug *</span>
                  <input
                    type="text"
                    value={editingRole.slug}
                    onChange={(e) => setEditingRole({ ...editingRole, slug: e.target.value })}
                    placeholder="competitor-analyst"
                    className="pipa-field pipa-mono w-full"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">角色定位</span>
                  <Select
                    label=""
                    aria-label="角色定位"
                    value={editingRole.kind}
                    onValueChange={(v) =>
                      setEditingRole({
                        ...editingRole,
                        kind: v as "concierge" | "worker",
                      })
                    }
                    options={[
                      { value: "worker", label: "Worker（按需派发）" },
                      { value: "concierge", label: "Concierge（全局总管家）" },
                    ]}
                  />
                </label>
              </div>

              <label className="block space-y-1">
                <span className="text-[12px] text-[var(--text-secondary)]">
                  职责描述（供总管家选角路由）
                </span>
                <input
                  type="text"
                  value={editingRole.description}
                  onChange={(e) => setEditingRole({ ...editingRole, description: e.target.value })}
                  placeholder="一句话说明什么任务应该派给这个角色..."
                  className="pipa-field w-full"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-[12px] text-[var(--text-secondary)]">
                  System Prompt（角色指令，支持 Markdown）
                </span>
                <textarea
                  rows={4}
                  value={editingRole.systemPrompt}
                  onChange={(e) => setEditingRole({ ...editingRole, systemPrompt: e.target.value })}
                  className="pipa-field pipa-mono w-full text-[12px]"
                />
              </label>

              <div className="grid gap-3 sm:grid-cols-4">
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">Runtime 引擎</span>
                  <input
                    type="text"
                    value={editingRole.runtimeId}
                    onChange={(e) => setEditingRole({ ...editingRole, runtimeId: e.target.value })}
                    placeholder="pi-durable"
                    className="pipa-field pipa-mono w-full text-[12px]"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">执行位置</span>
                  <input
                    type="text"
                    value={editingRole.executionTarget}
                    onChange={(e) =>
                      setEditingRole({ ...editingRole, executionTarget: e.target.value })
                    }
                    placeholder="server"
                    className="pipa-field pipa-mono w-full text-[12px]"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">覆盖模型（可选）</span>
                  <input
                    type="text"
                    value={editingRole.modelRef}
                    onChange={(e) => setEditingRole({ ...editingRole, modelRef: e.target.value })}
                    placeholder="provider/model"
                    className="pipa-field pipa-mono w-full text-[12px]"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">思考等级</span>
                  <Select
                    label=""
                    aria-label="思考等级"
                    value={editingRole.thinkingLevel}
                    onValueChange={(v) =>
                      setEditingRole({
                        ...editingRole,
                        thinkingLevel: v as "off" | "low" | "medium" | "high",
                      })
                    }
                    options={[
                      { value: "off", label: "off" },
                      { value: "low", label: "low" },
                      { value: "medium", label: "medium" },
                      { value: "high", label: "high" },
                    ]}
                  />
                </label>
              </div>

              <div>
                <div className="mb-2 flex flex-wrap items-center justify-between gap-1 text-[12px]">
                  <span className="text-[var(--text-secondary)]">内置工具白名单</span>
                  <span className="text-[11px] text-[var(--text-muted)]">
                    Worker 派生深度恒为 1，任何角色不可标 done 或删档
                  </span>
                </div>
                <div className="grid gap-2 sm:grid-cols-3">
                  {BUILTIN_TOOL_OPTIONS.filter(
                    (opt) => !opt.conciergeOnly || editingRole.kind === "concierge",
                  ).map((opt) => {
                    const checked = editingRole.builtinTools.includes(opt.id);
                    return (
                      <div key={opt.id} title={opt.hint} className="pipa-surface-muted px-2.5 py-1.5">
                        <Checkbox
                          label={opt.label}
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
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="pipa-surface-muted space-y-2 p-3">
                  <div className="text-[12px] font-medium text-[var(--foreground)]">绑定 Skills</div>
                  {skills.length === 0 ? (
                    <div className="text-[12px] text-[var(--text-muted)]">暂无可选技能</div>
                  ) : (
                    <div className="max-h-28 space-y-1.5 overflow-y-auto">
                      {skills.map((s) => {
                        const checked = editingRole.skillIds.includes(s.id);
                        return (
                          <Checkbox
                            key={s.id}
                            label={`${s.name} (${s.injectMode})`}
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
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="pipa-surface-muted space-y-2 p-3">
                  <div className="text-[12px] font-medium text-[var(--foreground)]">
                    绑定 MCP Servers
                  </div>
                  {mcps.length === 0 ? (
                    <div className="text-[12px] text-[var(--text-muted)]">暂无可选 MCP 服务</div>
                  ) : (
                    <div className="max-h-28 space-y-1.5 overflow-y-auto">
                      {mcps.map((m) => {
                        const checked = editingRole.mcpServerIds.includes(m.id);
                        return (
                          <Checkbox
                            key={m.id}
                            label={`${m.name} (${m.transport})`}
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
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              <div className="pipa-surface-muted space-y-2.5 p-3">
                <div className="text-[12px] font-medium text-[var(--foreground)]">安全与预算策略</div>
                <div className="grid gap-2.5 sm:grid-cols-2">
                  <Checkbox
                    label="启用此角色"
                    checked={editingRole.enabled}
                    onCheckedChange={(v) =>
                      setEditingRole({ ...editingRole, enabled: Boolean(v) })
                    }
                  />
                  <Checkbox
                    label="允许外部写动作（仍过 Gate）"
                    checked={editingRole.allowExternalActions}
                    onCheckedChange={(v) =>
                      setEditingRole({ ...editingRole, allowExternalActions: Boolean(v) })
                    }
                  />
                  <Checkbox
                    label="允许受控 Shell（仅受信角色）"
                    checked={editingRole.allowShell}
                    onCheckedChange={(v) =>
                      setEditingRole({ ...editingRole, allowShell: Boolean(v) })
                    }
                  />
                  <div className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                    <input
                      type="number"
                      min={1}
                      value={editingRole.maxRunMinutes}
                      onChange={(e) =>
                        setEditingRole({ ...editingRole, maxRunMinutes: Number(e.target.value) })
                      }
                      className="pipa-field pipa-num w-20 py-1"
                    />
                    <span>分钟</span>
                    <input
                      type="number"
                      min={0.1}
                      step={0.5}
                      value={editingRole.maxCostUsd}
                      onChange={(e) =>
                        setEditingRole({ ...editingRole, maxCostUsd: Number(e.target.value) })
                      }
                      className="pipa-field pipa-num w-20 py-1"
                    />
                    <span>USD</span>
                  </div>
                </div>
                {editingRole.allowShell && (
                  <label className="block space-y-1">
                    <span className="text-[11px] text-[var(--text-muted)]">
                      允许工作目录（逗号或换行分隔）
                    </span>
                    <input
                      type="text"
                      value={editingRole.allowedWorkdirsText}
                      onChange={(e) =>
                        setEditingRole({ ...editingRole, allowedWorkdirsText: e.target.value })
                      }
                      placeholder="/workspace/project-a"
                      className="pipa-field pipa-mono w-full text-[12px]"
                    />
                  </label>
                )}
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <Button variant="secondary" size="sm" onClick={() => setEditingRole(null)}>
                  取消
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  loading={saving}
                  disabled={!editingRole.name.trim() || !editingRole.slug.trim()}
                  onClick={() => void handleSaveRole()}
                >
                  保存角色
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Skill 编辑弹窗（Arc Dialog） */}
      <Dialog open={Boolean(editingSkill)} onOpenChange={(next) => !next && setEditingSkill(null)}>
        <DialogContent
          title={editingSkill?.id ? `编辑技能：${editingSkill.name}` : "新建技能（SKILL.md）"}
          description="配置技能元数据与 Markdown 规范正文。"
          className="!max-w-xl"
        >
          {editingSkill && (
            <div className="space-y-3 text-[13px]">
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">名称 *</span>
                  <input
                    type="text"
                    value={editingSkill.name}
                    onChange={(e) => setEditingSkill({ ...editingSkill, name: e.target.value })}
                    className="pipa-field w-full"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">Slug *</span>
                  <input
                    type="text"
                    value={editingSkill.slug}
                    onChange={(e) => setEditingSkill({ ...editingSkill, slug: e.target.value })}
                    className="pipa-field pipa-mono w-full"
                  />
                </label>
              </div>
              <div className="grid items-end gap-3 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">注入模式</span>
                  <Select
                    label=""
                    aria-label="注入模式"
                    value={editingSkill.injectMode}
                    onValueChange={(v) =>
                      setEditingSkill({
                        ...editingSkill,
                        injectMode: v as "on_demand" | "always",
                      })
                    }
                    options={[
                      { value: "on_demand", label: "on_demand（渐进披露，推荐）" },
                      { value: "always", label: "always（常驻系统提示词）" },
                    ]}
                  />
                </label>
                <div className="pb-1">
                  <Checkbox
                    label="启用此技能"
                    checked={editingSkill.enabled}
                    onCheckedChange={(v) =>
                      setEditingSkill({ ...editingSkill, enabled: Boolean(v) })
                    }
                  />
                </div>
              </div>
              <label className="block space-y-1">
                <span className="text-[12px] text-[var(--text-secondary)]">摘要描述</span>
                <input
                  type="text"
                  value={editingSkill.description}
                  onChange={(e) =>
                    setEditingSkill({ ...editingSkill, description: e.target.value })
                  }
                  placeholder="供模型决定是否按需读取此技能"
                  className="pipa-field w-full"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[12px] text-[var(--text-secondary)]">
                  技能正文（Markdown）*
                </span>
                <textarea
                  rows={7}
                  value={editingSkill.contentMd}
                  onChange={(e) => setEditingSkill({ ...editingSkill, contentMd: e.target.value })}
                  className="pipa-field pipa-mono w-full text-[12px]"
                />
              </label>
              <div className="flex justify-end gap-2 pt-2">
                <Button variant="secondary" size="sm" onClick={() => setEditingSkill(null)}>
                  取消
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  loading={saving}
                  disabled={!editingSkill.name.trim() || !editingSkill.slug.trim()}
                  onClick={() => void handleSaveSkill()}
                >
                  保存技能
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* MCP 编辑弹窗（Arc Dialog） */}
      <Dialog open={Boolean(editingMcp)} onOpenChange={(next) => !next && setEditingMcp(null)}>
        <DialogContent
          title={editingMcp?.id ? `编辑 MCP：${editingMcp.name}` : "添加 MCP Server"}
          description="配置 stdio 或 HTTP MCP 服务，凭证仅加密落盘不回显。"
          className="!max-w-xl"
        >
          {editingMcp && (
            <div className="max-h-[70vh] space-y-3 overflow-y-auto pr-1 text-[13px]">
              <div className="grid gap-3 sm:grid-cols-3">
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">名称 *</span>
                  <input
                    type="text"
                    value={editingMcp.name}
                    onChange={(e) => setEditingMcp({ ...editingMcp, name: e.target.value })}
                    className="pipa-field w-full"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">Slug *</span>
                  <input
                    type="text"
                    value={editingMcp.slug}
                    onChange={(e) => setEditingMcp({ ...editingMcp, slug: e.target.value })}
                    className="pipa-field pipa-mono w-full"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">传输协议</span>
                  <Select
                    label=""
                    aria-label="传输协议"
                    value={editingMcp.transport}
                    onValueChange={(v) =>
                      setEditingMcp({
                        ...editingMcp,
                        transport: v as "stdio" | "http",
                      })
                    }
                    options={[
                      { value: "stdio", label: "stdio（子进程）" },
                      { value: "http", label: "http（远程端点）" },
                    ]}
                  />
                </label>
              </div>

              {editingMcp.transport === "stdio" ? (
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block space-y-1">
                    <span className="text-[12px] text-[var(--text-secondary)]">命令 *</span>
                    <input
                      type="text"
                      value={editingMcp.command}
                      onChange={(e) => setEditingMcp({ ...editingMcp, command: e.target.value })}
                      placeholder="npx / uvx / bun"
                      className="pipa-field pipa-mono w-full"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[12px] text-[var(--text-secondary)]">
                      参数（空格分隔）
                    </span>
                    <input
                      type="text"
                      value={editingMcp.argsText}
                      onChange={(e) => setEditingMcp({ ...editingMcp, argsText: e.target.value })}
                      placeholder="-y @modelcontextprotocol/server"
                      className="pipa-field pipa-mono w-full"
                    />
                  </label>
                </div>
              ) : (
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">HTTP URL *</span>
                  <input
                    type="url"
                    value={editingMcp.url}
                    onChange={(e) => setEditingMcp({ ...editingMcp, url: e.target.value })}
                    placeholder="https://mcp.example.com/rpc"
                    className="pipa-field pipa-mono w-full"
                  />
                </label>
              )}

              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    环境变量（KEY=VALUE，留空保留旧值）
                  </span>
                  <textarea
                    rows={3}
                    value={editingMcp.envText}
                    onChange={(e) => setEditingMcp({ ...editingMcp, envText: e.target.value })}
                    placeholder="API_TOKEN=xxx"
                    className="pipa-field pipa-mono w-full text-[11px]"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    Headers（Key: Value，留空保留旧值）
                  </span>
                  <textarea
                    rows={3}
                    value={editingMcp.headersText}
                    onChange={(e) => setEditingMcp({ ...editingMcp, headersText: e.target.value })}
                    placeholder="Authorization: Bearer xxx"
                    className="pipa-field pipa-mono w-full text-[11px]"
                  />
                </label>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    工具白名单（逗号分隔）
                  </span>
                  <input
                    type="text"
                    value={editingMcp.toolAllowlistText}
                    onChange={(e) =>
                      setEditingMcp({ ...editingMcp, toolAllowlistText: e.target.value })
                    }
                    placeholder="留空表示全部允许"
                    className="pipa-field pipa-mono w-full text-[12px]"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    强制过 Action Gate 工具（逗号分隔）
                  </span>
                  <input
                    type="text"
                    value={editingMcp.requireGateToolsText}
                    onChange={(e) =>
                      setEditingMcp({ ...editingMcp, requireGateToolsText: e.target.value })
                    }
                    placeholder="send_email, create_order"
                    className="pipa-field pipa-mono w-full text-[12px]"
                  />
                </label>
              </div>

              <Checkbox
                label="启用此 MCP 服务"
                checked={editingMcp.enabled}
                onCheckedChange={(v) => setEditingMcp({ ...editingMcp, enabled: Boolean(v) })}
              />

              <div className="flex justify-end gap-2 pt-2">
                <Button variant="secondary" size="sm" onClick={() => setEditingMcp(null)}>
                  取消
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  loading={saving}
                  disabled={!editingMcp.name.trim() || !editingMcp.slug.trim()}
                  onClick={() => void handleSaveMcp()}
                >
                  保存 MCP
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
