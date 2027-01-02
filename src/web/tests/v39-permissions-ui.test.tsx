import { describe, expect, test } from "bun:test";
import type { AgentRole, ProjectPermissionSummary, TraceStep } from "@pipa/protocol";
import React, { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Tabs } from "@/components/ui/tabs.tsx";
import { AgentTraceTimeline } from "../src/components/AgentTraceTimeline.tsx";
import {
  ProjectPermissionMatrix,
  ProjectPermissionModeSelector,
} from "../src/components/ProjectPermissionPanel.tsx";
import { AgentCatalog } from "../src/components/studio/AgentCatalog.tsx";
import { RoleEditorFormBody } from "../src/components/studio/RoleEditor.tsx";
import {
  applyRoleCapabilityChange,
  buildRoleSavePayload,
  createRoleEditorDraft,
} from "../src/components/studio/useAgentSettings.ts";
import {
  buildTraceDisplayRows,
  chunkToTraceStep,
  formatToolCompactArgs,
  reduceTraceSteps,
} from "../src/lib/trace-adapter.ts";

const developerRole: AgentRole = {
  id: "developer",
  slug: "developer",
  name: "研发工程师",
  kind: "worker",
  description: "在隔离工作树中阅读与修改项目代码、运行检查测试并提交改动。",
  enabled: true,
  isBuiltin: true,
  systemPrompt: "完成最小改动、检查与提交。",
  runtimeId: "pi-durable",
  executionTarget: "server",
  modelRef: null,
  thinkingLevel: "medium",
  builtinTools: [
    "bb_read",
    "bb_list",
    "bb_search",
    "bb_write",
    "bb_append",
    "bb_patch",
    "repo_list",
    "repo_read",
    "repo_search",
    "repo_write",
    "repo_edit",
    "sandbox_exec",
    "http_request",
    "watch_url",
    "unwatch_url",
    "read_origin_intent",
    "manage_task",
  ],
  skillIds: [],
  mcpServerIds: [],
  policy: {
    workspaceAccess: "worktree_write",
    shellAccess: "worktree_dev",
    externalAccess: "readonly_http",
    blackboardAccess: "write",
    allowShell: true,
    allowedWorkdirs: ["remote-repo", "shared-lib"],
    allowExternalActions: false,
    maxRunMinutes: 45,
    maxCostUsd: 8,
  },
};

const legacyRole: AgentRole = {
  id: "legacy-ops",
  slug: "legacy-ops",
  name: "旧版运维",
  kind: "worker",
  description: "旧配置未携带四维档位。",
  enabled: true,
  isBuiltin: false,
  systemPrompt: "",
  runtimeId: "pi-durable",
  executionTarget: "server",
  modelRef: null,
  thinkingLevel: "off",
  builtinTools: ["bb_read", "sandbox_exec", "external_action"],
  skillIds: [],
  mcpServerIds: [],
  policy: {
    allowShell: true,
    allowedWorkdirs: ["ops-dir"],
    allowExternalActions: true,
    maxRunMinutes: 20,
    maxCostUsd: 3,
  },
};

const conciergeRole: AgentRole = {
  id: "concierge",
  slug: "concierge",
  name: "总管家",
  kind: "concierge",
  description: "统一受理需求与统筹派工。",
  enabled: true,
  isBuiltin: true,
  systemPrompt: "",
  runtimeId: "pi-durable",
  executionTarget: "server",
  modelRef: null,
  thinkingLevel: "off",
  builtinTools: ["bb_read", "dispatch_task", "manage_task"],
  skillIds: [],
  mcpServerIds: [],
  policy: {
    workspaceAccess: "none",
    shellAccess: "none",
    externalAccess: "readonly_http",
    blackboardAccess: "write",
    allowShell: false,
    allowedWorkdirs: [],
    allowExternalActions: false,
    maxRunMinutes: 30,
    maxCostUsd: 5,
  },
};

describe("v3.9 角色四维能力档位配置与 Studio 卡片", () => {
  test("草稿推导、档位切换联动工具、提交载荷映射并保留 allowedWorkdirs", () => {
    // 旧角色仅含布尔开关时按后端同构规则回显
    const legacyDraft = createRoleEditorDraft(legacyRole);
    expect(legacyDraft.workspaceAccess).toBe("none");
    expect(legacyDraft.shellAccess).toBe("worktree_dev");
    expect(legacyDraft.externalAccess).toBe("gated_write");
    expect(legacyDraft.blackboardAccess).toBe("write");
    expect(legacyDraft.allowedWorkdirsText).toBe("ops-dir");

    // 切换四维档位时同步托管工具，保留非托管统筹工具与 allowedWorkdirs
    let draft = createRoleEditorDraft(developerRole);
    draft = { ...draft, builtinTools: [...draft.builtinTools, "dispatch_task"] };
    draft = applyRoleCapabilityChange(draft, "workspaceAccess", "read_only");
    expect(draft.builtinTools).toContain("repo_read");
    expect(draft.builtinTools).toContain("repo_list");
    expect(draft.builtinTools).toContain("repo_search");
    expect(draft.builtinTools).not.toContain("repo_write");
    expect(draft.builtinTools).not.toContain("repo_edit");
    expect(draft.builtinTools).toContain("manage_task");
    expect(draft.builtinTools).toContain("sandbox_exec");

    // 关闭命令行后，sandbox_exec 移除，但 allowedWorkdirs 必须完整保留
    draft = applyRoleCapabilityChange(draft, "shellAccess", "none");
    expect(draft.builtinTools).not.toContain("sandbox_exec");
    expect(draft.allowedWorkdirsText).toBe("remote-repo\nshared-lib");

    // 升级外部访问到 gated_write，自动加入 external_action
    draft = applyRoleCapabilityChange(draft, "externalAccess", "gated_write");
    expect(draft.builtinTools).toContain("external_action");
    expect(draft.builtinTools).toContain("http_request");

    // 切换黑板到 read，仅保留读工具
    draft = applyRoleCapabilityChange(draft, "blackboardAccess", "read");
    expect(draft.builtinTools).toContain("bb_read");
    expect(draft.builtinTools).not.toContain("bb_write");
    expect(draft.builtinTools).not.toContain("bb_patch");

    const payload = buildRoleSavePayload(draft);
    expect(payload.builtinTools).not.toContain("dispatch_task");
    expect(payload.policy).toMatchObject({
      workspaceAccess: "read_only",
      shellAccess: "none",
      externalAccess: "gated_write",
      blackboardAccess: "read",
      allowShell: false,
      allowExternalActions: true,
      allowedWorkdirs: ["remote-repo", "shared-lib"],
      maxRunMinutes: 45,
      maxCostUsd: 8,
    });

    // 总管家提交时全局 workspaceAccess 强制为 none
    const leadDraft = { ...createRoleEditorDraft(conciergeRole), workspaceAccess: "worktree_write" as const };
    expect(buildRoleSavePayload(leadDraft).policy?.workspaceAccess).toBe("none");
  });

  test("RoleEditorFormBody 展示四维选择器与工具摘要，移除双重开关，高级面板默认折叠", () => {
    const devDraft = createRoleEditorDraft(developerRole);
    const collapsedHtml = renderToStaticMarkup(
      <RoleEditorFormBody
        skills={[]}
        mcps={[]}
        editingRole={devDraft}
        setEditingRole={() => {}}
      />,
    );

    // 4 组正交能力档位
    expect(collapsedHtml).toContain("代码工作区");
    expect(collapsedHtml).toContain("命令行执行");
    expect(collapsedHtml).toContain("外部世界访问");
    expect(collapsedHtml).toContain("黑板文档");
    expect(collapsedHtml).toContain("隔离 Worktree 可写");
    expect(collapsedHtml).toContain("Worktree 研发命令");
    expect(collapsedHtml).toContain("当前生效工具摘要");

    // 彻底移除旧版双重开关文案
    expect(collapsedHtml).not.toContain("允许受控 Shell（仅受信角色）");
    expect(collapsedHtml).not.toContain("允许外部写动作（仍过 Gate）");

    // 高级权限配置默认折叠，且保留别名计数徽标
    expect(collapsedHtml).toContain("高级权限配置");
    expect(collapsedHtml).toContain('aria-expanded="false"');
    expect(collapsedHtml).toContain("别名 2");
    expect(collapsedHtml).not.toContain("本地项目开发只需在项目设置绑定目录");

    // 展开高级面板后可见工具白名单和 ACP 目录别名说明
    const expandedHtml = renderToStaticMarkup(
      <RoleEditorFormBody
        skills={[]}
        mcps={[]}
        editingRole={{
          ...devDraft,
          builtinTools: devDraft.builtinTools.filter((t) => t !== "repo_edit"),
        }}
        setEditingRole={() => {}}
        defaultAdvancedOpen
      />,
    );
    expect(expandedHtml).toContain('aria-expanded="true"');
    expect(expandedHtml).toContain("单工具精细白名单覆盖");
    expect(expandedHtml).toContain("allowedWorkdirs");
    expect(expandedHtml).toContain("本地项目开发只需在项目设置绑定目录，无需在此填写路径");
    expect(expandedHtml).toContain("remote-repo\nshared-lib");
    expect(expandedHtml).toContain("已在高级白名单收窄 1 个工具");

    // 总管家展示动态只读提示
    const leadHtml = renderToStaticMarkup(
      <RoleEditorFormBody
        skills={[]}
        mcps={[]}
        editingRole={createRoleEditorDraft(conciergeRole)}
        setEditingRole={() => {}}
      />,
    );
    expect(leadHtml).toContain("总管家全局不绑定仓库");
  });

  test("AgentCatalog 卡片展示 builtin developer 角色及四维能力徽标", () => {
    const html = renderToStaticMarkup(
      <Tabs defaultValue="roles">
        <AgentCatalog
          roles={[developerRole, legacyRole, conciergeRole]}
          skills={[]}
          mcps={[]}
          setEditingSkill={() => {}}
          setEditingMcp={() => {}}
          openRoleEditor={() => {}}
          handleToggleRole={async () => {}}
          handleDeleteRole={async () => {}}
          handleDeleteSkill={async () => {}}
          handleDeleteMcp={async () => {}}
          handleExportPackage={async () => {}}
        />
      </Tabs>,
    );

    expect(html).toContain("研发工程师");
    expect(html).toContain("内置");
    expect(html).toContain("Worktree 可写");
    expect(html).toContain("研发命令");
    expect(html).toContain("只读 HTTP");
    expect(html).toContain("黑板读写");
    expect(html).toContain("外写过 Gate");
    expect(html).not.toContain('aria-label="删除角色 研发工程师"');
  });
});

describe("v3.9 项目安全模式与权威生效权限矩阵", () => {
  test("ProjectPermissionModeSelector 渲染三种安全模式与当前选中态", () => {
    const html = renderToStaticMarkup(
      <ProjectPermissionModeSelector value="strict" onChange={() => {}} />,
    );
    expect(html).toContain("项目安全模式");
    expect(html).toContain("标准研发（推荐）");
    expect(html).toContain("只读保护");
    expect(html).toContain("严格审批");
    expect(html).toContain("强制人工确认派工与本地写命令审批");
    expect(html).toContain('aria-checked="true"');
  });

  test("ProjectPermissionMatrix 直接渲染后端 permissionSummary（含主管、Worker、审批徽标与原因）", () => {
    const summary: ProjectPermissionSummary = {
      permissionMode: "strict",
      repoConfigured: true,
      lead: {
        roleId: "concierge",
        slug: "concierge",
        name: "总管家",
        workspaceAccess: "read_only",
        shellAccess: "none",
        externalAccess: "readonly_http",
        blackboardAccess: "write",
        allowedTools: ["repo_list", "repo_read", "repo_search", "dispatch_task"],
        requiresManualDispatch: true,
        requiresShellApproval: false,
        summary: "代码只读 · 统筹派工",
        reasons: [],
      },
      workers: [
        {
          roleId: "developer",
          slug: "developer",
          name: "研发工程师",
          workspaceAccess: "worktree_write",
          shellAccess: "worktree_dev",
          externalAccess: "readonly_http",
          blackboardAccess: "write",
          allowedTools: ["repo_read", "repo_write", "repo_edit", "sandbox_exec"],
          requiresManualDispatch: true,
          requiresShellApproval: true,
          summary: "隔离工作树可写 · 研发命令 · 只读 HTTP · 黑板读写",
          reasons: ["严格审批，须人工确认派工和本地写命令"],
        },
        {
          roleId: "researcher",
          slug: "researcher",
          name: "调研分析员",
          workspaceAccess: "read_only",
          shellAccess: "none",
          externalAccess: "readonly_http",
          blackboardAccess: "write",
          allowedTools: ["repo_read", "http_request"],
          requiresManualDispatch: true,
          requiresShellApproval: false,
          summary: "代码只读 · 禁用命令 · 只读 HTTP · 黑板读写",
          reasons: [],
        },
      ],
    };

    const html = renderToStaticMarkup(<ProjectPermissionMatrix summary={summary} />);
    expect(html).toContain("严格审批");
    expect(html).toContain("已绑定仓库");
    expect(html).toContain("总管家");
    expect(html).toContain("主管");
    expect(html).toContain("代码只读 · 统筹派工");
    expect(html).toContain("研发工程师");
    expect(html).toContain("隔离工作树可写 · 研发命令 · 只读 HTTP · 黑板读写");
    expect(html).toContain("人工确认派工");
    expect(html).toContain("写命令需审批");
    expect(html).toContain("调研分析员");
    expect(html).toContain("代码只读 · 禁用命令 · 只读 HTTP · 黑板读写");
    expect(html).toContain("严格审批，须人工确认派工和本地写命令");

    // 缺失数据兜底态
    const emptyHtml = renderToStaticMarkup(<ProjectPermissionMatrix summary={null} />);
    expect(emptyHtml).toContain("暂无后端权限矩阵数据");
  });
});

function createStatefulHookHarness<P>(Component: (props: P) => ReactElement | null) {
  type Slot = { kind: string; value: unknown; deps?: unknown[] };
  type ReactInternals = { H: Record<string, unknown> | null };
  const internals = (
    React as unknown as { __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: ReactInternals }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  if (!internals) throw new Error("React internals unavailable");

  let mounted = false;
  let slots: Slot[] = [];
  let cursor = 0;

  const sameDeps = (prev?: unknown[], next?: unknown[]) => {
    if (!prev || !next || prev.length !== next.length) return false;
    return prev.every((item, i) => Object.is(item, next[i]));
  };

  const track = (kind: string): Slot => {
    const idx = cursor++;
    if (!mounted) {
      const slot: Slot = { kind, value: undefined };
      slots.push(slot);
      return slot;
    }
    if (idx >= slots.length) {
      throw new Error("Minified React error #310: Rendered more hooks than during the previous render.");
    }
    const slot = slots[idx]!;
    if (slot.kind !== kind) {
      throw new Error(`Hook order mismatch: expected ${slot.kind}, got ${kind}`);
    }
    return slot;
  };

  const dispatcher = new Proxy<Record<string, unknown>>(
    {
      useState: (initial: unknown) => {
        const slot = track("useState");
        if (slot.value === undefined) {
          slot.value = typeof initial === "function" ? (initial as () => unknown)() : initial;
        }
        return [
          slot.value,
          (next: unknown) => {
            slot.value = typeof next === "function" ? (next as (prev: unknown) => unknown)(slot.value) : next;
          },
        ];
      },
      useMemo: (factory: () => unknown, deps?: unknown[]) => {
        const slot = track("useMemo");
        if (!sameDeps(slot.deps, deps) || slot.deps === undefined) {
          slot.value = factory();
          slot.deps = deps;
        }
        return slot.value;
      },
      useCallback: (fn: unknown, deps?: unknown[]) => {
        const slot = track("useCallback");
        if (!sameDeps(slot.deps, deps) || slot.deps === undefined) {
          slot.value = fn;
          slot.deps = deps;
        }
        return slot.value;
      },
      useRef: (initial: unknown) => {
        const slot = track("useRef");
        if (slot.value === undefined) slot.value = { current: initial };
        return slot.value;
      },
      useEffect: (_create: () => unknown, deps?: unknown[]) => {
        track("useEffect").deps = deps;
      },
      useLayoutEffect: (_create: () => unknown, deps?: unknown[]) => {
        track("useLayoutEffect").deps = deps;
      },
      useId: () => {
        const slot = track("useId");
        if (slot.value === undefined) slot.value = `:r${cursor}:`;
        return slot.value;
      },
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop as string];
        if (typeof prop === "string" && prop.startsWith("use")) return () => track(prop);
        return undefined;
      },
    },
  );

  return {
    render(props: P) {
      cursor = 0;
      const prevH = internals.H;
      internals.H = dispatcher;
      let element: ReactElement | null;
      try {
        element = Component(props);
      } finally {
        internals.H = prevH;
      }
      if (mounted && cursor < slots.length) {
        throw new Error("Minified React error #300: Rendered fewer hooks than during the previous render.");
      }
      mounted = true;
      return {
        html: element ? renderToStaticMarkup(element) : "",
        hookCount: cursor,
      };
    },
  };
}

describe("v3.9 AgentTraceTimeline 对 repo_* 工具的归并、摘要与 Hooks 稳定性", () => {
  test("repo_list/repo_read/repo_search 归并为 read_group，repo_write/repo_edit 突出路径与状态且不泄露正文参数", () => {
    const steps: TraceStep[] = [
      chunkToTraceStep({ kind: "state", state: "running" }, 1),
      chunkToTraceStep({
        kind: "tool_start",
        callId: "r1",
        tool: "repo_list",
        argsJson: JSON.stringify({ path: "src/web" }),
        summary: "repo_list src/web",
      }, 2),
      chunkToTraceStep({ kind: "tool_end", callId: "r1", tool: "repo_list", ok: true, durationMs: 25 }, 3),
      chunkToTraceStep({
        kind: "tool_start",
        callId: "r2",
        tool: "repo_read",
        argsJson: JSON.stringify({ path: "src/web/src/lib/format.ts", offset: 0, limit: 100 }),
        summary: "repo_read",
      }, 4),
      chunkToTraceStep({ kind: "tool_end", callId: "r2", tool: "repo_read", ok: true, durationMs: 40 }, 5),
      chunkToTraceStep({
        kind: "tool_start",
        callId: "r3",
        tool: "repo_search",
        argsJson: JSON.stringify({ query: "RoleCapabilities" }),
        summary: "repo_search",
      }, 6),
      chunkToTraceStep({ kind: "tool_end", callId: "r3", tool: "repo_search", ok: true, durationMs: 35 }, 7),
      chunkToTraceStep({
        kind: "tool_start",
        callId: "w1",
        tool: "repo_write",
        argsJson: JSON.stringify({ path: "src/web/src/components/NewFile.tsx", content: "SUPER_SECRET_LARGE_BODY" }),
        summary: "repo_write",
      }, 8),
      chunkToTraceStep({ kind: "tool_end", callId: "w1", tool: "repo_write", ok: true, durationMs: 50 }, 9),
      chunkToTraceStep({
        kind: "tool_start",
        callId: "e1",
        tool: "repo_edit",
        argsJson: JSON.stringify({
          path: "src/web/src/lib/trace-adapter.ts",
          old_text: "OLD_BODY_SNIPPET",
          new_text: "NEW_BODY_SNIPPET",
        }),
        summary: "repo_edit",
      }, 10),
      chunkToTraceStep({ kind: "tool_end", callId: "e1", tool: "repo_edit", ok: false, errorText: "未匹配到原文", durationMs: 18 }, 11),
      chunkToTraceStep({ kind: "finished", status: "done", text: "完成" }, 12),
    ];

    const vm = reduceTraceSteps(steps, { isLive: false });
    const { rows } = buildTraceDisplayRows(vm.segments);
    expect(rows).toHaveLength(3);
    expect(rows[0]!.kind).toBe("read_group");
    if (rows[0]!.kind === "read_group") {
      expect(rows[0]!.calls.map((c) => c.toolName)).toEqual(["repo_list", "repo_read", "repo_search"]);
    }
    expect(rows[1]!.kind).toBe("tool");
    if (rows[1]!.kind === "tool") {
      expect(formatToolCompactArgs(rows[1]!.call)).toBe("src/web/src/components/NewFile.tsx");
    }

    const html = renderToStaticMarkup(
      <AgentTraceTimeline steps={steps} isLive={false} actorName="研发工程师" />,
    );
    expect(html).toContain("查阅 ");
    expect(html).toContain(">3<");
    expect(html).toContain("format.ts");
    expect(html).toContain("RoleCapabilities");
    expect(html).toContain("写入");
    expect(html).toContain("src/web/src/components/NewFile.tsx");
    expect(html).toContain("已更新");
    expect(html).toContain("编辑");
    expect(html).toContain("src/web/src/lib/trace-adapter.ts");
    expect(html).toContain("失败");
    // 紧凑行不应泄露 repo_write 的大段 content
    expect(html).not.toContain('class="min-w-0 flex-1 truncate font-mono text-muted-foreground">SUPER_SECRET');

    // 同一挂载实例跨空等待 -> repo read_group -> repo_write -> 报错 -> 完成 无 Hook 异常
    const harness = createStatefulHookHarness(AgentTraceTimeline);
    const s0 = harness.render({ steps: [], isLive: true, actorName: "研发工程师" });
    const s1 = harness.render({ steps: steps.slice(0, 7), isLive: true, actorName: "研发工程师" });
    const s2 = harness.render({ steps: steps.slice(0, 11), isLive: true, actorName: "研发工程师" });
    const s3 = harness.render({ steps, isLive: false, actorName: "研发工程师" });
    const s4 = harness.render({ steps: [], isLive: false, actorName: "研发工程师" });
    expect(s1.hookCount).toBe(s0.hookCount);
    expect(s2.hookCount).toBe(s0.hookCount);
    expect(s3.hookCount).toBe(s0.hookCount);
    expect(s4.hookCount).toBe(s0.hookCount);
  });
});
