import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunSqliteDB, MemoryAlarmHost, MemoryBlobStore } from "@pipa/platform/bun";
import {
  ActionGateService,
  AlarmMultiplexer,
  applyCoreMigrations,
  threeWayMerge,
  UnifiedBlackboard,
  WorkspaceService,
} from "@pipa/core";
import {
  createScriptedTestModels,
  FAKE_MODEL_REF,
  MemoryStorage,
  PipaFocusRuntime,
} from "@pipa/runtime";
import { EdgeRegistryHost, LocalEdgeExecutor, VaultSyncEngine } from "../src/index.ts";

describe("Milestone 2: Obsidian VaultSync 三方合并 + pipa-edge 隧道安全边界", () => {
  test("VaultSync 双向同步：拉取 + 自定义 YAML 保留 + 无重叠三方合并 + 重叠冲突零丢数据 + > [!pipa] 批注唤醒", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pipa-vaultsync-"));
    try {
      const db = new BunSqliteDB(":memory:");
      await applyCoreMigrations(db);

      const annotationEvents: Array<{ uri: string; humanAnnotation: boolean }> = [];
      const bb = new UnifiedBlackboard(db, {
        onEvent: (evt) => {
          if (evt.payload.humanAnnotation) {
            annotationEvents.push({
              uri: String(evt.payload.uri),
              humanAnnotation: Boolean(evt.payload.humanAnnotation),
            });
          }
        },
      });

      // 云端写入初始项目宪章
      await bb.write({
        uri: "bb://plans/tokyo.md",
        title: "东京行程",
        body: "# 东京行程\n\n第一行：机票待定\n第二行：酒店新宿\n第三行：预算 10000",
        tags: ["travel"],
        updatedBy: "focus:lead",
      });
      // scratch 条目不应同步进 Obsidian
      await bb.write({
        uri: "bb://scratch/spill-abc.txt",
        body: "temp spill",
        updatedBy: "system",
      });

      let fakeNow = 1797000000000;
      const sync = new VaultSyncEngine({
        vaultRoot: dir,
        now: () => fakeNow,
        remote: {
          delta: (seq, limit) => bb.delta(seq, limit),
          get: async (uri) => (await bb.read(uri))?.entry ?? null,
          put: (input) => bb.write(input, "obsidian"),
        },
      });

      // 1. 首次下拉：生成本地 Markdown，scratch 跳过
      const r1 = await sync.syncOnce();
      expect(r1.pulled).toEqual(["bb://plans/tokyo.md"]);
      expect(await Bun.file(join(dir, "scratch/spill-abc.txt")).exists()).toBe(false);

      const localPath = join(dir, "plans/tokyo.md");
      const raw1 = await Bun.file(localPath).text();
      expect(raw1).toContain("_pipa_rev: 1");

      // 2. 人在 Obsidian 加了自定义 YAML + 修改第一行 + 写 > [!pipa] 批注，同时云端改了第三行（互不重叠 -> 无损三方合并！）
      const editedLocal = raw1
        .replace("tags: [\"travel\"]", "tags: [\"travel\"]\nobsidian_custom: keep_me")
        .replace("第一行：机票待定", "第一行：已选 ANA NH962\n> [!pipa] 请帮我查 NH962 的值机柜台");
      await Bun.write(localPath, editedLocal);

      await bb.write({
        uri: "bb://plans/tokyo.md",
        body: "# 东京行程\n\n第一行：机票待定\n第二行：酒店新宿\n第三行：预算 12000",
        tags: ["travel"],
        expectedRev: 1,
        updatedBy: "focus:lead",
      });

      const r2 = await sync.syncOnce();
      expect(r2.autoMerged).toEqual(["bb://plans/tokyo.md"]);
      expect(r2.annotations).toHaveLength(1);
      expect(r2.annotations[0]?.notes[0]).toContain("[!pipa]");
      expect(annotationEvents).toEqual([{ uri: "bb://plans/tokyo.md", humanAnnotation: true }]);

      // 验证合并后既保留了本地的 NH962、又保留了云端的预算 12000、又保留了用户的 obsidian_custom frontmatter！
      const mergedRemote = await bb.read("bb://plans/tokyo.md");
      expect(mergedRemote?.entry.body).toContain("已选 ANA NH962");
      expect(mergedRemote?.entry.body).toContain("预算 12000");
      const mergedLocalRaw = await Bun.file(localPath).text();
      expect(mergedLocalRaw).toContain("obsidian_custom: keep_me");

      // 3. 重叠冲突：两边同时改第二行 -> 原文件保留云端，本地版另存 .conflict-<ts>.md，零数据丢失！
      await Bun.write(localPath, mergedLocalRaw.replace("第二行：酒店新宿", "第二行：本地改成银座"));
      await bb.write({
        uri: "bb://plans/tokyo.md",
        body: mergedRemote!.entry.body.replace("第二行：酒店新宿", "第二行：云端改成涩谷"),
        tags: ["travel"],
        expectedRev: mergedRemote!.entry.rev,
        updatedBy: "focus:lead",
      });

      fakeNow = 1797000099999;
      const r3 = await sync.syncOnce();
      expect(r3.conflicts).toHaveLength(1);
      expect(r3.conflicts[0]?.conflictPath).toBe("plans/tokyo.conflict-1797000099999.md");
      expect(await Bun.file(localPath).text()).toContain("云端改成涩谷");
      expect(await Bun.file(join(dir, r3.conflicts[0]!.conflictPath)).text()).toContain("本地改成银座");

      sync.close();
      db.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("VaultSync 零丢数据回归：首次同步同名碰撞保留本地原稿 + 超过 200 篇分页完整拉取不漏页", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pipa-vaultsync-p0-"));
    try {
      const db = new BunSqliteDB(":memory:");
      await applyCoreMigrations(db);
      const bb = new UnifiedBlackboard(db);

      // 1. 准备首次同步同名碰撞：本地已有原稿，远端有同路径不同正文，双方无共同基线
      await Bun.write(
        join(dir, "notes/shared-draft.md"),
        "# 本地未同步原稿\n\n这是用户珍贵的原始草稿，绝不能被首次同步覆盖。",
      );
      await bb.write({
        uri: "bb://notes/shared-draft.md",
        title: "远端同名笔记",
        body: "# 远端同名笔记\n\n这是云端版本。",
        updatedBy: "focus:lead",
      });

      // 2. 再写入 205 篇笔记（总计 206 篇 > 单页 200 限制），验证分页全部拉齐且游标精确
      for (let i = 1; i <= 205; i++) {
        await bb.write({
          uri: `bb://bulk/note-${String(i).padStart(3, "0")}.md`,
          title: `批量笔记 ${i}`,
          body: `# 批量笔记 ${i}\n\n内容 ${i}`,
          updatedBy: "focus:lead",
        });
      }

      const sync = new VaultSyncEngine({
        vaultRoot: dir,
        now: () => 1797111111111,
        remote: {
          delta: (seq, limit) => bb.delta(seq, limit),
          get: async (uri) => (await bb.read(uri))?.entry ?? null,
          put: (input) => bb.write(input, "obsidian"),
        },
      });

      const report = await sync.syncOnce();

      // 首次同名碰撞必须产生冲突副本并保留本地原稿
      expect(report.conflicts).toHaveLength(1);
      expect(report.conflicts[0]).toEqual({
        uri: "bb://notes/shared-draft.md",
        conflictPath: "notes/shared-draft.conflict-1797111111111.md",
      });
      expect(await Bun.file(join(dir, "notes/shared-draft.md")).text()).toContain("这是云端版本");
      expect(
        await Bun.file(join(dir, "notes/shared-draft.conflict-1797111111111.md")).text(),
      ).toContain("这是用户珍贵的原始草稿");

      // 205 篇批量笔记全部落盘，第 201~205 篇绝不漏页
      expect(report.pulled).toHaveLength(205);
      expect(await Bun.file(join(dir, "bulk/note-200.md")).exists()).toBe(true);
      expect(await Bun.file(join(dir, "bulk/note-201.md")).exists()).toBe(true);
      expect(await Bun.file(join(dir, "bulk/note-205.md")).text()).toContain("内容 205");
      expect(sync.getLastBbSeq()).toBe(206);

      // 第二轮无新增时幂等为 0 变更
      const report2 = await sync.syncOnce();
      expect(report2.pulled).toHaveLength(0);
      expect(report2.pushed).toHaveLength(0);
      expect(report2.conflicts).toHaveLength(0);

      sync.close();
      db.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("threeWayMerge 纯函数：互不重叠自动合并，重叠返回 conflict", () => {
    const ok = threeWayMerge("a\nb\nc", "A\nb\nc", "a\nb\nC");
    expect(ok).toEqual({ ok: true, merged: "A\nb\nC", autoMerged: true });
    const bad = threeWayMerge("a\nb\nc", "a\nB1\nc", "a\nB2\nc");
    expect(bad).toEqual({ ok: false, conflict: true });
  });

  test("pipa-edge：realpath 堵死符号链接逃逸 + 默认禁 shell + 离线降级与上线自动唤醒 + Focus edge_exec 工具闭环", async () => {
    const root = await mkdtemp(join(tmpdir(), "pipa-edge-"));
    const allowedDir = join(root, "workspace");
    const secretDir = join(root, "outside-secret");
    try {
      await Bun.write(join(allowedDir, "README.md"), "# Local Repo\nHello from MacBook");
      await Bun.write(join(secretDir, "id_rsa"), "SUPER_SECRET_PRIVATE_KEY");
      // 在白名单目录内放置指向目录外的符号链接，检验 realpath 防逃逸！
      await symlink(join(secretDir, "id_rsa"), join(allowedDir, "escape-link"));

      const execReadOnly = new LocalEdgeExecutor({
        allowedRoots: [allowedDir],
        shellEnabled: false,
      });

      // 1. 合法读取放行
      const okRead = await execReadOnly.execute({
        type: "edge.rpc",
        callId: "c1",
        projectId: "p1",
        method: "fs.read",
        params: { path: join(allowedDir, "README.md") },
        timeoutMs: 5000,
      });
      expect(okRead.ok).toBe(true);
      expect(okRead.output).toContain("Hello from MacBook");

      // 2. 符号链接逃逸被 realpath 物理拦截
      const escapeRead = await execReadOnly.execute({
        type: "edge.rpc",
        callId: "c2",
        projectId: "p1",
        method: "fs.read",
        params: { path: join(allowedDir, "escape-link") },
        timeoutMs: 5000,
      });
      expect(escapeRead.ok).toBe(false);
      expect(escapeRead.error).toContain("白名单拦截");

      // 3. 默认禁用 shell.exec
      const deniedShell = await execReadOnly.execute({
        type: "edge.rpc",
        callId: "c3",
        projectId: "p1",
        method: "shell.exec",
        params: { cmd: "echo hi" },
        timeoutMs: 5000,
      });
      expect(deniedShell.ok).toBe(false);
      expect(deniedShell.error).toContain("未启用 shell.exec");

      // 4. 离线优雅降级 -> 重新上线触发 edge.online 通知 -> Focus 经 edge_exec 成功读本地仓库
      const wokenProjects: Array<{ nodeId: string; projects: string[] }> = [];
      const edgeHost = new EdgeRegistryHost({
        onNodeOnline: (nodeId, projects) => {
          wokenProjects.push({ nodeId, projects });
        },
      });

      const db = new BunSqliteDB(":memory:");
      await applyCoreMigrations(db);
      const bb = new UnifiedBlackboard(db);
      const workspace = new WorkspaceService(db, bb);
      await workspace.createProject({ id: "repo-proj", slug: "repo-proj", title: "本地仓库" });

      const models = createScriptedTestModels((ctx) => {
        const last = [...ctx.messages].reverse().find((m) => m.role !== "system");
        if (last?.role === "user") {
          return {
            toolCalls: [
              {
                id: "e1",
                name: "edge_exec",
                arguments: {
                  node_id: "macbook",
                  method: "fs.read",
                  params: { path: join(allowedDir, "README.md") },
                },
              },
            ],
          };
        }
        const resText =
          last?.role === "toolResult"
            ? last.content
                .filter((c): c is { type: "text"; text: string } => c.type === "text")
                .map((c) => c.text)
                .join("")
            : "";
        return { text: `EDGE_RESULT:${resText}` };
      });

      const rt = await PipaFocusRuntime.open({
        projectId: "repo-proj",
        target: "project:repo-proj",
        storage: new MemoryStorage(),
        models,
        defaultModel: FAKE_MODEL_REF,
        bb,
        workspace,
        schedules: new AlarmMultiplexer({
          target: "project:repo-proj",
          db,
          alarmHost: new MemoryAlarmHost(),
          onFire: async () => {},
        }),
        gates: new ActionGateService(db),
        blobs: new MemoryBlobStore(),
        sandbox: {
          async runScript() {
            return { ok: true, output: {} };
          },
          async execContainer() {
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
        edge: edgeHost,
        messaging: {
          async dispatchToTarget() {},
          async pushNotify() {},
        },
      });

      await rt.ensureRootFocus({
        kind: "project_lead",
        projectId: "repo-proj",
        objective: "读取本地仓库",
        mountUris: [],
        allowedTools: [],
        maxCostUsd: 2,
      });

      // 设备尚未连接：优雅返回 edge_offline 并排队等待上线通知
      const offRes = await rt.enqueue({
        idempotencyKey: "edge-off",
        text: "读一下本地 README",
        wait: true,
      });
      expect(offRes.answerText).toContain("edge_offline");

      // MacBook 上线注册 -> 立即触发等待中的 repo-proj 通知
      await edgeHost.connect("macbook", execReadOnly);
      expect(wokenProjects).toEqual([{ nodeId: "macbook", projects: ["repo-proj"] }]);

      // 再次调用 edge_exec -> 成功读回本地 README
      const onRes = await rt.enqueue({
        idempotencyKey: "edge-on",
        text: "设备已上线，再读一下本地 README",
        wait: true,
      });
      expect(onRes.answerText).toContain("Hello from MacBook");

      await rt.close();
      db.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
