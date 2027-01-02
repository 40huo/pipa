import { expect, test } from "bun:test";
import type { Task } from "@pipa/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AutonomyBadge, AutonomyPicker, TaskAutonomy } from "../src/components/task/TaskAutonomy.tsx";
import { TaskChecks } from "../src/components/task/TaskChecks.tsx";
import { TaskRollback } from "../src/components/task/TaskRollback.tsx";
import { describeTaskPermission } from "../src/lib/workflows-view.ts";

const task: Task = {
  id: "task", projectId: "proj", status: "in_review", title: "离线测试", roleId: null, note: "", parentTaskId: "parent",
  docUri: "bb://test", requestText: "", outcomeAt: null, createdAt: 0, updatedAt: 0, nodeId: "server",
  branch: "pipa/task-task", worktreePath: "/sandbox/task", rollbackRef: "a".repeat(40), headSha: "b".repeat(40),
};
const render = (content: ReactNode) => renderToStaticMarkup(
  <QueryClientProvider client={new QueryClient()}>{content}</QueryClientProvider>,
);

test("创建和编辑展示任务自主度，人工父任务下的普通子任务不显示主管可验收", () => {
  const child: Task = { ...task, autonomyMode: "supervised", effectiveAutonomyMode: "manual" };
  expect(render(<AutonomyPicker value={null} onChange={() => {}} />)).toContain("沿用项目策略");
  expect(render(<AutonomyPicker value="manual" onChange={() => {}} />)).toContain("手动派发");
  expect(render(<TaskAutonomy task={child} />)).toContain("父任务要求人工确认");
  expect(render(<AutonomyBadge task={child} />)).toContain("人工确认");
  expect(describeTaskPermission(child).kind).toBe("human_gate");
  expect(describeTaskPermission({ ...child, effectiveAutonomyMode: "supervised" }).kind).toBe("lead_approvable");
});

test("回退入口仅对本机任务工作树展示，运行或待对账时禁用", () => {
  const renderButton = (t: Task, busy = false) => render(<TaskRollback task={t} busy={busy} />);
  const html = renderButton(task);
  expect(html).toContain("回退改动");
  expect(html).toContain('aria-haspopup="dialog"');
  expect(html).not.toContain("确认回退");
  expect(renderButton(task, true)).toContain("disabled");
  expect(renderButton({ ...task, disconnectSnapshot: {
    nodeId: "server", runId: "r1", repoRef: null, branch: null, worktreePath: null,
    baseSha: null, dirtyFiles: [], dirty: false, reason: "断连", capturedAt: 1, reconciled: false,
  } })).toContain("请先对账断连现场");
  expect(renderButton({ ...task, nodeId: "node-1" })).toBe("");
  expect(renderButton({ ...task, worktreePath: null })).toBe("");
  expect(renderButton({ ...task, rollbackRef: null })).toBe("");
});

test("检查暂停面板展示两次提交、日志摘要与人工确认，重测禁用且日志按纯文本渲染", () => {
  const failed = (runId: string, headSha: string) => ({ runId, headSha, logRef: `job-log://${runId}`, summary: "<b>错误</b>" });
  const paused: Task = { ...task, status: "waiting", requiredChecks: ["check"], checkPause: {
    kind: "check", baseSha: task.rollbackRef!, exitCode: 7, attempts: [failed("prev", "c".repeat(40)), failed("last", task.headSha!)],
  } };
  const html = render(<TaskChecks task={paused} />);
  expect(html).toContain("已核实前提，允许重试");
  expect(html).toContain("job-log://prev");
  expect(html).toContain("job-log://last");
  expect(html).toContain("c".repeat(40));
  expect(html).toContain("&lt;b&gt;错误&lt;/b&gt;");
  expect(html).not.toContain("登记当前 HEAD");
  expect(html).toContain("disabled");
});
