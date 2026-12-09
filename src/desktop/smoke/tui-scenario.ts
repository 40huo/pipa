import { expect, open, test } from "nsh/test";

// NSH TUI 单字符格约 8×16pt；960×576 对应 120×36 真实终端视口。
const terminal120 = { width: 960, height: 576 } as const;

export function testTuiAdaptation(exportDest: string) {
  test("terminal: setup hides native folder picker and connects by typed path", async () => {
    const app = await open("./src/test-entry-setup.tsx", terminal120);
    await app.waitFor("text:欢迎使用 pipa");
    expect(app.shows("id:setup-pick-folder-btn")).toBe(false);
    expect(app.shows("text:登录时打开 pipa App")).toBe(false);
    await app.type("id:setup-vault-input", "/tmp/pipa-tui-vault");
    await app.press("id:setup-connect-btn");
    await app.waitFor("id:nav-chat");
    expect(app.shows("id:sidebar-quick-menu")).toBe(true);
  });

  test("terminal: settings uses path dialog to switch vault and hides macOS-only controls", async () => {
    const app = await open("./src/test-entry-ready.tsx", terminal120);
    await app.waitFor("id:nav-settings");
    await app.press("id:nav-settings");
    await app.waitFor("id:settings-switch-vault-btn");
    expect(app.shows("text:在 Finder 中显示")).toBe(false);
    expect(app.shows("id:settings-launch-login-toggle")).toBe(false);
    expect(app.shows("text:系统通知权限")).toBe(false);
    expect(app.shows("text:/退出终端（Ctrl\\+C）/")).toBe(true);

    await app.press("id:settings-switch-vault-btn");
    await app.waitFor("id:settings-switch-vault-dialog");
    await app.clear("id:settings-switch-vault-input");
    await app.type("id:settings-switch-vault-input", "/tmp/pipa-switched-from-tui");
    await app.press("id:settings-switch-vault-confirm");
    await app.waitFor("text:已切换 Vault");
    expect(app.shows("id:settings-switch-vault-dialog")).toBe(false);
    expect(app.shows("text:/pipa-switched-from-tui/")).toBe(true);
  });

  test("terminal: tasks compact filters and artifact export path dialog", async () => {
    const app = await open("./src/test-entry-ready.tsx", terminal120);
    await app.waitFor("id:nav-tasks");
    await app.press("id:nav-tasks");
    await app.waitFor("id:tasks-new-btn");
    expect(app.shows("text:待审")).toBe(true);
    expect(app.shows("text:进行")).toBe(true);

    await app.waitFor("id:task-row-task-101");
    await app.press("id:task-row-task-101");
    await app.waitFor("id:task-detail-tabs-artifacts");
    await app.press("id:task-detail-tabs-artifacts");
    await app.waitFor("id:artifact-export-summary.md");
    await app.press("id:artifact-export-summary.md");
    await app.waitFor("id:artifact-export-dialog");
    await app.clear("id:artifact-export-path-input");
    await app.type("id:artifact-export-path-input", exportDest);
    await app.press("id:artifact-export-confirm");
    await app.waitFor("text:产物已导出");
    expect(app.shows("id:artifact-export-dialog")).toBe(false);
  });
}
