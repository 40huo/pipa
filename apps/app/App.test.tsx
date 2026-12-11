import { expect, open, test } from "nsh/test";

const desktop = { platform: "macos", width: 1160, height: 740 } as const;
const mobileIos = { platform: "ios", width: 390, height: 844 } as const;
const mobileAndroid = { platform: "android", width: 360, height: 800 } as const;

test("desktop: Now 审批 Action Gate -> 项目直连对话 -> 定时日程 -> 黑板编辑 -> Live 接管", async () => {
  const app = await open("./src/test-entry.tsx", desktop);
  await app.waitFor("id:gate-card-gate-mail-1");

  // 1. Now 页一键批准 Action Gate
  await app.press("id:gate-approve-gate-mail-1");
  await app.waitFor("text:当前无待审批动作");

  // 2. Projects 页直连项目主管对话
  await app.press("id:nav-projects");
  await app.waitFor("id:proj-item-tokyo-trip");
  await app.press("id:proj-item-tokyo-trip");
  await app.type("id:project-chat-input", "把机票时间同步到黑板");
  await app.press("id:project-chat-send");
  await app.waitFor("text:/已纳入项目黑板并安排执行/");

  // 3. Schedules 页创建夜间 BTC 监控日程并切换启停
  await app.press("id:nav-schedules");
  await app.waitFor("id:sched-card-sched-btc");
  await app.type("id:sched-title-input", "每周五汇总账单");
  await app.press("id:sched-create-btn");
  await app.waitFor("text:每周五汇总账单");
  await app.press("id:sched-toggle-sched-btc");
  await app.waitFor("text:paused");

  // 4. Blackboard 页全局检索并 CAS 原子保存
  await app.press("id:nav-blackboard");
  await app.waitFor("id:bb-hit-bb://knowledge/flight-nh962.md");
  await app.press("id:bb-hit-bb://knowledge/flight-nh962.md");
  await app.press("id:bb-save-btn");
  await app.waitFor("text:/rev 2/");

  // 5. Live 页切换 L3 接管与 Teach-a-Task 录制并沉淀 Skill 到黑板
  await app.press("id:nav-live");
  await app.waitFor("id:live-takeover-btn");
  await app.press("id:live-takeover-btn");
  await app.waitFor("text:/L3 人工接管控制中/");
  await app.press("id:live-teach-btn");
  await app.waitFor("text:示教录制中");
  await app.press("id:live-teach-btn");
  await app.waitFor("text:旁观模式");
  await app.press("id:nav-blackboard");
  await app.waitFor("id:bb-hit-bb://skills/demo-skill.md");

  // 6. 打开设置中心：配置模型 API（预设 + API Key + 测试探测 + 保存生效 + OAuth 占位 + 后端/Edge 切换）
  await app.press("id:open-settings-btn");
  await app.waitFor("text:设置中心");
  await app.press("id:llm-preset-deepseek");
  await app.type("id:llm-apikey-input", "sk-deepseek-demo-9988");
  await app.press("id:llm-test-btn");
  await app.waitFor("text:/连接成功/");
  await app.press("id:llm-save-btn");
  await app.waitFor("text:/sk-d\\.\\.\\.9988/");

  // 验证 OAuth 登录占位提示
  await app.press("id:llm-auth-mode-oauth");
  await app.waitFor("text:OAuth 一键登录即将开放");

  // 切换到后端与 Edge 节点标签页
  await app.press("id:settings-tab-connection");
  await app.waitFor("text:/mac-local/");
  await app.press("id:preset-cf-btn");
  await app.press("id:settings-close-btn");
});

test("mobile (iOS): 响应式底部导航 + 移动端一键审批与五视图切换", async () => {
  const app = await open("./src/test-entry.tsx", mobileIos);
  await app.waitFor("id:gate-card-gate-mail-1");
  expect(app.shows("id:nav-now")).toBe(true);
  expect(app.shows("id:nav-schedules")).toBe(true);

  await app.press("id:gate-reject-gate-mail-1");
  await app.waitFor("text:当前无待审批动作");

  await app.press("id:nav-schedules");
  await app.waitFor("text:夜间每小时监控 BTC 走势");
});

test("mobile (Android): 响应式底部导航 + Omni-Capture 随手抛进项目", async () => {
  const app = await open("./src/test-entry.tsx", mobileAndroid);
  await app.waitFor("id:omni-capture-input");
  await app.type("id:omni-capture-input", "明天上午提醒我复盘周报");
  await app.press("id:omni-capture-send");
  await app.waitFor("text:/已纳入项目黑板并安排执行/");
});
