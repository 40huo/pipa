import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PipaRuntime } from "../boot.ts";
import type { ManagementChange, ManagementInfo } from "../contract.ts";
import { scopedPath } from "../paths.ts";
import { ReviewConflictError } from "../proposals.ts";
import { ALL_TOOLS, BUILTIN_ROLES, ROLE_NAME_RE } from "../roles.ts";
import { META_DIR, parseNote } from "../vault.ts";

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
  scopedPath(rt.vault, join(rt.vault, META_DIR, "roles"));
  return {
    roles: rt.kernel.roleDetails().map((r) => ({
      ...r,
      trusted: r.trusted === true,
      revision: revision(fileContent(rt, "roles", `${r.name}.md`) ?? ""),
    })),
    skills: rt.kernel.availableSkills(),
    tools: [...ALL_TOOLS],
  };
}

/** 仅面向人的角色与本机授权维护；不启动会话。 */
export function changeManagement(rt: PipaRuntime, change: ManagementChange): void {
  scopedPath(rt.vault, join(rt.vault, META_DIR, "roles"));

  if (change.kind === "role.trust") {
    const name = change.name?.trim();
    if (!name || !ROLE_NAME_RE.test(name)) throw new Error("角色名称不合法");
    if (BUILTIN_ROLES.has(name)) throw new Error("内置角色不支持切换本机受信授权");
    const roles = rt.kernel.roleDetails();
    if (!roles.some((r) => r.name === name)) throw new Error(`找不到角色 ${name}`);
    const current = new Set(rt.config.trustedRoles ?? []);
    if (change.trusted) current.add(name);
    else current.delete(name);
    const next = [...current].sort();
    rt.saveConfig({ trustedRoles: next });
    rt.kernel.setTrustedRoles(next);
    rt.audit.add("human", "role.trust", { role: name, trusted: change.trusted });
    return;
  }

  if (change.kind === "role.delete") {
    const name = change.name?.trim();
    if (!name || !ROLE_NAME_RE.test(name)) throw new Error("角色名称不合法");
    if (BUILTIN_ROLES.has(name)) throw new Error("不能删除内置角色");
    const raw = fileContent(rt, "roles", `${name}.md`);
    if (raw === undefined || revision(raw) !== change.revision) throw new ReviewConflictError();
    if (rt.store.get().assignments.some((a) => a.role === name && (a.status === "queued" || a.status === "running"))) {
      throw new Error("角色仍有排队或运行中的任务");
    }
    rt.kernel.deleteRole(name);
    if (rt.config.trustedRoles?.includes(name)) {
      const next = rt.config.trustedRoles.filter((r) => r !== name);
      rt.saveConfig({ trustedRoles: next });
      rt.kernel.setTrustedRoles(next);
    }
    return;
  }

  if (change.kind === "role.save") {
    const input = change.input;
    if (!input || typeof input !== "object") throw new Error("请提供角色配置");
    const name = input.name?.trim();
    if (!name || !ROLE_NAME_RE.test(name)) throw new Error("角色名称不合法");
    const raw = fileContent(rt, "roles", `${name}.md`);
    if (change.revision !== undefined) {
      if (raw === undefined || revision(raw) !== change.revision) throw new ReviewConflictError();
      const note = parseNote(raw);
      if (!note.fm || (note.meta.name !== undefined && note.meta.name !== name)) {
        throw new Error("角色名称与文件不一致，请先修复角色文件");
      }
    } else if (raw !== undefined) {
      throw new ReviewConflictError();
    }
    rt.kernel.saveRole({ ...input, name });
    if (typeof change.trusted === "boolean" && !BUILTIN_ROLES.has(name)) {
      const current = new Set(rt.config.trustedRoles ?? []);
      if (change.trusted) current.add(name);
      else current.delete(name);
      const next = [...current].sort();
      rt.saveConfig({ trustedRoles: next });
      rt.kernel.setTrustedRoles(next);
      rt.audit.add("human", "role.trust", { role: name, trusted: change.trusted });
    }
    return;
  }

  throw new Error("未知配置操作");
}
