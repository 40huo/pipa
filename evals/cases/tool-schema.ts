// 分类 1：工具 Schema 与布尔/复杂参数调用（2 个评测用例）
import { createPipaTools, type PipaToolsDeps } from "../../src/runtime/src/index.ts";
import { PipaLocalOrchestrator } from "../../src/bun-daemon/src/orchestrator.ts";
import { CodeGrader } from "../grader.ts";
import { aggregateTraceUsage, createEvalRpcClient, EVAL_MASTER_SECRET, resolveEvalModels } from "../helpers.ts";
import type { EvalCase } from "../types.ts";

interface JsonSchemaProperty {
  type?: string;
  anyOf?: unknown[];
  properties?: Record<string, JsonSchemaProperty>;
  items?: JsonSchemaProperty;
  required?: string[];
}

export const toolSchemaCases: EvalCase[] = [
  {
    id: "tool-schema-boolean-contract",
    title: "内置工具布尔参数 Schema 契约与运行时类型防御",
    category: "tool-schema",
    description:
      "校验 post_message / bb_patch / bb_list / manage_task / inbox_save_plan / create_wakeup 全部布尔字段显式导出 type: boolean，并验证运行时拦截字符串伪布尔值。",
    tags: ["schema", "boolean", "tools", "regression"],
    supportsLive: false,
    async run() {
      const grader = new CodeGrader();
      const baseDeps: Partial<PipaToolsDeps> = {
        inbox: {} as PipaToolsDeps["inbox"],
        wakeups: {} as PipaToolsDeps["wakeups"],
        dispatch: async () => {
          throw new Error("not used");
        },
        conciergeState: { threadId: "concierge" } as PipaToolsDeps["conciergeState"],
      };
      const registry = createPipaTools(baseDeps as PipaToolsDeps);

      const booleanChecks: Array<{ tool: string; path: string[]; prop?: JsonSchemaProperty }> = [
        { tool: "post_message", path: ["notify"] },
        { tool: "post_message", path: ["last_message"] },
        { tool: "bb_patch", path: ["replace_all"] },
        { tool: "bb_list", path: ["include_preview"] },
        { tool: "manage_task", path: ["requiresHumanReview"] },
        { tool: "inbox_save_plan", path: ["proposedActions", "items", "needsHumanDecision"] },
        { tool: "inbox_save_plan", path: ["proposedActions", "items", "requiresHumanReview"] },
        {
          tool: "inbox_save_plan",
          path: ["proposedActions", "items", "stages", "items", "tasks", "items", "requiresHumanReview"],
        },
        { tool: "create_wakeup", path: ["conditionConfig", "wakeOnBlocked"] },
      ];

      let allBooleansTyped = true;
      const missingOrWrong: string[] = [];
      for (const item of booleanChecks) {
        const tool = registry.byName.get(item.tool);
        let cur = tool?.parameters as JsonSchemaProperty | undefined;
        for (const seg of item.path) {
          if (!cur) break;
          if (seg === "items") cur = cur.items;
          else cur = cur.properties?.[seg];
        }
        if (cur?.type !== "boolean") {
          allBooleansTyped = false;
          missingOrWrong.push(`${item.tool}.${item.path.join(".")}=${String(cur?.type)}`);
        }
      }

      grader.check(
        "boolean_schema_explicit",
        allBooleansTyped,
        allBooleansTyped
          ? "全部 9 处核心工具布尔字段均显式声明 type: boolean"
          : `存在未显式声明 boolean 的字段: ${missingOrWrong.join(", ")}`,
      );

      // 校验除已知开放字典外不存在无类型字段
      const untyped: string[] = [];
      const walk = (schema: JsonSchemaProperty, path: string) => {
        if (schema.type === "object" && schema.properties) {
          for (const [k, prop] of Object.entries(schema.properties)) {
            if (!prop.type && !prop.anyOf) untyped.push(`${path}.${k}`);
            walk(prop, `${path}.${k}`);
          }
        } else if (schema.type === "array" && schema.items) {
          walk(schema.items, `${path}[]`);
        }
      };
      for (const tool of registry.all) {
        walk(tool.parameters as JsonSchemaProperty, tool.name);
      }
      const allowedUntyped = new Set([
        "external_action.params",
        "http_request.headers",
        "watch_url.condition",
        "watch_url.headers",
      ]);
      const unexpectedUntyped = untyped.filter((f) => !allowedUntyped.has(f));
      grader.check(
        "no_unexpected_untyped_fields",
        unexpectedUntyped.length === 0,
        unexpectedUntyped.length === 0
          ? "未发现预期之外的无类型工具参数字段"
          : `发现意外无类型字段: ${unexpectedUntyped.join(", ")}`,
      );

      // 运行时防御校验：字符串 "true"/"false" 必须被 post_message 拒绝
      const postMessage = registry.byName.get("post_message")!;
      const fakeApi = {
        conversationId: 1,
        snapshot: async () => ({ kind: "concierge" }),
      } as unknown as Parameters<typeof postMessage.execute>[1];
      const fakeCtx = {} as Parameters<typeof postMessage.execute>[2];

      const badNotify = (await postMessage.execute(
        { body: "hello", notify: "true" as unknown as boolean },
        fakeApi,
        fakeCtx,
      )) as { isError?: boolean; output?: Array<{ text?: string }> };
      const badLast = (await postMessage.execute(
        { body: "hello", last_message: "false" as unknown as boolean },
        fakeApi,
        fakeCtx,
      )) as { isError?: boolean; output?: Array<{ text?: string }> };

      grader.check(
        "runtime_rejects_string_boolean",
        Boolean(badNotify.isError) &&
          (badNotify.output?.[0]?.text ?? "").includes("INVALID_TOOL_ARGS") &&
          Boolean(badLast.isError) &&
          (badLast.output?.[0]?.text ?? "").includes("INVALID_TOOL_ARGS"),
        "post_message 运行时正确拒绝字符串形式布尔参数并返回 INVALID_TOOL_ARGS",
      );

      return {
        assertions: grader.build(),
        executionKind: "offline_harness",
      };
    },
  },
  {
    id: "tool-schema-complex-args-e2e",
    title: "复杂嵌套对象/数组与布尔开关端到端工具调用落盘",
    category: "tool-schema",
    description:
      "在真实 Orchestrator 会话中调用 bb_patch(replace_all: true) 与 create_wakeup(conditionConfig.wakeOnBlocked: true)，核验 SQLite 与 Blackboard 最终可观测状态。",
    tags: ["schema", "complex-args", "bb_patch", "wakeup", "e2e"],
    supportsLive: true,
    async run(ctx) {
      const grader = new CodeGrader();
      const nowMs = Date.parse("2027-01-02T09:00:00+08:00");
      let targetTaskId = "";
      let initialVersionToken = "";

      const { models, modelRef, executionKind } = resolveEvalModels(ctx, (req) => {
        const last = req.messages.findLast((m) => m.role !== "system");
        if (last?.role === "user") {
          return {
            toolCalls: [
              {
                id: "tc-patch-all",
                name: "bb_patch",
                arguments: {
                  uri: "bb://scratch/eval-complex.md",
                  old_text: "TODO",
                  new_text: "DONE",
                  replace_all: true,
                  if_version: initialVersionToken,
                },
              },
              {
                id: "tc-wakeup-bool",
                name: "create_wakeup",
                arguments: {
                  title: "复杂参数唤醒校验",
                  instructionMd: "目标任务完成后汇总状态",
                  targetKind: "global_chat",
                  kind: "condition",
                  conditionType: "until_tasks",
                  conditionConfig: {
                    taskIds: [targetTaskId],
                    targetState: "done",
                    wakeOnBlocked: true,
                  },
                },
              },
            ],
            usage: { input: 420, output: 140, cacheRead: 1200, cacheWrite: 0, costUsd: 0.0024 },
          };
        }
        return {
          text: "已完成批量替换并注册条件唤醒。",
          usage: { input: 260, output: 45, cacheRead: 1500, cacheWrite: 0, costUsd: 0.0014 },
        };
      });

      const orch = await PipaLocalOrchestrator.open({
        dbPath: ":memory:",
        masterSecret: EVAL_MASTER_SECRET,
        now: () => nowMs,
        defaultModel: modelRef,
        modelsForProject: () => models,
      });

      try {
        const { rpc } = createEvalRpcClient(orch);
        const task = await rpc("tasks.create", {
          title: "复杂工具参数验证目标任务",
          dispatchMode: "backlog_only",
        });
        targetTaskId = task.id;

        const written = await orch.bb.write({
          uri: "bb://scratch/eval-complex.md",
          projectId: "personal-ops",
          title: "批量替换文档",
          body: "- TODO 第一项\n- TODO 第二项\n",
          updatedBy: "human",
        });
        initialVersionToken = written.ok ? (written.entry.versionToken ?? "") : "";

        const receipt = await rpc("chat.send", {
          threadId: "concierge",
          text:
            `请执行两项操作：\n` +
            `1. 使用 bb_patch 将 bb://scratch/eval-complex.md（if_version="${initialVersionToken}"）中所有 "TODO" 替换为 "DONE"（必须传 replace_all: true）；\n` +
            `2. 使用 create_wakeup 创建 kind="condition"、conditionType="until_tasks"、targetKind="global_chat" 的条件唤醒，监听 taskIds=["${targetTaskId}"] 且 wakeOnBlocked=true。`,
          wait: true,
        });

        const doc = await orch.bb.read("bb://scratch/eval-complex.md");
        const docBody = doc?.entry.body ?? "";
        grader.check(
          "bb_patch_replace_all_persisted",
          !docBody.includes("TODO") && docBody.includes("DONE 第一项") && docBody.includes("DONE 第二项"),
          "bb_patch(replace_all: true) 已将文档全部匹配项持久化替换",
          { expected: "无 TODO 且两处均为 DONE", actual: docBody },
        );

        const wakeups = await rpc("wakeups.list", { status: "active" });
        const matched = wakeups.find(
          (w) =>
            w.kind === "condition" &&
            w.conditionType === "until_tasks" &&
            Array.isArray(w.conditionConfig?.taskIds) &&
            (w.conditionConfig.taskIds as string[]).includes(targetTaskId) &&
            w.conditionConfig?.wakeOnBlocked === true,
        );
        grader.check(
          "create_wakeup_nested_boolean_persisted",
          Boolean(matched),
          matched
            ? `条件唤醒已落盘 (id=${matched.id}, wakeOnBlocked=true)`
            : "未在 SQLite wakeups 中找到包含 wakeOnBlocked=true 的目标条件唤醒",
        );

        const usage = await aggregateTraceUsage(orch.db, ["concierge"]);
        return {
          assertions: grader.build(),
          usage,
          executionKind,
          subjectiveSample: {
            scenario: "执行批量文档替换并注册带布尔配置的条件唤醒",
            assistantOutput: receipt.answerText ?? "",
            observations: [
              `bb_entries rev=${doc?.entry.rev ?? 0}`,
              `active wakeups=${wakeups.length}`,
            ],
          },
        };
      } finally {
        await orch.close();
      }
    },
  },
];
