// PiPa v3.3 Phase 2 离线单元测试（progressive_strict 策略）：
// - OCC version_token (v<rev>-<hash8> / "new") 强校验与并发防双建、VERSION_REQUIRED / VERSION_CONFLICT
// - 双 Worker 并发写冲突 -> 重读合并重试成功；expected_rev 兼容过渡
// - bb_append / bb_patch（唯一命中、PATCH_TARGET_NOT_FOUND / PATCH_AMBIGUOUS / replace_all）
// - 统一收口 writeAgentDoc：活简报人手改段落锁定、readonlyPrefixes、bb_revisions/bb_fts/outbox 不绕过
// - progressive_strict：memory/docs 前缀 frontmatter（name + ≤80 字 description）、4KB 软告警 + 8KB 硬上限、自动落盘排除
// - bb_list(include_preview: true) / bb_read 信任边界信封 + McpBridge 路径全覆盖
import { describe, expect, test } from "bun:test";
import {
  applyTextPatch,
  BB_TRUST_NOTE_LIST,
  BB_TRUST_NOTE_READ,
  formatVersionToken,
  isProgressiveMemoryUri,
  MEMORY_HARD_LIMIT_BYTES,
  MEMORY_SOFT_LIMIT_BYTES,
  parseVersionToken,
  validateProgressiveMemoryWrite,
} from "@pipa/core";
import { createScriptedTestModels, RoleCompiler } from "@pipa/runtime";
import { createBunDaemonApp } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

const SECRET = "v33-phase2-secret";

describe("PiPa v3.3 Phase 2: bb:// OCC + 渐进式记忆与信任边界", () => {
  test("version_token 格式、parseVersionToken、progressive_strict 前缀范围与 patch 纯函数边界", () => {
    const token = formatVersionToken(3, "a1b2c3d4e5f67890");
    expect(token).toBe("v3-a1b2c3d4");
    expect(parseVersionToken("new")).toEqual({ kind: "new" });
    expect(parseVersionToken(token)).toEqual({
      kind: "version",
      rev: 3,
      hashPrefix: "a1b2c3d4",
    });
    expect(() => parseVersionToken("bad-token")).toThrow("INVALID_VERSION_TOKEN");
    expect(() => parseVersionToken("v0-a1b2c3d4")).toThrow("INVALID_VERSION_TOKEN");

    // 校验范围：仅覆盖 bb://memory/ 与 bb://projects/*/docs/
    expect(isProgressiveMemoryUri("bb://memory/prefs.md")).toBe(true);
    expect(isProgressiveMemoryUri("bb://projects/alpha/docs/architecture.md")).toBe(true);
    expect(isProgressiveMemoryUri("bb://inbox/github-abc.md")).toBe(false);
    expect(isProgressiveMemoryUri("bb://spill/blob-1.txt")).toBe(false);
    expect(isProgressiveMemoryUri("bb://projects/alpha/tasks/t1.md")).toBe(false);
    expect(isProgressiveMemoryUri("bb://projects/alpha/charter.md")).toBe(false);
    expect(isProgressiveMemoryUri("bb://reports/2026-biweekly.md")).toBe(false);

    // 新建 memory 文档 frontmatter 校验
    expect(() =>
      validateProgressiveMemoryWrite({
        uri: "bb://memory/no-fm.md",
        body: "# 缺少 frontmatter\n正文",
        isNew: true,
      }),
    ).toThrow("MEMORY_FRONTMATTER_INVALID");

    expect(() =>
      validateProgressiveMemoryWrite({
        uri: "bb://memory/long-desc.md",
        body: `---\nname: test\ndescription: ${"字".repeat(81)}\n---\n正文`,
        isNew: true,
      }),
    ).toThrow("MEMORY_FRONTMATTER_INVALID");

    // 4KB 软告警 + 8KB 硬上限
    const fm = "---\nname: sized\ndescription: 当需要核对体积阈值时阅读\n---\n";
    const softBody = fm + "a".repeat(MEMORY_SOFT_LIMIT_BYTES + 100);
    const softRes = validateProgressiveMemoryWrite({
      uri: "bb://memory/soft.md",
      body: softBody,
      isNew: true,
    });
    expect(softRes.warnings.length).toBe(1);
    expect(softRes.warnings[0]).toContain("SIZE_WARNING");

    const hardBody = fm + "a".repeat(MEMORY_HARD_LIMIT_BYTES + 100);
    expect(() =>
      validateProgressiveMemoryWrite({
        uri: "bb://memory/hard.md",
        body: hardBody,
        isNew: true,
      }),
    ).toThrow("MEMORY_SIZE_EXCEEDED");

    // 非记忆前缀不拦截（保护自动落盘与现有报告）
    expect(
      validateProgressiveMemoryWrite({
        uri: "bb://reports/large.md",
        body: "x".repeat(MEMORY_HARD_LIMIT_BYTES + 500),
        isNew: true,
      }).warnings,
    ).toEqual([]);

    // applyTextPatch 边界
    expect(() => applyTextPatch("hello", "", "x")).toThrow("PATCH_TARGET_EMPTY");
    expect(() => applyTextPatch("hello world", "missing", "x")).toThrow("PATCH_TARGET_NOT_FOUND");
    expect(() => applyTextPatch("dup dup", "dup", "x")).toThrow("PATCH_AMBIGUOUS");
    expect(applyTextPatch("dup dup", "dup", "$&", true)).toBe("$& $&");
    expect(applyTextPatch("a b c", "b", "B")).toBe("a B c");
  });

  test("OCC 并发防双建（new）、hash 前缀冲突、版本回读合并重试与修订/FTS 完整性", async () => {
    const orch = await PipaLocalOrchestrator.open({ dbPath: ":memory:", masterSecret: SECRET });
    try {
      const uri = "bb://memory/shared-note.md";
      const bodyA = "---\nname: shared\ndescription: 多 Worker 并发协作笔记\n---\n- 条目 A";
      const bodyB = "---\nname: shared\ndescription: 多 Worker 并发协作笔记\n---\n- 条目 B";

      // 并发双建：只有一方成功，另一方收到 VERSION_CONFLICT 语义结果且不覆盖
      const [r1, r2] = await Promise.all([
        orch.workspace.writeAgentDoc({ uri, body: bodyA, ifVersion: "new", updatedBy: "worker:a" }),
        orch.workspace.writeAgentDoc({ uri, body: bodyB, ifVersion: "new", updatedBy: "worker:b" }),
      ]);
      const wins = [r1.result, r2.result].filter((r) => r.ok);
      const losses = [r1.result, r2.result].filter((r) => !r.ok);
      expect(wins.length).toBe(1);
      expect(losses.length).toBe(1);
      const winner = wins[0]!;
      const loser = losses[0]!;
      if (!winner.ok || loser.ok) throw new Error("unexpected CAS outcome");

      expect(loser.conflict).toBe(true);
      expect(loser.expectedVersion).toBe("new");
      expect(loser.currentVersion).toBe(winner.entry.versionToken);

      // 篡改 hash 前缀（同 rev 不同 hash8）必须拒绝
      const badToken = `v${winner.entry.rev}-00000000`;
      const badRes = await orch.workspace.writeAgentDoc({
        uri,
        body: `${winner.entry.body}\n- 误覆盖`,
        ifVersion: badToken,
        updatedBy: "worker:bad",
      });
      expect(badRes.result.ok).toBe(false);

      // 并发冲突后重读合并重试成功
      const latest = (await orch.bb.read(uri))!.entry;
      const merged = await orch.workspace.appendAgentDoc({
        uri,
        content: "- 合并后的条目 C",
        ifVersion: latest.versionToken,
        updatedBy: "worker:b",
      });
      expect(merged.result.ok).toBe(true);
      if (!merged.result.ok) throw new Error("merge failed");
      expect(merged.result.entry.rev).toBe(2);

      // 局部替换成功 + FTS/修订留档正常
      const patched = await orch.workspace.patchAgentDoc({
        uri,
        oldText: "合并后的条目 C",
        newText: "合并后的条目 C（已核实）",
        ifVersion: merged.result.entry.versionToken,
        updatedBy: "worker:a",
      });
      expect(patched.result.ok).toBe(true);
      const revs = await orch.bb.listRevisions(uri);
      expect(revs.length).toBe(3);
      const hits = await orch.bb.search({ query: "已核实" });
      expect(hits.some((h) => h.uri === uri)).toBe(true);

      // 活简报人工锁定段落保护 + 只读前缀对 bb_append / bb_patch 同样生效
      await orch.workspace.updateProjectCharter({
        projectId: "personal-ops",
        body: "# Personal Ops\n\n## 已确认决定\n<!-- human-locked -->\n- 人类铁律\n\n## 讨论建议\n- 旧建议\n",
        actor: "human",
      });
      const charterUri = "bb://projects/personal-ops/charter.md";
      const charter = (await orch.bb.read(charterUri))!.entry;
      const patchCharter = await orch.workspace.patchAgentDoc({
        uri: charterUri,
        oldText: "人类铁律",
        newText: "被Agent篡改",
        ifVersion: charter.versionToken,
        updatedBy: "worker:x",
      });
      expect(patchCharter.result.ok).toBe(true);
      const afterCharter = (await orch.bb.read(charterUri))!.entry;
      expect(afterCharter.body).toContain("人类铁律");
      expect(afterCharter.body).not.toContain("被Agent篡改");

      await expect(
        orch.workspace.appendAgentDoc({
          uri: "bb://profile/policies.yaml",
          content: "evil: true",
          ifVersion: "new",
          updatedBy: "worker:x",
        }),
      ).rejects.toThrow("FORBIDDEN_AGENT_WRITE");
      await expect(
        orch.workspace.patchAgentDoc({
          uri: "bb://plans/secret.md",
          oldText: "a",
          newText: "b",
          ifVersion: "v1-12345678",
          updatedBy: "worker:x",
        }, "project:personal-ops", ["bb://plans/"]),
      ).rejects.toThrow("FORBIDDEN_AGENT_WRITE");
    } finally {
      await orch.close();
    }
  });

  test("pi-durable 工具路径：bb_list(include_preview) + 信任边界 + VERSION_REQUIRED + 拒旧 expected_rev", async () => {
    const toolReplies: Array<{ name: string; text: string; isError: boolean }> = [];
    const steps = [
      { id: "s1", name: "bb_write", arguments: { uri: "bb://scratch/no-ver.md", body: "缺少版本" } },
      { id: "s2", name: "bb_write", arguments: { uri: "bb://memory/guide.md", body: "---\nname: guide\ndescription: 当需要查阅部署流程时阅读\n---\n# 部署指南\n先灰度。" , if_version: "new" } },
      { id: "s3", name: "bb_write", arguments: { uri: "bb://scratch/compat.md", body: "旧参数应拒", expected_rev: 0 } },
      { id: "s4", name: "bb_list", arguments: { prefix: "bb://memory/", include_preview: true } },
      { id: "s5", name: "bb_read", arguments: { uri: "bb://memory/guide.md" } },
    ];
    let idx = 0;

    const models = createScriptedTestModels((req) => {
      const last = req.messages[req.messages.length - 1] as {
        role?: string;
        toolName?: string;
        content?: Array<{ text?: string }>;
        isError?: boolean;
      };
      if (last?.role === "toolResult") {
        toolReplies.push({
          name: last.toolName ?? "",
          text: last.content?.map((c) => c.text ?? "").join("") ?? "",
          isError: Boolean(last.isError),
        });
      }
      if (idx < steps.length) {
        const next = steps[idx++]!;
        return { toolCalls: [next] };
      }
      return { text: "ok" };
    });

    const orch = await PipaLocalOrchestrator.open({
      dbPath: ":memory:",
      masterSecret: SECRET,
      modelsForProject: () => models,
    });
    const app = createBunDaemonApp(orch, { masterSecret: SECRET });
    try {
      const res = await app.request("/rpc", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
        body: JSON.stringify({
          id: "p2-pi",
          method: "concierge.send",
          params: { projectId: "personal-ops", text: "执行 Phase 2 检查", wait: true },
        }),
      });
      expect(res.status).toBe(200);

      expect(toolReplies[0]?.isError).toBe(true);
      expect(toolReplies[0]?.text).toContain("VERSION_REQUIRED");

      expect(toolReplies[1]?.isError).toBe(false);
      const created = JSON.parse(toolReplies[1]!.text);
      expect(created.version_token).toMatch(/^v1-[a-f0-9]{8}$/);

      expect(toolReplies[2]?.isError).toBe(true);
      expect(toolReplies[2]?.text).toMatch(/VERSION_REQUIRED|unknown field/i);

      const listObj = JSON.parse(toolReplies[3]!.text);
      expect(listObj.trust_note).toBe(BB_TRUST_NOTE_LIST);
      expect(listObj.entries[0].frontmatter).toEqual({
        name: "guide",
        description: "当需要查阅部署流程时阅读",
      });
      expect(listObj.entries[0].preview).toBe("当需要查阅部署流程时阅读");
      expect(listObj.entries[0].byte_size).toBeGreaterThan(0);

      expect(toolReplies[4]?.text).toContain(BB_TRUST_NOTE_READ);
      expect(toolReplies[4]?.text).toContain(`version_token: ${created.version_token}`);
    } finally {
      await orch.close();
    }
  });

  test("McpBridge 路径：bb_list / bb_read / bb_write / bb_append / bb_patch + OCC 与渐进记忆红线", async () => {
    const orch = await PipaLocalOrchestrator.open({ dbPath: ":memory:", masterSecret: SECRET });
    try {
      const task = await orch.workspace.createTask({
        projectId: "personal-ops",
        title: "Bridge OCC 测试",
        roleId: "writer",
      });
      const run = await orch.taskRuns.startRun({
        taskId: task.id,
        projectId: "personal-ops",
        roleId: "writer",
        requestText: "Bridge OCC",
      });
      const compiled = await new RoleCompiler(orch).compile("writer", "personal-ops");
      expect(compiled.builtinTools).toEqual(
        expect.arrayContaining(["bb_read", "bb_list", "bb_write", "bb_append", "bb_patch"]),
      );

      const lease = orch.bridge.open(
        {
          runId: run.id,
          taskId: task.id,
          projectId: "personal-ops",
          role: compiled,
          inputText: "Bridge OCC",
          idempotencyKey: "bridge-occ",
          maxDurationMs: 10_000,
          maxCostUsd: 1,
        },
        new AbortController().signal,
        () => {},
      );
      const callTool = async (id: string, name: string, args: Record<string, unknown>) => {
        const res = (await lease.request(lease.token, {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name, arguments: args },
        })) as { result: { isError: boolean; content: Array<{ text: string }> } };
        return res.result;
      };

      try {
        const noVer = await callTool("1", "bb_write", { uri: "bb://projects/personal-ops/docs/a.md", body: "x" });
        expect(noVer.isError).toBe(true);
        expect(noVer.content[0]!.text).toContain("VERSION_REQUIRED");

        const noFm = await callTool("2", "bb_write", {
          uri: "bb://projects/personal-ops/docs/a.md",
          body: "# 没有 frontmatter",
          if_version: "new",
        });
        expect(noFm.isError).toBe(true);
        expect(noFm.content[0]!.text).toContain("MEMORY_FRONTMATTER_INVALID");

        const okCreate = await callTool("3", "bb_write", {
          uri: "bb://projects/personal-ops/docs/a.md",
          body: "---\nname: alpha-doc\ndescription: 当检查 Bridge OCC 时阅读\n---\nline1",
          if_version: "new",
        });
        expect(okCreate.isError).toBe(false);
        const token1 = JSON.parse(okCreate.content[0]!.text).version_token as string;

        const okAppend = await callTool("4", "bb_append", {
          uri: "bb://projects/personal-ops/docs/a.md",
          content: "line2",
          if_version: token1,
        });
        expect(okAppend.isError).toBe(false);
        const token2 = JSON.parse(okAppend.content[0]!.text).version_token as string;

        // 过期版本冲突返回结构化 VERSION_CONFLICT（含 latest_body_preview）
        const stalePatch = await callTool("5", "bb_patch", {
          uri: "bb://projects/personal-ops/docs/a.md",
          old_text: "line2",
          new_text: "LINE2",
          if_version: token1,
        });
        expect(stalePatch.isError).toBe(true);
        const conflict = JSON.parse(stalePatch.content[0]!.text);
        expect(conflict.code).toBe("VERSION_CONFLICT");
        expect(conflict.current_version).toBe(token2);
        expect(conflict.latest_body_preview).toContain("line2");

        const okPatch = await callTool("6", "bb_patch", {
          uri: "bb://projects/personal-ops/docs/a.md",
          old_text: "line2",
          new_text: "LINE2",
          if_version: token2,
        });
        expect(okPatch.isError).toBe(false);

        const listRes = await callTool("7", "bb_list", {
          prefix: "bb://projects/personal-ops/docs/",
          include_preview: true,
        });
        expect(listRes.isError).toBe(false);
        const listData = JSON.parse(listRes.content[0]!.text);
        expect(listData.trust_note).toBe(BB_TRUST_NOTE_LIST);
        expect(listData.entries[0].frontmatter.name).toBe("alpha-doc");

        const readRes = await callTool("8", "bb_read", {
          uri: "bb://projects/personal-ops/docs/a.md",
        });
        expect(readRes.isError).toBe(false);
        expect(readRes.content[0]!.text).toContain(BB_TRUST_NOTE_READ);
        expect(readRes.content[0]!.text).toContain("LINE2");
      } finally {
        lease.close();
      }
    } finally {
      await orch.close();
    }
  });
});
