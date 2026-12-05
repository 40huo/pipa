import { expect, open, test } from "nsh/test";

export interface DaemonFixture {
  desktopSocket: string;
  missingSocket: string;
  daemonSocket: string;
  nextVault: string;
  firstTaskId: string;
  nextTaskId: string;
  pid: number;
}

export function testDaemon(fixture: DaemonFixture) {
  test("real socket: first connection failure does not enter setup or the workspace", async () => {
    const app = await open("./src/test-entry-daemon.tsx", {
      platform: "macos", width: 1160, height: 740,
      host: { params: { ...fixture, desktopSocket: fixture.missingSocket } },
    });
    await app.waitFor("text:无法连接后台服务");
    expect(app.shows("id:startup-retry-btn")).toBe(true);
    expect(app.shows("id:nav-chat")).toBe(false);
    expect(app.shows("id:setup-vault-input")).toBe(false);
  });

  test("real daemon: reconnect, lost write receipts, and external Vault switch", async () => {
    const app = await open("./src/test-entry-daemon.tsx", {
      platform: "macos", width: 1160, height: 740, reducedMotion: true,
      host: { params: { ...fixture } },
    });
    await app.waitFor(`text:后台 PID ${fixture.pid}`);
    await app.waitFor("text:vault-a");
    await app.type("id:chat-composer-input", "desktop ipc check");
    await app.press("id:chat-send-btn");
    await app.waitFor("text:收到：desktop ipc check");
    expect(app.shows("text:临时流式片段")).toBe(false);

    await app.type("id:chat-composer-input", "chat receipt check");
    await app.press("id:chat-send-btn");
    await app.waitFor("text:收到：chat receipt check");
    await app.type("id:chat-composer-input", "unknown receipt check");
    await app.press("id:chat-send-btn");
    await app.waitFor("text:发送结果待确认", { timeout: 12_000 });
    expect(app.value("id:chat-composer-input")).toBe("");

    await app.press("id:nav-schedules");
    await app.press("id:schedule-run-receipt-test");
    await app.waitFor("text:已立即触发日程");
    await app.press("id:nav-tasks");
    await app.press("id:tasks-new-btn");
    await app.type("id:new-task-title-input", "Receipt task");
    await app.press("id:new-task-dispatch-toggle");
    await app.press("id:new-task-submit-btn");
    await app.waitFor("text:已创建任务");

    await app.press(`id:task-row-${fixture.firstTaskId}`);
    await app.press("id:task-detail-tabs-note");
    await app.waitFor("text:Vault A note");
    await app.press("id:fixture-reread-task");
    await app.press("id:fixture-switch-vault");
    await app.waitFor("text:vault-b");
    await app.waitFor(`id:task-row-${fixture.nextTaskId}`);
    expect(app.shows("text:Vault A note")).toBe(false);
    await app.press(`id:task-row-${fixture.nextTaskId}`);
    await app.waitFor("text:Vault B note");
    await app.press("id:nav-review");
    await app.waitFor("id:review-edit");
    await app.press("id:review-target-memory");
    await app.press("id:review-edit");
    await app.type("id:review-editor", "desktop review smoke marker");
    await app.press("id:review-save");
    await app.waitFor("text:文档已保存");
    await app.press("id:review-tab-audit");
    await app.waitFor("text:meta.save");
    await app.press("id:nav-chat");
    await app.waitFor("id:chat-composer-input");
    expect(app.shows("text:收到：desktop ipc check")).toBe(false);
  }, 45_000);
}
