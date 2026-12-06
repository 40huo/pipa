import { expect, open, test } from "nsh/test";

const desktop = { platform: "macos", width: 1160, height: 740 } as const;

test("client: isolated stores, transcript recovery, watermarks and reconnect", async () => {
  const app = await open("./src/test-entry-client.tsx", desktop);
  await app.waitFor("text:/client cases (passed|failed)/");
  expect(app.shows("text:client cases passed")).toBe(true);
});

test("setup: chooses vault path and enters main workspace", async () => {
  const app = await open("./src/test-entry-setup.tsx", desktop);
  await app.waitFor("text:欢迎使用 pipa");
  await app.type("id:setup-vault-input", "/tmp/pipa-custom-vault");
  await app.press("id:setup-connect-btn");
  await app.waitFor("id:nav-chat");
  expect(app.shows("id:nav-decisions")).toBe(true);
  expect(app.shows("id:nav-tasks")).toBe(true);
});

test("decisions: triage multi-select, concurrency conflict refresh, linked task and artifact preview", async () => {
  const app = await open("./src/test-entry-ready.tsx", desktop);
  await app.waitFor("id:nav-decisions");
  await app.press("id:nav-decisions");
  await app.waitFor("id:decision-list-dec-triage-1");

  // 1. Triage multi-select + dropRest
  await app.press("id:decision-list-dec-triage-1");
  await app.waitFor("id:triage-opt-0");
  await app.press("id:triage-opt-0");
  await app.press("id:triage-drop-rest-toggle");
  await app.press("id:decision-submit-btn");
  await app.waitFor("text:已回答");

  // 2. Multi-client conflict resolution (DECISION_ALREADY_RESOLVED)
  await app.press("id:decision-list-dec-conflict-1");
  await app.waitFor("id:decision-opt-0");
  await app.press("id:decision-opt-0");
  await app.press("id:decision-submit-btn");
  await app.waitFor("text:/已由 TUI 处理/");

  // 3. Jump to linked task and preview artifact
  await app.press("id:decision-list-dec-ask-1");
  await app.waitFor("id:decision-open-task-btn");
  await app.press("id:decision-open-task-btn");
  await app.waitFor("id:task-detail-tabs-artifacts");
  await app.press("id:task-detail-tabs-artifacts");
  await app.waitFor("id:artifact-preview-summary.md");
  await app.press("id:artifact-preview-summary.md");
  await app.waitFor("text:/本周工作台验收总结/");
});

test("archive: preview then move completed task", async () => {
  const app = await open("./src/test-entry-ready.tsx", desktop);
  await app.waitFor("id:nav-tasks");
  await app.press("id:nav-tasks");
  await app.press("id:tasks-archive-btn");
  await app.waitFor("text:可归档 1 项任务");
  await app.press("id:tasks-archive-confirm");
  await app.waitFor("text:已归档 1 项任务");
  expect(app.shows("id:task-row-task-archive-fixture")).toBe(false);
});

test("webhook: save masked address, send test, and clear", async () => {
  const app = await open("./src/test-entry-ready.tsx", desktop);
  await app.waitFor("id:nav-settings");
  await app.press("id:nav-settings");
  await app.waitFor("id:webhook-url");
  await app.type("id:webhook-url", "https://example.invalid/private-fixture");
  await app.press("id:webhook-save");
  await app.waitFor("text:已配置 · example.invalid");
  await app.press("id:webhook-test");
  await app.waitFor("text:Webhook 测试已发送");
  await app.press("id:webhook-clear");
  await app.waitFor("text:Webhook 地址已清除");
  expect(app.shows("id:settings-rotate-router-btn")).toBe(true);
});

test("tasks: toggle allow_worker_done option in task detail", async () => {
  const app = await open("./src/test-entry-ready.tsx", desktop);
  await app.waitFor("id:nav-tasks");
  await app.press("id:nav-tasks");
  await app.waitFor("id:task-allow-done-toggle");
  await app.press("id:task-allow-done-toggle");
  await app.waitFor("text:/已在本任务开启/");
});

test("management: create role with allowDone and toggle local trust", async () => {
  const app = await open("./src/test-entry-ready.tsx", desktop);
  await app.waitFor("id:nav-management");
  await app.press("id:nav-management");
  await app.waitFor("id:management-role-edit-generalist");
  await app.press("id:management-new-role");
  await app.type("id:management-role-name", "finance");
  await app.type("id:management-role-description", "金融数据监控");
  await app.press("id:management-role-allow-done");
  await app.type("id:management-role-body", "查询行情并输出摘要");
  await app.press("id:management-save");
  await app.waitFor("id:management-role-edit-finance");
  expect(app.shows("text:允许自完成 (done)")).toBe(true);
});

test("review: edit document, apply proposal, and inspect audit", async () => {
  const app = await open("./src/test-entry-ready.tsx", desktop);
  await app.waitFor("id:nav-review");
  await app.press("id:nav-review");
  await app.waitFor("id:review-edit");
  await app.press("id:review-edit");
  await app.waitFor("id:review-editor");
  await app.type("id:review-editor", "人工补充规则");
  await app.press("id:review-save");
  await app.waitFor("text:文档已保存");
  await app.press("id:review-tab-proposals");
  await app.waitFor("id:proposal-review.md");
  await app.press("id:review-edit");
  await app.press("id:review-save");
  await app.waitFor("text:提案已归档");
  await app.waitFor("text:暂无待审提案");
  await app.press("id:review-tab-audit");
  await app.waitFor("text:proposal.apply");
  await app.type("id:audit-search", "meta.save");
  await app.waitFor("text:meta.save");
  expect(app.shows("text:proposal.apply")).toBe(false);
});

test("schedules: 30-minute one-shot & weekday presets, preview, save, and toggle", async () => {
  const app = await open("./src/test-entry-ready.tsx", desktop);
  await app.waitFor("id:nav-schedules");
  await app.press("id:nav-schedules");
  await app.waitFor("id:schedules-new-btn");

  // 30 分钟后 preset
  await app.press("id:schedules-new-btn");
  await app.waitFor("id:schedule-preset-30m");
  await app.press("id:schedule-preset-30m");
  await app.waitFor("text:/触发预览 \\(Asia\\/Shanghai\\)/");
  await app.press("id:schedule-save-btn");
  await app.waitFor("text:30 分钟后提醒");

  // Toggle existing weekday-review schedule
  await app.press("id:schedule-toggle-weekday-review");
  await app.waitFor("text:已停用");
});

test("chat: work process is collapsed by default and reveals compact activity rows", async () => {
  const app = await open("./src/test-entry-ready.tsx", desktop);
  const work = "id:chat-work-process";
  const status = "id:chat-tool-c1";
  const read = "id:chat-tool-c2";
  const edit = "id:chat-tool-c3";
  const reply = "text:/已为你梳理当前工作台状态/";
  await app.waitFor(work);
  await app.waitFor(reply);
  expect(app.accessibility(work)?.expanded).toBe(false);
  expect(app.layout(work)!.height).toBeLessThanOrEqual(28);
  expect(app.shows("text:工作了 3 秒")).toBe(true);
  expect(app.shows("text:3 次工具调用")).toBe(true);
  expect(app.shows("text:1 次失败")).toBe(true);
  expect(app.shows("text:思考过程")).toBe(false);
  expect(app.shows(status)).toBe(false);

  await app.press(work);
  await app.waitFor(status);
  await app.waitFor(read);
  await app.waitFor(edit);
  expect(app.layout(status)!.y).toBeLessThan(app.layout(read)!.y);
  expect(app.layout(read)!.y).toBeLessThan(app.layout(edit)!.y);
  expect(app.shows("text:/编辑.*50-Tasks/next.md/")).toBe(true);
  expect(app.shows("text:失败 · 4 ms")).toBe(true);
  expect(app.layout(read)!.height).toBeLessThanOrEqual(28);
  expect(app.shows("text:找不到笔记")).toBe(false);
  await app.press("text:思考过程");
  await app.waitFor("text:/先汇总待决和进行中任务/");
  await app.press("text:思考过程");

  await app.press(read);
  await app.waitFor("text:错误输出");
  await app.waitFor("text:找不到笔记");
  expect(app.shows("text:参数")).toBe(true);
  expect(app.shows("text:返回结果")).toBe(false);

  await app.press(read);
  await app.waitUntil(() => !app.shows("text:找不到笔记"));
  await app.press(status);
  await app.waitFor("text:返回结果");
  expect(app.shows("text:参数")).toBe(false);
  await app.press(work);
  await app.waitUntil(() => !app.shows(status));
  expect(app.shows(reply)).toBe(true);
  expect(app.accessibility(work)?.expanded).toBe(false);
});

test("chat & workspace: slash command popover, multi-step streaming, Router custom name, draft focus, model Select, CommandPalette, and Settings theme", async () => {
  const app = await open("./src/test-entry-ready.tsx", desktop);
  await app.waitFor("id:chat-composer-input");

  // 输入斜杠触发补全，筛选后用鼠标插入。
  expect(app.shows("id:chat-slash-btn")).toBe(false);
  expect(app.shows("id:chat-rotate-btn")).toBe(false);
  await app.type("id:chat-composer-input", "/");
  await app.waitFor("text:可用命令");
  await app.waitFor("text:/intake");
  await app.type("id:chat-composer-input", "in");
  expect(app.shows("id:chat-slash-review")).toBe(false);
  await app.press("id:chat-slash-intake");
  expect(app.value("id:chat-composer-input")).toBe("/intake ");
  await app.keyboard.press("enter");
  await app.waitFor("text:/收到：「\\/intake」/");

  // Send message, receive multi-step assistant response, and ensure busy/thinking clears cleanly
  await app.type("id:chat-composer-input", "帮我查看今日进度");
  await app.keyboard.press("enter");
  await app.waitFor("text:/帮我查看今日进度/");
  await app.waitFor("text:/收到：「帮我查看今日进度」/");
  await app.waitFor("text:/已同步后台工作台/");
  expect(app.shows("text:pipa Router")).toBe(true);
  expect(app.shows("id:chat-abort-btn")).toBe(false);
  expect(app.shows("text:/正在等待模型响应/")).toBe(false);

  // Preserve typed draft
  await app.type("id:chat-composer-input", "草稿保留测试");
  expect(app.value("id:chat-composer-input")).toBe("草稿保留测试");

  // Switch model via Select
  await app.press("id:chat-model-select");
  await app.waitFor("text:GPT-5");
  await app.press("text:GPT-5");
  await app.waitFor("text:GPT-5");

  // Open CommandPalette, select "前往：设置与后台服务", customize Router name & theme, then verify back in Chat
  await app.press("id:command-palette-trigger");
  await app.waitFor("id:command-palette-dialog");
  await app.waitFor("text:前往：设置与后台服务");
  await app.press("text:前往：设置与后台服务");
  await app.waitFor("id:settings-theme-segmented-dark");
  await app.press("id:settings-theme-segmented-dark");
  await app.press("id:settings-theme-segmented-light");
  await app.type("id:settings-router-name-input", "小派");
  await app.press("id:nav-chat");
  await app.waitFor("text:小派");
});

test("chat: keyboard completion, dismissal, newline and IME composition", async () => {
  const app = await open("./src/test-entry-ready.tsx", desktop);
  const input = "id:chat-composer-input";
  await app.waitFor(input);

  await app.type(input, "/");
  await app.waitFor("id:chat-slash-review");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  expect(app.value(input)).toBe("/review ");
  expect(app.shows("id:chat-slash-suggestions")).toBe(false);

  await app.clear(input);
  await app.type(input, "/");
  await app.keyboard.press("up");
  await app.keyboard.press("tab");
  expect(app.value(input)).toBe("/review ");

  await app.clear(input);
  await app.type(input, "/");
  await app.keyboard.press("escape");
  expect(app.value(input)).toBe("/");
  expect(app.shows("id:chat-slash-suggestions")).toBe(false);
  await app.type(input, "unknown");
  await app.waitFor("text:没有匹配的命令");
  await app.keyboard.press("enter");
  await app.waitFor("text:/收到：「\\/unknown」/");

  await app.type(input, "第一行");
  await app.keyboard.press("shift+enter");
  await app.type(input, "第二行");
  expect(app.value(input)).toBe("第一行\n第二行");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.value(input) === "");
  await app.waitFor("text:/收到：「第一行/");

  await app.compose(input, "nihao");
  await app.keyboard.press("enter");
  expect(app.shows("id:chat-abort-btn")).toBe(false);
  await app.compose(input, "");
});
