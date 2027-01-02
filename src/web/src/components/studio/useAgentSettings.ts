import { errorMessage } from "@/lib/utils.ts";
import { api } from "../../lib/query.ts";
import type {
  AgentPackage,
  AgentRole,
  McpServer,
  McpServerInput,
  Project,
  RoleCapabilities,
  RoleInput,
  Skill,
  SkillInput,
} from "@pipa/protocol";
import { useCallback, useEffect, useMemo, useState } from "react";
import { resolveUiRoleCapabilities, syncToolsForCapabilityChange } from "../../lib/format.ts";
import { type RuntimeHealthItem, rpcCall } from "../../lib/rpc.ts";

export interface AgentsStudioPanelProps {
  roles: AgentRole[];
  onRolesChanged: () => Promise<void>;
  onNotice: (tone: "success" | "info" | "danger", msg: string) => void;
}

export type SubTab = "roles" | "skills" | "mcp" | "packages";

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

export interface RoleEditorDraft extends RoleCapabilities {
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
  allowedWorkdirsText: string;
  maxRunMinutes: number;
  maxCostUsd: number;
}

export function createRoleEditorDraft(r?: AgentRole): RoleEditorDraft {
  if (r) {
    const caps = resolveUiRoleCapabilities(r.policy);
    return {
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
      ...caps,
      allowedWorkdirsText: r.policy.allowedWorkdirs.join("\n"),
      maxRunMinutes: r.policy.maxRunMinutes,
      maxCostUsd: r.policy.maxCostUsd,
    };
  }
  return {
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
    workspaceAccess: "none",
    shellAccess: "none",
    externalAccess: "none",
    blackboardAccess: "write",
    builtinTools: ["bb_read", "bb_list", "bb_search", "bb_write", "bb_append", "bb_patch", "read_origin_intent"],
    skillIds: [],
    mcpServerIds: [],
    allowedWorkdirsText: "",
    maxRunMinutes: 30,
    maxCostUsd: 5,
  };
}

export function applyRoleCapabilityChange<K extends keyof RoleCapabilities>(
  draft: RoleEditorDraft,
  key: K,
  value: RoleCapabilities[K],
): RoleEditorDraft {
  const nextCaps: RoleCapabilities = {
    workspaceAccess: draft.workspaceAccess,
    shellAccess: draft.shellAccess,
    externalAccess: draft.externalAccess,
    blackboardAccess: draft.blackboardAccess,
    [key]: value,
  };
  return {
    ...draft,
    ...nextCaps,
    builtinTools: syncToolsForCapabilityChange(draft.builtinTools, nextCaps, key),
  };
}

export function buildRoleSavePayload(draft: RoleEditorDraft): RoleInput {
  const caps: RoleCapabilities = {
    workspaceAccess: draft.kind === "concierge" ? "none" : draft.workspaceAccess,
    shellAccess: draft.shellAccess,
    externalAccess: draft.externalAccess,
    blackboardAccess: draft.blackboardAccess,
  };
  return {
    id: draft.id,
    slug: draft.slug.trim(),
    name: draft.name.trim(),
    kind: draft.kind,
    description: draft.description.trim(),
    enabled: draft.enabled,
    systemPrompt: draft.systemPrompt,
    runtimeId: draft.runtimeId.trim() as AgentRole["runtimeId"],
    executionTarget: draft.executionTarget.trim() as AgentRole["executionTarget"],
    modelRef: draft.modelRef.trim() || null,
    thinkingLevel: draft.thinkingLevel,
    builtinTools:
      draft.kind === "worker"
        ? draft.builtinTools.filter((t) => t !== "dispatch_task")
        : draft.builtinTools,
    skillIds: draft.skillIds,
    mcpServerIds: draft.mcpServerIds,
    policy: {
      ...caps,
      // 同步回写兼容开关，保证旧接口与读模型一致，彻底消除双重开关割裂。
      allowShell: caps.shellAccess !== "none",
      allowedWorkdirs: parseCsv(draft.allowedWorkdirsText),
      allowExternalActions: caps.externalAccess === "gated_write",
      maxRunMinutes: Number(draft.maxRunMinutes) || 30,
      maxCostUsd: Number(draft.maxCostUsd) || 5,
    },
  };
}

export function useAgentSettings({
  roles,
  onRolesChanged,
  onNotice,
}: AgentsStudioPanelProps) {
  const [subTab, setSubTab] = useState<SubTab>("roles");
  const [skills, setSkills] = useState<Skill[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [mcps, setMcps] = useState<McpServer[]>([]);
  const [runtimes, setRuntimes] = useState<RuntimeHealthItem[]>([]);
  const [loadingRt, setLoadingRt] = useState(false);
  const [teachOpen, setTeachOpen] = useState(false);

  const [editingRole, setEditingRole] = useState<RoleEditorDraft | null>(null);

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
      const [sk, mp, rt, projs] = await Promise.all([
        api.skills(),
        api.mcps(),
        api.runtimes(),
        api.projects(),
      ]);
      setSkills(sk);
      setMcps(mp);
      setRuntimes(rt);
      setProjects(projs);
    } catch (err) {
      onNotice("danger", `加载能力配置失败：${errorMessage(err)}`);
    } finally {
      setLoadingRt(false);
    }
  }, [onNotice]);

  useEffect(() => {
    void loadAssets();
  }, [loadAssets]);

  const openRoleEditor = (r?: AgentRole) => {
    setEditingRole(createRoleEditorDraft(r));
  };

  const saveEditor = async (failure: string, save: () => Promise<void>) => {
    setSaving(true);
    try {
      await save();
    } catch (err) {
      onNotice("danger", `${failure}：${errorMessage(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveRole = async () => {
    if (!editingRole) return;
    return saveEditor("保存角色失败", async () => {
      const payload = buildRoleSavePayload(editingRole);
      await rpcCall("roles.upsert", payload, {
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
    });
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
      onNotice("danger", `切换角色状态失败：${errorMessage(err)}`);
    }
  };

  const handleDeleteRole = async (r: AgentRole) => {
    await rpcCall("roles.delete", { id: r.id }, { mutate: true });
    onNotice("info", `已删除角色：${r.name}`);
    await onRolesChanged();
  };

  const handleSaveSkill = async () => {
    if (!editingSkill) return;
    return saveEditor("保存技能失败", async () => {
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
      await rpcCall("skills.upsert", payload, {
        mutate: true,
      });
      setEditingSkill(null);
      onNotice("success", `已保存技能：${payload.name}`);
      await loadAssets();
    });
  };

  const handleDeleteSkill = async (s: Skill) => {
    await rpcCall("skills.delete", { id: s.id }, { mutate: true });
    onNotice("info", `已删除技能：${s.name}`);
    await loadAssets();
  };

  const handleSaveMcp = async () => {
    if (!editingMcp) return;
    return saveEditor("保存 MCP 失败", async () => {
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
      await rpcCall("mcp.upsert", payload, {
        mutate: true,
      });
      setEditingMcp(null);
      onNotice("success", `已保存 MCP 服务：${payload.name}`);
      await loadAssets();
    });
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
      onNotice("success", "已生成开源角色 / 技能包（零密钥、零本机路径）");
    } catch (err) {
      onNotice("danger", `导出失败：${errorMessage(err)}`);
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
      await rpcCall("agents.import", pkg, { mutate: true });
      setImportJsonText("");
      setImportRoleYaml("");
      setImportSkillsText("");
      onNotice("success", "导入成功！导入角色默认停用，请审阅提示词与权限后再手动启用。");
      await Promise.all([onRolesChanged(), loadAssets()]);
    } catch (err) {
      onNotice("danger", `导入失败：${errorMessage(err)}`);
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

  return {
    roles, subTab, setSubTab, skills, projects, mcps, runtimes, loadingRt,
    teachOpen, setTeachOpen, setEditingSkill, setEditingMcp,
    loadAssets, openRoleEditor, onRolesChanged, onNotice,
    catalog: {
      roles, skills, mcps, setEditingSkill, setEditingMcp, openRoleEditor, handleToggleRole,
      handleDeleteRole, handleDeleteSkill, handleDeleteMcp, handleExportPackage,
    },
    packages: {
      skills, exportRoleId, setExportRoleId, exportSkillIds, setExportSkillIds, exportedPkg,
      importRoleYaml, setImportRoleYaml, importSkillsText, setImportSkillsText, importJsonText,
      setImportJsonText, roleSelectItems, handleExportPackage, handleImportPackage,
      handleDownloadExported,
    },
    roleEditor: {
      skills, mcps, editingRole, setEditingRole, saving, handleSaveRole,
    },
    capabilityEditors: {
      editingSkill, setEditingSkill, editingMcp, setEditingMcp, saving, handleSaveSkill,
      handleSaveMcp,
    },
  };
}
