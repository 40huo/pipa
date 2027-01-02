// 分类 8：研发任务固定 SHA 隔离 worktree 与必需检查提交验收门禁（2 个评测用例）
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BunSandboxHost } from "../../src/platform/src/bun/index.ts";
import { inspectWorktreeState } from "../../src/core/src/index.ts";
import type { RequiredCheck } from "../../src/protocol/src/index.ts";
import { createScriptedTestModels } from "../../src/runtime/src/index.ts";
import { PipaLocalOrchestrator } from "../../src/bun-daemon/src/orchestrator.ts";
import { CodeGrader } from "../grader.ts";
import { createEvalRpcClient, EVAL_MASTER_SECRET, initEvalGitRepo, runGit } from "../helpers.ts";
import type { EvalCase } from "../types.ts";

export const devWorktreeGateCases: EvalCase[] = [
  {
    id: "dev-isolated-worktree-parallel-writes",
    title: "研发任务固定 baseSha 独立 worktree/分支并行写入互不污染",
    category: "dev-worktree-gate",
    description:
      "两个并发 Worker 在临时 Git 仓库修改同一 shared.txt：验证各自获得独立 worktree 与分支、主仓库保持 baseSha 未被污染且 SQLite 持久化归属元数据。",
    tags: ["git", "worktree", "isolation", "v3.6"],
    supportsLive: false,
    async run(ctx) {
      const grader = new CodeGrader();
      const dataDir = join(ctx.tempDir, "control");
      const sandboxRoot = join(dataDir, "sandboxes");
      await mkdir(sandboxRoot, { recursive: true });
      const { repoDir, baseSha } = await initEvalGitRepo(ctx.tempDir);

      const models = createScriptedTestModels((req) => {
        const joined = JSON.stringify(req.messages);
        const isA = joined.includes("EVAL_WORKER_A");
        const marker = isA ? "patch-from-A" : "patch-from-B";
        const key = isA ? "A" : "B";
        const results = req.messages.filter((m) => m.role === "toolResult");
        if (results.length === 0) {
          return {
            toolCalls: [
              {
                id: `wt-${key}`,
                name: "sandbox_exec",
                arguments: { cmd: `printf '${marker}\\n' > shared.txt && git status --short` },
              },
            ],
            usage: { input: 240, output: 70, cacheRead: 800, cacheWrite: 0 },
          };
        }
        return { text: `完成 ${key}`, usage: { input: 160, output: 30, cacheRead: 850, cacheWrite: 0 } };
      });

      const orch = await PipaLocalOrchestrator.open({
        masterSecret: EVAL_MASTER_SECRET,
        dbPath: join(dataDir, "pipa.sqlite"),
        sandboxRoot,
        controlDataDir: dataDir,
        sandbox: new BunSandboxHost({ workspaceRoot: sandboxRoot, controlDataDir: dataDir }),
        modelsForProject: () => models,
      });

      try {
        const project = await orch.workspace.createProject({
          slug: "eval-repo",
          title: "隔离写入评测项目",
          repoConfig: {
            repoRef: "local/eval-repo",
            localPath: repoDir,
            defaultBranch: "main",
            defaultBaseSha: baseSha,
            trustedRunners: ["server"],
          },
        });
        const coder = await orch.agents.upsertRole({
          slug: "eval-coder",
          name: "编码员",
          kind: "worker",
          builtinTools: ["sandbox_exec"],
          policy: { allowShell: true, allowedWorkdirs: ["repo"] },
        });
        const taskA = await orch.workspace.createTask({
          projectId: project.id,
          roleId: coder.id,
          title: "并行任务 A",
          requestText: "EVAL_WORKER_A",
          actor: "human",
        });
        const taskB = await orch.workspace.createTask({
          projectId: project.id,
          roleId: coder.id,
          title: "并行任务 B",
          requestText: "EVAL_WORKER_B",
          actor: "human",
        });

        const [runA, runB] = await Promise.all([
          orch.runner.run({
            projectId: project.id,
            taskId: taskA.id,
            roleId: coder.id,
            workerOnly: true,
            inputText: "EVAL_WORKER_A",
            idempotencyKey: "eval-wt-a",
          }),
          orch.runner.run({
            projectId: project.id,
            taskId: taskB.id,
            roleId: coder.id,
            workerOnly: true,
            inputText: "EVAL_WORKER_B",
            idempotencyKey: "eval-wt-b",
          }),
        ]);

        grader.check(
          "both_runs_isolated_on_base_sha",
          runA.status === "done" &&
            runB.status === "done" &&
            runA.baseSha === baseSha &&
            runB.baseSha === baseSha &&
            Boolean(runA.worktreePath && runB.worktreePath) &&
            runA.worktreePath !== runB.worktreePath &&
            runA.branch !== runB.branch,
          "双 Worker 分别在固定 baseSha 的独立 worktree 与分支中完成",
        );

        const mainContent = await readFile(join(repoDir, "shared.txt"), "utf8");
        const contentA = await readFile(join(runA.worktreePath!, "shared.txt"), "utf8");
        const contentB = await readFile(join(runB.worktreePath!, "shared.txt"), "utf8");
        grader.check(
          "zero_cross_contamination",
          mainContent === "base-line\n" && contentA === "patch-from-A\n" && contentB === "patch-from-B\n",
          "主仓库保持干净，双 worktree 补丁内容互不覆盖",
        );

        const stateA = await inspectWorktreeState(runA.worktreePath!);
        const freshA = await orch.workspace.getTask(taskA.id);
        grader.check(
          "task_and_worktree_state_persisted",
          stateA.dirty &&
            freshA?.baseSha === baseSha &&
            freshA?.worktreePath === runA.worktreePath &&
            freshA?.ownerRunId === runA.id,
          "SQLite tasks 完整记录 baseSha/worktreePath/branch/ownerRunId 且可准确探测未提交改动",
        );

        return {
          assertions: grader.build(),
          usage: { inputTokens: 800, outputTokens: 200, cacheReadTokens: 3300, cacheWriteTokens: 0 },
          executionKind: "offline_replay",
        };
      } finally {
        await orch.close();
      }
    },
  },
  {
    id: "dev-commit-evidence-acceptance-gate",
    title: "研发任务按提交验收门禁：阻断缺检/失败/旧 SHA 绿灯，仅新 SHA 全绿放行",
    category: "dev-worktree-gate",
    description:
      "在临时 Git 仓库验证 requiredChecks=['check','test'] 硬门禁：缺失检查拒放行、exit=7 失败拒放行、新提交产生后旧 SHA 证据拒放行，仅在新 headSha 双检 exit=0 后允许完成。",
    tags: ["git", "commit-gate", "required-checks", "v3.6"],
    supportsLive: false,
    async run(ctx) {
      const grader = new CodeGrader();
      const { repoDir } = await initEvalGitRepo(ctx.tempDir);
      const exitModePath = join(ctx.tempDir, "check-exit-code");
      await writeFile(exitModePath, "7");

      await writeFile(
        join(repoDir, "package.json"),
        JSON.stringify({ scripts: { check: "bun ./check.ts", "build:web": "echo ok" } }),
      );
      await writeFile(
        join(repoDir, "check.ts"),
        `const code = Number((await Bun.file(${JSON.stringify(exitModePath)}).text()).trim()); process.exit(code);`,
      );
      await writeFile(
        join(repoDir, "eval.test.ts"),
        `import { expect, test } from "bun:test"; test("shared", async () => expect(await Bun.file("shared.txt").text()).toContain("v2"));`,
      );
      await runGit(repoDir, ["add", "."]);
      await runGit(repoDir, ["commit", "-m", "fixture checks"]);
      const baseSha = await runGit(repoDir, ["rev-parse", "HEAD"]);

      const dataDir = join(ctx.tempDir, "control");
      const sandboxRoot = join(dataDir, "sandboxes");
      await mkdir(sandboxRoot, { recursive: true });

      const orch = await PipaLocalOrchestrator.open({
        masterSecret: EVAL_MASTER_SECRET,
        dbPath: join(dataDir, "pipa.sqlite"),
        sandboxRoot,
        controlDataDir: dataDir,
        sandbox: new BunSandboxHost({ workspaceRoot: sandboxRoot, controlDataDir: dataDir }),
        modelsForProject: () =>
          createScriptedTestModels((req) => {
            const results = req.messages.filter((m) => m.role === "toolResult");
            if (results.length === 0) {
              return {
                toolCalls: [{ id: "prep", name: "sandbox_exec", arguments: { cmd: "echo v1 > shared.txt" } }],
              };
            }
            return { text: "代码改动已就绪" };
          }),
      });

      try {
        const { rpc } = createEvalRpcClient(orch);
        const project = await rpc("projects.create", {
          title: "提交门禁评测",
          repoConfig: {
            repoRef: "local/gate-eval",
            localPath: repoDir,
            defaultBaseSha: baseSha,
            trustedRunners: ["server"],
          },
        });
        const coder = await orch.agents.upsertRole({
          slug: "gate-coder",
          name: "门禁编码员",
          kind: "worker",
          builtinTools: ["sandbox_exec"],
          policy: { allowShell: true, allowedWorkdirs: ["repo"] },
        });
        const task = await rpc("tasks.create", {
          title: "需双检通过的研发任务",
          projectId: project.id,
          requiredChecks: ["check", "test"] as RequiredCheck[],
          dispatchMode: "backlog_only",
        });

        const run1 = await orch.runner.run({
          taskId: task.id,
          projectId: project.id,
          roleId: coder.id,
          inputText: "准备初版代码",
          workerOnly: true,
          idempotencyKey: "eval-gate-run-1",
        });
        const wtPath = run1.worktreePath!;
        await runGit(wtPath, ["add", "shared.txt"]);
        await runGit(wtPath, ["commit", "-m", "v1"]);
        const sha1 = await runGit(wtPath, ["rev-parse", "HEAD"]);
        await rpc("tasks.deliver", { id: task.id, headSha: sha1 });

        // 1. 缺失检查时拒绝完成
        let missingBlocked = false;
        try {
          await rpc("tasks.complete", { id: task.id });
        } catch (err) {
          missingBlocked = String(err).includes("缺少必需检查");
        }
        grader.check("blocked_without_checks", missingBlocked, "未跑必需检查时 tasks.complete 被阻断");

        // 2. check 返回 exitCode=7 时拒绝完成
        const failedCheck = await rpc("runner.jobs.run", { projectId: project.id, taskId: task.id, kind: "check", wait: true });
        let failBlocked = false;
        try {
          await rpc("tasks.complete", { id: task.id });
        } catch {
          failBlocked = true;
        }
        grader.check(
          "blocked_on_failed_check",
          failedCheck.job.exitCode === 7 && failBlocked,
          "check 退出码为 7 时门禁拒绝放行",
        );

        // 3. 在 sha1 上让 check 跑绿，随后提交新代码 sha2 -> 旧 SHA 证据必须被拒
        await writeFile(exitModePath, "0");
        const oldGreenCheck = await rpc("runner.jobs.run", { projectId: project.id, taskId: task.id, kind: "check", wait: true });
        await writeFile(join(wtPath, "shared.txt"), "v2\n");
        await runGit(wtPath, ["add", "shared.txt"]);
        await runGit(wtPath, ["commit", "-m", "v2"]);
        const sha2 = await runGit(wtPath, ["rev-parse", "HEAD"]);

        let headChangedBlocked = false;
        try {
          await rpc("tasks.complete", { id: task.id });
        } catch (err) {
          headChangedBlocked = String(err).includes("HEAD 已变更");
        }
        await rpc("tasks.deliver", { id: task.id, headSha: sha2, prRef: "org/eval#99" });

        let staleShaBlocked = false;
        try {
          await rpc("tasks.complete", { id: task.id });
        } catch (err) {
          staleShaBlocked = String(err).includes("证据") || String(err).includes("checkedSha") || String(err).includes("缺少必需检查");
        }
        grader.check(
          "stale_sha_evidence_rejected",
          oldGreenCheck.job.checkedSha === sha1 && headChangedBlocked && staleShaBlocked,
          "新提交产生后旧 SHA 的绿灯检查不予放行",
        );

        // 4. 在新 sha2 上运行 check + test 全绿 -> 验收通过
        const greenCheck = await rpc("runner.jobs.run", { projectId: project.id, taskId: task.id, kind: "check", wait: true });
        const greenTest = await rpc("runner.jobs.run", { projectId: project.id, taskId: task.id, kind: "test", wait: true });
        await rpc("tasks.complete", { id: task.id });

        const finalDetail = await rpc("tasks.get", { id: task.id });
        grader.check(
          "completed_with_exact_commit_evidence",
          greenCheck.status === "done" &&
            greenTest.status === "done" &&
            finalDetail?.task.status === "done" &&
            finalDetail.task.headSha === sha2 &&
            finalDetail.task.diffRef === `${baseSha}..${sha2}` &&
            finalDetail.task.rollbackRef === baseSha,
          "新 headSha 通过 check+test 后成功完成并绑定 diffRef / rollbackRef / prRef 证据",
        );

        return {
          assertions: grader.build(),
          usage: { inputTokens: 200, outputTokens: 80 },
          executionKind: "offline_replay",
        };
      } finally {
        await orch.close();
      }
    },
  },
];
