import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunSandboxHost, BunSqliteDB, MemoryAlarmHost, MemoryBlobStore } from "@pipa/platform/bun";
import {
  ActionGateService,
  AlarmMultiplexer,
  AllowlistedSecretProxy,
  applyCoreMigrations,
  UnifiedBlackboard,
  UrlWatchService,
  WorkspaceService,
} from "@pipa/core";
import {
  createScriptedTestModels,
  FAKE_MODEL_REF,
  MemoryStorage,
  PipaFocusRuntime,
} from "../src/index.ts";

async function waitForPendingGates(gates: ActionGateService, expected: number) {
  let pending = await gates.listPending();
  for (let i = 0; i < 60 && pending.length < expected; i++) {
    await Bun.sleep(20);
    pending = await gates.listPending();
  }
  return pending;
}

describe("P0-3 工具层安全边界：http_request SSRF/重定向 & sandbox_exec 分级审批与降级可见性", () => {
  test("http_request 拦截回环/云元数据/私网/外网 302 跳内网与跨站凭据泄露，复用 UrlWatchService 白名单", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const bb = new UnifiedBlackboard(db);
    const workspace = new WorkspaceService(db, bb);
    await workspace.createProject({ id: "p-ssrf", slug: "p-ssrf", title: "SSRF 测试" });

    const seenUrls: string[] = [];
    const fakeFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      seenUrls.push(url);
      if (url === "https://public.trusted.example/redirect-internal") {
        return new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data" },
        });
      }
      if (url === "https://public.trusted.example/redirect-evil-secret") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://other.trusted.example/steal" },
        });
      }
      if (url === "https://public.trusted.example/redirect-ok") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://other.trusted.example/done" },
        });
      }
      return new Response("public-ok", { status: 200 });
    }) as unknown as typeof fetch;

    const urlWatches = new UrlWatchService(db, {
      allowedHosts: ["*.trusted.example"],
      dnsLookup: async (host) => (host === "rebind.trusted.example" ? ["127.0.0.1"] : ["93.184.216.34"]),
      fetchImpl: fakeFetch,
    });
    const secrets = new AllowlistedSecretProxy([
      {
        alias: "only_public",
        allowedDomains: ["public.trusted.example"],
        headerName: "Authorization",
        headerPrefix: "Bearer ",
        secret: "top-secret-token",
      },
    ]);
    const gates = new ActionGateService(db);

    const toolOutputs: Record<string, { text: string; isError: boolean }> = {};
    const models = createScriptedTestModels((ctx) => {
      const results = ctx.messages.filter((m) => m.role === "toolResult");
      if (results.length === 0) {
        return {
          toolCalls: [
            { id: "loopback", name: "http_request", arguments: { url: "http://127.0.0.1:7420/rpc" } },
            { id: "metadata", name: "http_request", arguments: { url: "http://169.254.169.254/latest/meta-data" } },
            { id: "private", name: "http_request", arguments: { url: "http://10.0.0.1/admin" } },
            { id: "rebind", name: "http_request", arguments: { url: "https://rebind.trusted.example/x" } },
            { id: "not-allowed", name: "http_request", arguments: { url: "https://unlisted.example/x" } },
            { id: "redir-ssrf", name: "http_request", arguments: { url: "https://public.trusted.example/redirect-internal" } },
            {
              id: "redir-secret",
              name: "http_request",
              arguments: { url: "https://public.trusted.example/redirect-evil-secret", secret_alias: "only_public" },
            },
            { id: "post-ssrf", name: "http_request", arguments: { url: "http://127.0.0.1/mutate", method: "POST" } },
            { id: "redir-ok", name: "http_request", arguments: { url: "https://public.trusted.example/redirect-ok" } },
          ],
        };
      }
      for (const r of results) {
        const tr = r as { toolCallId?: string; isError?: boolean; content?: Array<{ text?: string }> };
        if (tr.toolCallId) {
          toolOutputs[tr.toolCallId] = {
            text: tr.content?.map((c) => c.text ?? "").join("\n") ?? "",
            isError: Boolean(tr.isError),
          };
        }
      }
      return { text: "SSRF 校验完成" };
    });

    const rt = await PipaFocusRuntime.open({
      projectId: "p-ssrf",
      target: "project:p-ssrf",
      storage: new MemoryStorage(),
      models,
      defaultModel: FAKE_MODEL_REF,
      bb,
      workspace,
      urlWatches,
      schedules: new AlarmMultiplexer({
        target: "project:p-ssrf",
        db,
        alarmHost: new MemoryAlarmHost(),
        onFire: async () => {},
      }),
      gates,
      blobs: new MemoryBlobStore(),
      sandbox: {
        async runScript() {
          return { ok: true, output: {} };
        },
        async execContainer() {
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      secrets,
      fetchImpl: fakeFetch,
      messaging: {
        async dispatchToTarget() {},
        async pushNotify() {},
      },
    });

    try {
      await rt.ensureRootFocus({
        kind: "project_lead",
        projectId: "p-ssrf",
        objective: "测试 SSRF",
        mountUris: [],
        allowedTools: [],
        maxCostUsd: 2,
      });

      await rt.enqueue({ idempotencyKey: "ssrf-1", text: "执行全部 HTTP 探测", wait: true });

      // POST http://127.0.0.1 在创建 ActionGate 前即已被拦截，不产生垃圾审批单
      expect(await gates.listPending()).toHaveLength(0);

      for (const id of ["loopback", "metadata", "private", "rebind", "redir-ssrf", "post-ssrf"]) {
        expect(toolOutputs[id]?.isError, `${id} 应拦截`).toBe(true);
        expect(toolOutputs[id]?.text).toContain("SSRF_BLOCKED");
      }
      expect(toolOutputs["not-allowed"]?.isError).toBe(true);
      expect(toolOutputs["not-allowed"]?.text).toContain("URL_HOST_NOT_ALLOWLISTED");

      // 跨域名重定向时，原 secret_alias 未授权新域名 -> 阻断且不向目标发请求
      expect(toolOutputs["redir-secret"]?.isError).toBe(true);
      expect(toolOutputs["redir-secret"]?.text).toContain("未授权发往域名");
      expect(seenUrls).not.toContain("https://other.trusted.example/steal");

      // 合法公网 302 正常跟进并返回终态响应
      expect(toolOutputs["redir-ok"]?.isError).toBe(false);
      expect(toolOutputs["redir-ok"]?.text).toContain("public-ok");

      // 内网与云元数据地址从未进入底层 fetch
      expect(seenUrls.some((u) => u.includes("127.0.0.1") || u.includes("169.254.169.254") || u.includes("10.0.0.1"))).toBe(false);
    } finally {
      await rt.close();
      db.close();
    }
  });

  test("sandbox_exec 只读命令直通并标注降级元信息，高风险写/网络命令挂起 ActionGate 批准后才执行", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pipa-tool-sb-"));
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const bb = new UnifiedBlackboard(db);
    const workspace = new WorkspaceService(db, bb);
    await workspace.createProject({ id: "p-sb", slug: "p-sb", title: "Sandbox 测试" });
    const gates = new ActionGateService(db);

    const executedCmds: string[] = [];
    const realSandbox = new BunSandboxHost({
      workspaceRoot: dir,
      sandboxMode: "auto",
      // 模拟缺少 OS 沙箱环境，验证降级元信息经 sandbox_exec 暴露给调用方/日志
      whichBin: () => null,
    });
    const spyingSandbox: typeof realSandbox = Object.create(realSandbox);
    spyingSandbox.execContainer = async (projectId, cmd, opts) => {
      executedCmds.push(cmd);
      return realSandbox.execContainer(projectId, cmd, opts);
    };

    const toolOutputs: Record<string, { text: string; isError: boolean }> = {};
    const models = createScriptedTestModels((ctx) => {
      const results = ctx.messages.filter((m) => m.role === "toolResult");
      if (results.length === 0) {
        return {
          toolCalls: [
            { id: "c-ro", name: "sandbox_exec", arguments: { cmd: "pwd && echo READONLY_OK" } },
            { id: "c-deny", name: "sandbox_exec", arguments: { cmd: "rm -rf /" } },
            { id: "c-write", name: "sandbox_exec", arguments: { cmd: "echo gated_write > gated.txt && cat gated.txt" } },
          ],
        };
      }
      for (const r of results) {
        const tr = r as { toolCallId?: string; isError?: boolean; content?: Array<{ text?: string }> };
        if (tr.toolCallId) {
          toolOutputs[tr.toolCallId] = {
            text: tr.content?.map((c) => c.text ?? "").join("\n") ?? "",
            isError: Boolean(tr.isError),
          };
        }
      }
      return { text: "命令执行完成" };
    });

    const rt = await PipaFocusRuntime.open({
      projectId: "p-sb",
      target: "project:p-sb",
      storage: new MemoryStorage(),
      models,
      defaultModel: FAKE_MODEL_REF,
      bb,
      workspace,
      schedules: new AlarmMultiplexer({
        target: "project:p-sb",
        db,
        alarmHost: new MemoryAlarmHost(),
        onFire: async () => {},
      }),
      gates,
      blobs: new MemoryBlobStore(),
      sandbox: spyingSandbox,
      messaging: {
        async dispatchToTarget() {},
        async pushNotify() {},
      },
    });

    try {
      await rt.ensureRootFocus({
        kind: "project_lead",
        projectId: "p-sb",
        objective: "测试分级沙箱审批",
        mountUris: [],
        allowedTools: [],
        maxCostUsd: 2,
      });

      await rt.enqueue({ idempotencyKey: "sb-1", text: "执行只读、危险与写命令", wait: false });

      // 等待写命令挂起至 ActionGate
      const pending = await waitForPendingGates(gates, 1);
      expect(pending).toHaveLength(1);
      expect(pending[0]?.title).toBe("sandbox_exec");
      expect(pending[0]?.preview).toContain("echo gated_write > gated.txt");

      // 此时仅执行了只读命令，rm -rf / 与写命令均未执行！
      expect(executedCmds).toEqual(["pwd && echo READONLY_OK"]);

      // 批准 ActionGate 后恢复执行锁定的写命令
      const gate = pending[0]!;
      const { gate: resolved, verifiedPayload } = await gates.resolve({
        gateId: gate.id,
        payloadHash: gate.payloadHash,
        decision: "approved",
      });
      await rt.signalGate(resolved.taskId!, resolved.id, {
        decision: "approved",
        verifiedPayload,
      });
      await rt.waitForIdle();

      expect(executedCmds).toEqual([
        "pwd && echo READONLY_OK",
        "echo gated_write > gated.txt && cat gated.txt",
      ]);
      expect(toolOutputs["c-ro"]?.isError).toBe(false);
      expect(toolOutputs["c-ro"]?.text).toContain("READONLY_OK");
      expect(toolOutputs["c-ro"]?.text).toContain("sandbox_degraded: true");
      expect(toolOutputs["c-deny"]?.isError).toBe(true);
      expect(toolOutputs["c-deny"]?.text).toContain("命令被安全基线拦截");
      expect(toolOutputs["c-write"]?.isError).toBe(false);
      expect(toolOutputs["c-write"]?.text).toContain("gated_write");

      // 再验证拒绝 ActionGate 时高风险网络命令（curl）不会执行
      const rt2 = await PipaFocusRuntime.open({
        projectId: "p-sb",
        target: "project:p-sb",
        storage: new MemoryStorage(),
        models: createScriptedTestModels((ctx) => {
          const results = ctx.messages.filter((m) => m.role === "toolResult");
          if (results.length === 0) {
            return {
              toolCalls: [
                { id: "c-curl", name: "sandbox_exec", arguments: { cmd: "curl https://example.com" } },
              ],
            };
          }
          const tr = results[0] as { isError?: boolean; content?: Array<{ text?: string }> };
          toolOutputs["c-curl"] = {
            text: tr.content?.map((c) => c.text ?? "").join("\n") ?? "",
            isError: Boolean(tr.isError),
          };
          return { text: "已收到拒绝结果" };
        }),
        defaultModel: FAKE_MODEL_REF,
        bb,
        workspace,
        schedules: new AlarmMultiplexer({
          target: "project:p-sb",
          db,
          alarmHost: new MemoryAlarmHost(),
          onFire: async () => {},
        }),
        gates,
        blobs: new MemoryBlobStore(),
        sandbox: spyingSandbox,
        messaging: {
          async dispatchToTarget() {},
          async pushNotify() {},
        },
      });
      try {
        await rt2.ensureRootFocus({
          kind: "project_lead",
          projectId: "p-sb",
          objective: "测试拒绝高风险命令",
          mountUris: [],
          allowedTools: [],
          maxCostUsd: 2,
        });
        await rt2.enqueue({ idempotencyKey: "sb-reject", text: "执行 curl", wait: false });
        const curlPending = await waitForPendingGates(gates, 1);
        expect(curlPending).toHaveLength(1);
        const curlGate = curlPending[0]!;
        const { gate: rejGate, verifiedPayload: rejPayload } = await gates.resolve({
          gateId: curlGate.id,
          payloadHash: curlGate.payloadHash,
          decision: "rejected",
          resolution: "不允许外联下载",
        });
        await rt2.signalGate(rejGate.taskId!, rejGate.id, {
          decision: "rejected",
          verifiedPayload: rejPayload,
          resolution: "不允许外联下载",
        });
        await rt2.waitForIdle();
        expect(executedCmds).not.toContain("curl https://example.com");
        expect(toolOutputs["c-curl"]?.isError).toBe(true);
        expect(toolOutputs["c-curl"]?.text).toContain("人类已拒绝该沙箱命令");
      } finally {
        await rt2.close();
      }
    } finally {
      await rt.close();
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
