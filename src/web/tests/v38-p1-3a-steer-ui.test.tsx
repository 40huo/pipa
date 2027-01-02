// PiPa v3.8 P1-3a 前端单元测试：
// 1. useChat 全线程（全局默认 / 自定义全局 / 项目独立线程）steer 路由与附件、上下文兼容
// 2. AgentTraceTimeline 实时流与历史回放对 steer 标注事件的统一渲染
// 3. TaskRunHistory 运行中 Worker 中途纠偏输入条的权限判断与渲染边界
import { expect, test } from "bun:test";
import type { AgentRole, RunnerJob, TaskDetail, TaskRun, TraceStep } from "@pipa/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentTraceTimeline } from "../src/components/AgentTraceTimeline.tsx";
import { canSteerTaskRun, TaskRunHistory } from "../src/components/task/TaskRunHistory.tsx";
import type { RuntimeHealthItem } from "../src/lib/rpc.ts";
import type { LiveStreamRecord } from "../src/lib/stream-reconcile.ts";
import { buildTraceDisplayRows, chunkToTraceStep, reduceTraceSteps } from "../src/lib/trace-adapter.ts";
import { buildChatSendRpcRequest } from "../src/pages/chat/useChat.ts";

test("useChat 全线程 Steer 路由：全局默认、自定义全局与项目线程均统一走 chat.send 并透传 mode=steer", () => {
  // 1) 全局默认线程带 contextProjectId + steer
  expect(
    buildChatSendRpcRequest({
      threadId: "concierge",
      text: "  改为仅排查鉴权层  ",
      attachmentIds: ["att-1"],
      mode: "steer",
      contextProjectId: "proj-alpha",
    }),
  ).toEqual({
    method: "chat.send",
    params: {
      threadId: "concierge",
      text: "改为仅排查鉴权层",
      mode: "steer",
      attachmentIds: ["att-1"],
      contextProjectId: "proj-alpha",
    },
  });

  // 2) 非默认全局自定义线程运行中 Steer（不再忽略或退化为 queue）
  expect(
    buildChatSendRpcRequest({
      threadId: "thread-global-custom-42",
      text: "优先列出风险项",
      attachmentIds: [],
      mode: "steer",
      contextProjectId: "proj-ignored-on-non-default",
    }),
  ).toEqual({
    method: "chat.send",
    params: {
      threadId: "thread-global-custom-42",
      text: "优先列出风险项",
      mode: "steer",
    },
  });

  // 3) 项目主管独立线程运行中 Steer
  expect(
    buildChatSendRpcRequest({
      threadId: "project:proj-alpha",
      text: "先别改数据库，只改接口",
      attachmentIds: ["att-2"],
      mode: "steer",
    }),
  ).toEqual({
    method: "chat.send",
    params: {
      threadId: "project:proj-alpha",
      text: "先别改数据库，只改接口",
      mode: "steer",
      attachmentIds: ["att-2"],
    },
  });

  // 4) 空内容且无附件返回 null；纯附件 Steer 放行
  expect(
    buildChatSendRpcRequest({
      threadId: "project:proj-alpha",
      text: "   ",
      attachmentIds: [],
      mode: "steer",
    }),
  ).toBeNull();

  expect(
    buildChatSendRpcRequest({
      threadId: "project:proj-alpha",
      text: "",
      attachmentIds: ["att-img"],
      mode: "steer",
    }),
  ).toEqual({
    method: "chat.send",
    params: {
      threadId: "project:proj-alpha",
      text: "",
      mode: "steer",
      attachmentIds: ["att-img"],
    },
  });
});

test("AgentTraceTimeline 正确归约并渲染实时与历史 steer 中途纠偏事件", () => {
  const steps: TraceStep[] = [
    chunkToTraceStep({ kind: "state", state: "running" }, 1, { createdAt: 1_700_000_000_000 }),
    chunkToTraceStep(
      { kind: "tool_start", callId: "c1", tool: "bb_read", summary: "读取文档" },
      2,
      { createdAt: 1_700_000_001_000 },
    ),
    chunkToTraceStep(
      { kind: "tool_end", callId: "c1", tool: "bb_read", ok: true, durationMs: 80 },
      3,
      { createdAt: 1_700_000_001_080 },
    ),
    chunkToTraceStep(
      { kind: "steer", text: "请跳过旧兼容层，直接检查新路由", actor: "human" },
      4,
      { createdAt: 1_700_000_002_000 },
    ),
  ];

  const vm = reduceTraceSteps(steps, { isLive: true });
  const { rows } = buildTraceDisplayRows(vm.segments);
  expect(rows.some((r) => r.kind === "steer" && r.text === "请跳过旧兼容层，直接检查新路由")).toBe(true);

  const liveHtml = renderToStaticMarkup(
    <AgentTraceTimeline steps={steps} isLive actorName="研究员" />,
  );
  expect(liveHtml).toContain("中途纠偏");
  expect(liveHtml).toContain("请跳过旧兼容层，直接检查新路由");
  expect(liveHtml).toContain('data-trace-steer="steer-4"');
});

test("TaskRunHistory 仅为运行中且支持 steer 的 Worker Run 渲染中途纠偏输入条，并展示 Trace 插话记录", () => {
  const runtimes: RuntimeHealthItem[] = [
    {
      id: "pi-durable",
      kind: "pi-durable",
      capabilities: {
        durablePause: true,
        streaming: true,
        supportsMcpAttach: true,
        supportsSteer: true,
        supportsCancel: true,
      },
      ok: true,
    },
    {
      id: "acp:claude",
      kind: "acp",
      capabilities: {
        durablePause: false,
        streaming: true,
        supportsMcpAttach: true,
        supportsSteer: false,
        supportsCancel: true,
      },
      ok: true,
    },
  ];

  const baseRun: Omit<TaskRun, "id" | "status" | "runtimeId"> = {
    taskId: "task-steer-ui",
    projectId: "proj-1",
    focusId: "focus-1",
    roleId: "researcher",
    nodeId: "server",
    sessionId: "sess-1",
    requestText: "执行分析",
    artifactUris: [],
    evidenceRefs: [],
    summary: "",
    outcomeAt: 1_700_000_000_000,
    startedAt: 1_700_000_000_000,
    endedAt: null,
    usage: {},
  };

  const piRunning: TaskRun = {
    ...baseRun,
    id: "run-pi-running",
    status: "running",
    runtimeId: "pi-durable",
    traceSteps: [
      chunkToTraceStep({ kind: "state", state: "running" }, 1, { createdAt: 1_700_000_000_000 }),
      chunkToTraceStep(
        { kind: "steer", text: "聚焦性能瓶颈，忽略样式细节", actor: "human" },
        2,
        { createdAt: 1_700_000_001_000 },
      ),
    ],
  };
  const acpRunning: TaskRun = {
    ...baseRun,
    id: "run-acp-running",
    status: "running",
    runtimeId: "acp:claude",
    startedAt: 1_700_000_000_500,
  };
  const piQueued: TaskRun = {
    ...baseRun,
    id: "run-pi-queued",
    status: "queued",
    runtimeId: "pi-durable",
    startedAt: 1_700_000_000_200,
  };
  const piDone: TaskRun = {
    ...baseRun,
    id: "run-pi-done",
    status: "done",
    runtimeId: "pi-durable",
    endedAt: 1_700_000_010_000,
    startedAt: 1_699_999_990_000,
  };
  const jobRun: TaskRun = {
    ...baseRun,
    id: "run-job-running",
    status: "running",
    runtimeId: "pi-durable",
    startedAt: 1_700_000_000_100,
  };
  const fakeJob: RunnerJob = {
    id: "job-1",
    runId: jobRun.id,
    taskId: "task-steer-ui",
    projectId: "proj-1",
    nodeId: "server",
    kind: "test",
    commandSummary: "bun test",
    cwd: "/tmp/repo",
    headSha: null,
    timeoutMs: 600_000,
    status: "running",
    exitCode: null,
    stdoutBytes: 0,
    stderrBytes: 0,
    logChunks: 0,
    artifacts: [],
    preview: null,
    errorText: null,
    heartbeatAt: null,
    startedAt: 1_700_000_000_100,
    endedAt: null,
  };

  expect(canSteerTaskRun(piRunning, undefined, runtimes)).toBe(true);
  expect(canSteerTaskRun(acpRunning, undefined, runtimes)).toBe(false);
  expect(canSteerTaskRun(piQueued, undefined, runtimes)).toBe(false);
  expect(canSteerTaskRun(piDone, undefined, runtimes)).toBe(false);
  expect(canSteerTaskRun(jobRun, fakeJob, runtimes)).toBe(false);

  const detail: TaskDetail = {
    task: {
      id: "task-steer-ui",
      projectId: "proj-1",
      title: "验证 Worker Steer UI",
      status: "doing",
      roleId: "researcher",
      note: "",
      docUri: "bb://projects/proj-1/tasks/task-steer-ui.md",
      requestText: "执行分析",
      outcomeAt: null,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    },
    runs: [piRunning, acpRunning, piQueued, piDone, jobRun],
  };

  const liveEntry: LiveStreamRecord = {
    key: piRunning.id,
    taskId: detail.task.id,
    runId: piRunning.id,
    active: true,
    trace: {
      steps: piRunning.traceSteps!,
      seenSeqs: new Set([1, 2]),
    },
  };
  const roleMap = new Map<string, AgentRole>([
    [
      "researcher",
      {
        id: "researcher",
        slug: "researcher",
        name: "研究员",
        description: "",
        kind: "worker",
        enabled: true,
        runtimeId: "pi-durable",
        executionTarget: "server",
        systemPrompt: "",
        builtinTools: [],
        skillIds: [],
        mcpServerIds: [],
        policy: {
          allowShell: false,
          allowedWorkdirs: [],
          maxRunMinutes: 10,
          maxCostUsd: 2,
          writablePrefixes: [],
          requireGateForExternal: true,
        },
        createdAt: 0,
        updatedAt: 0,
      },
    ],
  ]);

  const html = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <TaskRunHistory
        detail={detail}
        onOpenDoc={() => {}}
        taskStreams={{ [piRunning.id]: liveEntry }}
        liveTaskRuns={{
          liveEntries: [liveEntry],
          staleRunIds: [],
          activeRunIds: [piRunning.id],
        }}
        roleMap={roleMap}
        jobMap={new Map([[jobRun.id, fakeJob]])}
        runtimes={runtimes}
        cancellingRunId={null}
        steeringRunId={null}
        onCancelRun={() => {}}
        onSteerRun={async () => ({})}
      />
    </QueryClientProvider>,
  );

  // 运行中的 pi-durable Worker 展示中途纠偏输入条与 Trace 插话记录
  expect(html).toContain(`data-steer-bar-for="${piRunning.id}"`);
  expect(html).toContain("中途纠偏");
  expect(html).toContain("聚焦性能瓶颈，忽略样式细节");

  // 不支持 steer 的 ACP / 排队 / 已完成 / 受限作业均不展示中途纠偏输入条
  expect(html).not.toContain(`data-steer-bar-for="${acpRunning.id}"`);
  expect(html).not.toContain(`data-steer-bar-for="${piQueued.id}"`);
  expect(html).not.toContain(`data-steer-bar-for="${piDone.id}"`);
  expect(html).not.toContain(`data-steer-bar-for="${jobRun.id}"`);
});
