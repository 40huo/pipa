import { describe, expect, test } from "bun:test";
import { createPipaTools, type PipaToolsDeps } from "../src/pi-adapter/tools.ts";

interface JsonSchemaProperty {
  type?: string;
  description?: string;
  anyOf?: unknown[];
  properties?: Record<string, JsonSchemaProperty>;
  items?: JsonSchemaProperty;
  required?: string[];
}

function getObjectSchema(toolName: string, deps: Partial<PipaToolsDeps>): JsonSchemaProperty {
  const registry = createPipaTools(deps as PipaToolsDeps);
  const tool = registry.byName.get(toolName);
  expect(tool, `未找到工具 ${toolName}`).toBeDefined();
  return tool!.parameters as JsonSchemaProperty;
}

describe("内置工具参数 JSON Schema 约束", () => {
  const baseDeps: Partial<PipaToolsDeps> = {
    inbox: {} as PipaToolsDeps["inbox"],
    wakeups: {} as PipaToolsDeps["wakeups"],
    dispatch: async () => {
      throw new Error("not used");
    },
    conciergeState: { threadId: "concierge" } as PipaToolsDeps["conciergeState"],
  };

  test("post_message / bb_patch / bb_list 的布尔开关显式导出 type: boolean 且保持可选", () => {
    const cases: Array<{ tool: string; fields: string[] }> = [
      { tool: "post_message", fields: ["notify", "last_message"] },
      { tool: "bb_patch", fields: ["replace_all"] },
      { tool: "bb_list", fields: ["include_preview"] },
    ];

    for (const { tool, fields } of cases) {
      const schema = getObjectSchema(tool, baseDeps);
      expect(schema.type).toBe("object");
      const required = new Set(schema.required ?? []);
      for (const field of fields) {
        const prop = schema.properties?.[field];
        expect(prop, `${tool}.${field} 缺失`).toBeDefined();
        expect(prop?.type, `${tool}.${field} 应导出 type: "boolean"`).toBe("boolean");
        expect(required.has(field), `${tool}.${field} 应保持可选`).toBe(false);
      }
    }
  });

  test("工作流工具布尔开关显式导出 type: boolean，动态对象字段保留无静态类型约束", () => {
    const manageTask = getObjectSchema("manage_task", baseDeps);
    expect(manageTask.properties?.requiresHumanReview?.type).toBe("boolean");

    const savePlan = getObjectSchema("inbox_save_plan", baseDeps);
    const actionItem = savePlan.properties?.proposedActions?.items;
    expect(actionItem?.properties?.needsHumanDecision?.type).toBe("boolean");
    expect(actionItem?.properties?.requiresHumanReview?.type).toBe("boolean");
    expect(
      actionItem?.properties?.stages?.items?.properties?.tasks?.items?.properties?.requiresHumanReview?.type,
    ).toBe("boolean");

    const createWakeup = getObjectSchema("create_wakeup", baseDeps);
    expect(createWakeup.properties?.conditionConfig?.properties?.wakeOnBlocked?.type).toBe("boolean");

    const registry = createPipaTools(baseDeps as PipaToolsDeps);
    const untypedFields: string[] = [];
    const walk = (schema: JsonSchemaProperty, path: string) => {
      if (schema.type === "object" && schema.properties) {
        for (const [key, prop] of Object.entries(schema.properties)) {
          if (!prop.type && !prop.anyOf) untypedFields.push(`${path}.${key}`);
          walk(prop, `${path}.${key}`);
        }
      } else if (schema.type === "array" && schema.items) {
        walk(schema.items, `${path}[]`);
      }
    };
    for (const tool of registry.all) {
      walk(tool.parameters as JsonSchemaProperty, tool.name);
    }
    expect(untypedFields.sort()).toEqual([
      "external_action.params",
      "http_request.headers",
      "watch_url.condition",
      "watch_url.headers",
    ]);
  });

  test("post_message 执行层保留布尔值运行时防御性校验及中文报错文案", async () => {
    const registry = createPipaTools(baseDeps as PipaToolsDeps);
    const postMessage = registry.byName.get("post_message")!;
    const fakeApi = {
      conversationId: 1,
      snapshot: async () => ({ kind: "concierge" }),
    } as unknown as Parameters<typeof postMessage.execute>[1];
    const fakeCtx = {} as Parameters<typeof postMessage.execute>[2];

    const notifyRes = await postMessage.execute(
      { body: "测试", notify: "true" as unknown as boolean },
      fakeApi,
      fakeCtx,
    );
    expect(notifyRes).toMatchObject({
      isError: true,
      output: [{ type: "text", text: "INVALID_TOOL_ARGS：notify 必须是布尔值" }],
    });

    const lastMsgRes = await postMessage.execute(
      { body: "测试", last_message: "false" as unknown as boolean },
      fakeApi,
      fakeCtx,
    );
    expect(lastMsgRes).toMatchObject({
      isError: true,
      output: [{ type: "text", text: "INVALID_TOOL_ARGS：last_message 必须是布尔值" }],
    });
  });
});
