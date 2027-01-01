import { expect, test } from "bun:test";
import type { Task } from "@pipa/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { TaskChecks } from "../src/components/task/TaskChecks.tsx";
import { computeChildProgress, getStageGroupMeta } from "../src/lib/workflows-view.ts";

const task: Task = {
  id: "test", projectId: "p1", status: "in_review", title: "集成", roleId: null, note: "", stage: 1,
  docUri: "bb://test", requestText: "", outcomeAt: null, createdAt: 0, updatedAt: 0,
  requiredChecks: ["test", "build"], headSha: "a".repeat(40), deliveryRunId: "run",
  checkResults: [{ kind: "test", status: "done", checkedSha: "b".repeat(40), deliveryRunId: "old",
    runId: "old-test", logRef: "job-log://old-test", exitCode: 0 }],
};

test("必需检查取消后，进度与后续阶段仍显示阻塞，普通取消保留原语义", () => {
  const cancelled: Task = { ...task, status: "cancelled" };
  expect(computeChildProgress([cancelled])).toMatchObject({ cancelled: 1, finished: 0, allFinished: false });
  expect(getStageGroupMeta(1, [cancelled], null)).toMatchObject({ status: "waiting", variant: "warning" });
  expect(getStageGroupMeta(1, [{ ...cancelled, requiredChecks: [] }], null).status).toBe("done");
});

test("交付详情分别标出旧 SHA 和缺失证据，不能把上轮成功显示为当前通过", () => {
  const html = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <TaskChecks task={task} />
    </QueryClientProvider>,
  );
  expect(html).toContain(task.headSha!);
  expect(html).toContain("旧交付，需重测");
  expect(html).toContain("job-log://old-test");
  expect(html).toContain("缺少证据");
});
