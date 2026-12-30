// PiPa v3 Phase 3 集成验收：单机 Bun 静态托管 Web SPA（含路径穿越/符号链接安全边界）+ 3 页工作台 RPC 全闭环 + 数据主权导出
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createBunDaemonServer, type DaemonWsData } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

describe("PiPa v3 Phase 3：单机托管 3 页 Web SPA、静态安全边界与首期完整周期汇报锁版闭环", () => {
  test("托管 web-dist/ 静态产物 + 堵死路径越界/符号链接逃逸 + 完整 3 页 RPC 闭环与导出", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "pipa-v3-web-"));
    const staticDir = join(tmp, "web-dist");
    const secretFile = join(tmp, "outside-secret.txt");
    await writeFile(secretFile, "TOP_SECRET_DO_NOT_SERVE");

    // 若真实构建产物存在则验证真实 web-dist，同时在临时静态目录中验证符号链接逃逸拦截
    const builtDist = resolve(import.meta.dir, "../../../web-dist");
    const builtIndexExists = await Bun.file(join(builtDist, "index.html")).exists();

    const orch = await PipaLocalOrchestrator.open({ dbPath: join(tmp, "pipa.sqlite") });
    const token = "web-v3-token";

    try {
      // 1. 验证符号链接逃逸防护
      await Bun.write(join(staticDir, "index.html"), "<!doctype html><title>PiPa v3 SPA</title>");
      await symlink(secretFile, join(staticDir, "leak.txt"));

      const secDaemon = createBunDaemonServer(orch, { masterSecret: token, staticDir });
      const secSrv = Bun.serve<DaemonWsData>({
        hostname: "127.0.0.1",
        port: 0,
        fetch: secDaemon.fetch,
        websocket: secDaemon.websocket,
      });

      try {
        const homeRes = await fetch(`http://127.0.0.1:${secSrv.port}/`);
        expect(homeRes.status).toBe(200);
        expect(await homeRes.text()).toContain("PiPa v3 SPA");

        // 符号链接与路径穿越均不可泄露外部文件（仅回退 SPA 入口或 404，绝不包含外部密钥内容）
        const symRes = await fetch(`http://127.0.0.1:${secSrv.port}/leak.txt`);
        expect(await symRes.text()).not.toContain("TOP_SECRET_DO_NOT_SERVE");

        const travRes = await fetch(`http://127.0.0.1:${secSrv.port}/%2e%2e/outside-secret.txt`);
        expect(await travRes.text()).not.toContain("TOP_SECRET_DO_NOT_SERVE");
      } finally {
        secSrv.stop(true);
      }

      // 2. 启动托管真实构建产物（如已构建）的完整服务，跑通 3 页工作台首期完整周期汇报审阅锁版流程
      const daemon = createBunDaemonServer(orch, {
        masterSecret: token,
        staticDir: builtIndexExists ? builtDist : staticDir,
      });
      const srv = Bun.serve<DaemonWsData>({
        hostname: "127.0.0.1",
        port: 0,
        fetch: daemon.fetch,
        websocket: daemon.websocket,
      });

      const base = `http://127.0.0.1:${srv.port}`;
      const rpc = async <T>(method: string, params?: Record<string, unknown>, mutate = false) => {
        const res = await fetch(`${base}/rpc`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            id: `w-${Date.now()}-${Math.random()}`,
            method,
            params,
            clientMutationId: mutate ? `m-${method}-${Date.now()}-${Math.random()}` : undefined,
          }),
        });
        const json = (await res.json()) as { ok: boolean; result?: T; error?: { code: string; message: string } };
        if (!res.ok || !json.ok) {
          throw new Error(`${res.status} ${json.error?.code}: ${json.error?.message}`);
        }
        return json.result as T;
      };

      try {
        if (builtIndexExists) {
          const spaHtml = await (await fetch(`${base}/`)).text();
          expect(spaHtml).toContain("PiPa v3");
        }

        // Projects & Automation：建项目 -> 建任务 -> 记入 2 条执行留档（取消 + 完成）
        const proj = await rpc<{ id: string; charterUri: string }>(
          "projects.create",
          { title: "个人投资研究", slug: "invest-research" },
          true,
        );
        const task = await rpc<{ id: string }>(
          "tasks.create",
          { projectId: proj.id, title: "整理季度宏观纪要", requestText: "汇总宏观数据与风险点" },
          true,
        );
        const outcomeTs = Date.parse("2026-01-06T08:00:00Z");
        await rpc(
          "task_runs.record",
          {
            taskId: task.id,
            projectId: proj.id,
            status: "cancelled",
            requestText: "初版取消",
            summary: "口径不对取消重跑",
            outcomeAt: outcomeTs,
          },
          true,
        );
        await rpc(
          "task_runs.record",
          {
            taskId: task.id,
            projectId: proj.id,
            status: "done",
            requestText: "正式版宏观纪要",
            summary: "完成宏观纪要（待复核）",
            artifactUris: [proj.charterUri],
            outcomeAt: outcomeTs,
          },
          true,
        );

        // 生成首期双周包并送审 -> Now 页可见待审汇报
        await rpc("cadences.presets.install", { presetId: "cascade" }, true);
        const gen = await rpc<{ report: { id: string; docUri: string; periodKey: string } }>(
          "reports.generate",
          { cadenceId: "cadence-biweekly", refMs: outcomeTs, submitForReview: true },
          true,
        );
        const nowSnap = await rpc<{ pendingReports: Array<{ id: string }> }>("now.snapshot");
        expect(nowSnap.pendingReports.some((r) => r.id === gen.report.id)).toBe(true);

        // Docs 页：划词批注 -> 修订正文 -> 解决批注 -> 确认锁版
        const comment = await rpc<{ id: string }>(
          "docs.comments.add",
          {
            uri: gen.report.docUri,
            anchorQuote: "完成宏观纪要（待复核）",
            body: "请补充风险提示后锁版",
          },
          true,
        );
        const curDoc = await rpc<{ entry: { body: string; rev: number } }>("bb.get", {
          uri: gen.report.docUri,
        });
        await rpc(
          "bb.put",
          {
            uri: gen.report.docUri,
            body: `${curDoc.entry.body}\n## 风险提示\n- 市场波动需控制仓位。\n`,
            expectedRev: curDoc.entry.rev,
            message: "补充风险提示准备锁版",
          },
          true,
        );
        await rpc("docs.comments.resolve", { id: comment.id }, true);
        const approved = await rpc<{ status: string; approvedRev: number }>(
          "reports.approve",
          { reportId: gen.report.id },
          true,
        );
        expect(approved.status).toBe("approved");
        expect(approved.approvedRev).toBeGreaterThanOrEqual(2);

        // 导出数据主权包校验包含锁版报告与项目活简报
        const exportResp = await fetch(`${base}/api/export?format=json`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(exportResp.status).toBe(200);
        const bundle = (await exportResp.json()) as {
          reports: Array<{ id: string; status: string }>;
          docs: Array<{ uri: string }>;
        };
        expect(bundle.reports.some((r) => r.id === gen.report.id && r.status === "approved")).toBe(
          true,
        );
        expect(bundle.docs.some((d) => d.uri === proj.charterUri)).toBe(true);
      } finally {
        srv.stop(true);
      }
    } finally {
      await orch.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
