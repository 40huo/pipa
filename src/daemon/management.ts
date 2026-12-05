import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PipaRuntime } from "../boot.ts";
import type { ManagementInfo, ManagementChange } from "../contract.ts";
import { connectorAuthorized } from "../config.ts";
import { loadConnectors, normalizeConnectorDef, saveConnectors, CONNECTOR_ID_RE } from "../connectors.ts";
import { ROLE_NAME_RE } from "../roles.ts";
import { scopedPath } from "../paths.ts";
import { META_DIR, parseNote } from "../vault.ts";
import { ReviewConflictError } from "../proposals.ts";

function revision(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
function fileContent(rt: PipaRuntime, ...parts: string[]) {
  const path = scopedPath(rt.vault, join(rt.vault, META_DIR, ...parts));
  if (!existsSync(path)) return undefined;
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("配置必须是独立普通文件");
  return readFileSync(path, "utf8");
}

export function readManagement(rt: PipaRuntime): ManagementInfo {
  const raw = fileContent(rt, "connectors.yaml");
  const loaded = loadConnectors(rt.vault);
  scopedPath(rt.vault, join(rt.vault, META_DIR, "roles"));
  // 不在格式错误或存在重复 ID 的配置上做列表重写。
  const duplicate = new Set(loaded.connectors.map(c => c.id)).size !== loaded.connectors.length;
  let invalid = false;
  if (raw !== undefined && !loaded.error) {
    try {
      const parsed = Bun.YAML.parse(raw) as { connectors?: unknown } | unknown[];
      const rows = Array.isArray(parsed) ? parsed : parsed?.connectors;
      invalid = !Array.isArray(rows) || rows.length !== loaded.connectors.length;
    } catch { invalid = true; }
  }
  return {
    roles: rt.kernel.roleDetails().map(r => ({ name: r.name, description: r.description, body: r.body, builtin: r.builtin, trusted: r.trusted === true,
      extends: r.extends, effective: r.effective, error: r.error, revision: revision(fileContent(rt, "roles", `${r.name}.md`) ?? "") })),
    connectors: loaded.connectors.map(c => ({ id: c.id, run: c.run, items: c.items, map: c.map, if: c.if, timeoutSeconds: c.timeoutSeconds, authorized: connectorAuthorized(rt.config, c.id, c.run), health: rt.store.get().connectors[c.id] })),
    connectorRevision: revision(raw ?? ""), connectorError: loaded.error ?? (duplicate ? "来源 ID 重复" : invalid ? "采集配置包含无效条目" : undefined),
  };
}

/** 仅面向人的配置操作；不启动会话、不执行连接器。 */
export function changeManagement(rt: PipaRuntime, change: ManagementChange): void {
  if (change.kind.startsWith("role.")) {
    if (!("name" in change) || typeof change.name !== "string" || !ROLE_NAME_RE.test(change.name)) throw new Error("角色名称不合法");
    const name = change.name;
    if ((change.kind === "role.create" || change.kind === "role.edit") && (typeof change.description !== "string" || typeof change.body !== "string")) throw new Error("请提供角色说明与正文");
    scopedPath(rt.vault, join(rt.vault, META_DIR, "roles"));
    const roles = rt.kernel.roleDetails();
    const current = roles.find(r => r.name === name);
    const raw = fileContent(rt, "roles", `${name}.md`);
    if (change.kind === "role.create") {
      if (name === "base" || name === "router") throw new Error("不能创建内置角色");
      if (current || raw !== undefined) throw new ReviewConflictError();
      if (rt.config.trustedRoles?.includes(name) || roles.some(r => r.extends === name)) throw new Error("该名称已有本机权限配置或继承引用，请先检查角色定义");
      rt.kernel.saveRole({ name, extends: "base", description: change.description, body: change.body, tools: ["read", "ls", "write", "edit"] });
    } else if (change.kind === "role.edit" || change.kind === "role.delete") {
      if (!current || raw === undefined || revision(raw) !== change.revision) throw new ReviewConflictError();
      const note = parseNote(raw);
      if (!note.fm || (note.meta.name !== undefined && note.meta.name !== name)) throw new Error("角色名称与文件不一致，请先修复角色文件");
      if (current.trusted || current.builtin) throw new Error("内置或已受信角色请在 Obsidian 中维护");
      // 修改父角色也会改变受信子角色的提示词，不在此编辑入口扩大权限影响面。
      for (const role of roles.filter(r => r.trusted || r.builtin)) {
        const seen = new Set<string>();
        let parent = role.extends;
        while (parent && !seen.has(parent)) {
          if (parent === name) throw new Error("该角色被内置或受信角色继承，请在 Obsidian 中维护");
          seen.add(parent);
          parent = roles.find(r => r.name === parent)?.extends;
        }
      }
      if (change.kind === "role.edit") rt.kernel.editRoleText(name, change.description, change.body);
      else {
        if (rt.store.get().assignments.some(a => a.role === name && (a.status === "queued" || a.status === "running"))) throw new Error("角色仍有排队或运行中的任务");
        rt.kernel.deleteRole(name);
      }
    } else throw new Error("未知角色操作");
    return;
  }
  if (change.kind !== "connector.save" && change.kind !== "connector.delete" && change.kind !== "connector.revoke") throw new Error("未知配置操作");
  const current = readManagement(rt);
  if (current.connectorError) throw new Error("采集配置无效，请先修复 YAML");
  if (current.connectorRevision !== change.revision) throw new ReviewConflictError();
  const id = change.kind === "connector.save" ? change.definition.id : change.id;
  if (typeof id !== "string" || !CONNECTOR_ID_RE.test(id)) throw new Error("来源 ID 不合法");
  const list = loadConnectors(rt.vault).connectors;
  const found = list.find(c => c.id === id);
  if (change.kind !== "connector.save" && !found) throw new ReviewConflictError();
  if (change.kind === "connector.save" && (typeof change.definition.run !== "string" || typeof change.definition.map?.id !== "string" || typeof change.definition.map?.title !== "string")) throw new Error("采集定义不合法");
  const next = change.kind === "connector.save" ? [...list.filter(c => c.id !== id), normalizeConnectorDef(change.definition)] : list.filter(c => c.id !== id);
  if (change.kind !== "connector.revoke") {
    for (const def of next) {
      const normalized = normalizeConnectorDef(def);
      if (def.id !== id && (normalized.id !== def.id || normalized.run !== def.run)) {
        throw new Error("其他来源的 ID 或命令需要规范化，请先在本机检查该配置");
      }
    }
  }
  // 保存与删除时撤销旧授权，避免同名配置继承旧命令的许可。
  const grants = { ...rt.config.trustedConnectors };
  if (Object.hasOwn(grants, id)) {
    delete grants[id];
    rt.saveConfig({ trustedConnectors: grants });
  }
  if (change.kind !== "connector.revoke") {
    const path = saveConnectors(rt.vault, next);
    rt.audit.noteSelfWrite(path);
    rt.reloadConnectors();
  }
  rt.audit.add("human", change.kind, { id });
  rt.bus.emit("state", undefined);
}
