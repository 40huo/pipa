import { describe, expect, test } from "bun:test";
import type { ActionGate, NowSnapshot, TaskGateGrant } from "@pipa/protocol";
import { createScriptedTestModels } from "@pipa/runtime";
import { createBunDaemonApp } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

const masterSecret = "fake-master";

function rpcFor(orch: PipaLocalOrchestrator) {
  const app = createBunDaemonApp(orch, { masterSecret });
  return async <T>(method: string, params: object, clientMutationId: string = crypto.randomUUID()) => {
    const res = await app.request("/rpc", {
      method: "POST",
      headers: { authorization: `Bearer ${masterSecret}`, "content-type": "application/json" },
      body: JSON.stringify({ id: "req", clientMutationId, method, params }),
    });
    const body = (await res.json()) as {
      ok: boolean;
      result: T;
      error?: { code: string; message: string };
    };
    if (!res.ok || !body.ok) {
      throw new Error(`${body.error?.code ?? "HTTP"}: ${body.error?.message ?? res.status}`);
    }
    return body.result;
  };
}

describe("P1-5 Daemon RPC：gates.resolve grantScope、gates.grants.list 与 mcpToolSearchThreshold", () => {
  test("gates.resolve 透传 grantScope='task_similar'、拒绝非法值，且 now.snapshot 返回明文范围摘要", async () => {
    const orch = await PipaLocalOrchestrator.open({
      masterSecret,
      mcpToolSearchThreshold: 4,
      modelsForProject: () => createScriptedTestModels(() => ({ text: "ok" })),
    });
    try {
      const rpc = rpcFor(orch);
      await orch.workspace.createTask({
        id: "rpc-task-1",
        projectId: "personal-ops",
        title: "RPC 审批测试任务",
      });

      const gate = await orch.gates.create({
        projectId: "personal-ops",
        focusId: "focus:rpc",
        businessTaskId: "rpc-task-1",
        toolName: "http_request",
        kind: "approve",
        title: "HTTP POST hooks.example.com",
        preview: "POST https://hooks.example.com/notify",
        payload: { url: "https://hooks.example.com/notify", method: "POST", headers: {} },
      });

      const snap = await rpc<NowSnapshot>("now.snapshot", {});
      const pending = snap.gates.find((g) => g.id === gate.id);
      expect(pending).toMatchObject({
        businessTaskId: "rpc-task-1",
        taskTitle: "RPC 审批测试任务",
        toolName: "http_request",
        scopeSummary: "HTTP POST https://hooks.example.com",
      });

      // 非法 grantScope 被 RPC 校验拒绝
      await expect(
        rpc("gates.resolve", {
          gateId: gate.id,
          payloadHash: gate.payloadHash,
          decision: "approved",
          grantScope: "global_forever",
        }),
      ).rejects.toThrow("INVALID_GRANT_SCOPE");

      // 合法 task_similar 批准后落盘活跃授权
      const resolved = await rpc<{ gate: ActionGate; grant: TaskGateGrant | null }>("gates.resolve", {
        gateId: gate.id,
        payloadHash: gate.payloadHash,
        decision: "approved",
        grantScope: "task_similar",
      });
      expect(resolved.gate.status).toBe("approved");
      expect(resolved.gate.grantScope).toBe("task_similar");
      expect(resolved.grant).toMatchObject({
        taskId: "rpc-task-1",
        scopeSummary: "HTTP POST https://hooks.example.com",
        status: "active",
      });

      const grants = await rpc<TaskGateGrant[]>("gates.grants.list", { taskId: "rpc-task-1" });
      expect(grants).toHaveLength(1);

      // 完成任务后授权自动失效
      await rpc("tasks.complete", { id: "rpc-task-1", actor: "human" });
      expect(await rpc<TaskGateGrant[]>("gates.grants.list", { taskId: "rpc-task-1" })).toHaveLength(0);
      expect(
        await rpc<TaskGateGrant[]>("gates.grants.list", { taskId: "rpc-task-1", includeInactive: true }),
      ).toMatchObject([{ status: "expired" }]);
    } finally {
      await orch.close();
    }
  });
});
