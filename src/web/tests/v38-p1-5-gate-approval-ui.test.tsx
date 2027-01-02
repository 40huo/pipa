import { expect, test } from "bun:test";
import type { ActionGate, NowSnapshot } from "@pipa/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ActionGateCard,
  canGrantTaskSimilar,
} from "../src/components/NowDecisionsPanel.tsx";

const scopedHttpGate: ActionGate = {
  id: "gate-http-1",
  projectId: "p-demo",
  focusId: "run:r1",
  taskId: "101",
  businessTaskId: "task-http-1",
  taskTitle: "同步发布日志",
  toolName: "http_request",
  scopeFingerprint: "http:POST:https://api.example.com",
  scopeSummary: "HTTP POST https://api.example.com",
  kind: "approve",
  title: "HTTP POST api.example.com",
  preview: "POST https://api.example.com/v1/releases",
  payloadJson: JSON.stringify({ url: "https://api.example.com/v1/releases", method: "POST" }),
  payloadHash: "hash-1",
  goalRevision: 1,
  snapshotHash: null,
  status: "pending",
  resolution: null,
  createdAt: Date.parse("2027-01-02T10:00:00+08:00"),
  resolvedAt: null,
};

const scopedSandboxGate: ActionGate = {
  ...scopedHttpGate,
  id: "gate-sb-1",
  toolName: "sandbox_exec",
  scopeFingerprint: "sandbox:write:echo>rel",
  scopeSummary: "沙箱本地写入命令：echo (工作区重定向写入)",
  title: "sandbox_exec",
  preview: "echo hello > out.txt",
};

const unscopedGate: ActionGate = {
  ...scopedHttpGate,
  id: "gate-unbound-1",
  focusId: "concierge",
  businessTaskId: null,
  taskTitle: undefined,
  scopeFingerprint: null,
  scopeSummary: null,
  title: "临时外部操作",
  preview: "无任务绑定操作",
};

test("canGrantTaskSimilar 仅在绑定业务任务且具备明文范围摘要时返回 true", () => {
  expect(canGrantTaskSimilar(scopedHttpGate)).toBe(true);
  expect(canGrantTaskSimilar(scopedSandboxGate)).toBe(true);
  expect(canGrantTaskSimilar(unscopedGate)).toBe(false);
  expect(canGrantTaskSimilar({ ...scopedHttpGate, scopeSummary: null })).toBe(false);
  expect(canGrantTaskSimilar({ ...scopedHttpGate, businessTaskId: null })).toBe(false);
});

test("ActionGateCard 对支持范围授权的审批展示「仅本次批准」与「本任务同类允许」及明文范围摘要", () => {
  const qc = new QueryClient();
  const html = renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <ActionGateCard
        gate={scopedHttpGate}
        projectTitle="核心项目"
        onResolve={() => {}}
      />
    </QueryClientProvider>,
  );

  expect(html).toContain("HTTP POST api.example.com");
  expect(html).toContain("任务：同步发布日志");
  expect(html).toContain("拒绝");
  expect(html).toContain("仅本次批准");
  expect(html).toContain("本任务同类允许");
  expect(html).toContain("本任务同类范围：");
  expect(html).toContain("HTTP POST https://api.example.com");
  expect(html).toContain("仅限当前任务，任务结束自动失效，不跨任务复用");
  expect(html).toContain("POST https://api.example.com/v1/releases");
});

test("ActionGateCard 对沙箱命令审批展示明确命令类别与前缀摘要", () => {
  const html = renderToStaticMarkup(
    <ActionGateCard
      gate={scopedSandboxGate}
      projectTitle="核心项目"
      onResolve={() => {}}
    />,
  );
  expect(html).toContain("仅本次批准");
  expect(html).toContain("本任务同类允许");
  expect(html).toContain("沙箱本地写入命令：echo (工作区重定向写入)");
});

test("ActionGateCard 对未绑定任务或不可范围授权的审批仅展示「仅本次批准」与「拒绝」", () => {
  const html = renderToStaticMarkup(
    <ActionGateCard
      gate={unscopedGate}
      projectTitle="通用项目"
      onResolve={() => {}}
    />,
  );
  expect(html).toContain("临时外部操作");
  expect(html).toContain("拒绝");
  expect(html).toContain("仅本次批准");
  expect(html).not.toContain("本任务同类允许");
  expect(html).not.toContain("本任务同类范围：");
});

test("NowSnapshot 协议兼容带 scopeSummary 与 businessTaskId 的待审批列表", () => {
  const snap: NowSnapshot = {
    headEventSeq: 1,
    headBbSeq: 1,
    projects: [],
    pendingTasks: [],
    gates: [scopedHttpGate, unscopedGate],
    activeSchedules: [],
    pendingReports: [],
    proposedRules: [],
    unknownReceipts: [],
    auditAlerts: [],
  };
  expect(snap.gates.filter(canGrantTaskSimilar)).toHaveLength(1);
});
