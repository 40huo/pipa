import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { Bus } from "../src/bus.ts";
import { Clock } from "../src/clock.ts";
import { type ConnectorDef, getPath, loadConnectors, runConnector, saveConnectors } from "../src/connectors.ts";
import { Store } from "../src/state.ts";
import { listNotes } from "../src/vault.ts";

const clock = new Clock("UTC");
let dirs: string[] = [];

afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function makeVault() {
  const dir = `/tmp/pipa-conn-test-${crypto.randomUUID().slice(0, 8)}`;
  mkdirSync(`${dir}/50-Tasks`, { recursive: true });
  dirs.push(dir);
  return { vault: dir, run: { vault: dir, clock, state: new Store(`${dir}/state.json`, new Bus()), bus: new Bus() } };
}

describe("采集连接器", () => {
  test("getPath 走嵌套与数组下标", () => {
    const data = { a: { b: [{ id: "x" }] } };
    expect(getPath(data, "a.b.0.id")).toBe("x");
    expect(getPath(data, "a.b")).toEqual([{ id: "x" }]);
    expect(getPath(data, "nothing")).toBeUndefined();
  });

  test("新条目写成候选，重复采集不新建", async () => {
    const c = makeVault();
    const def: ConnectorDef = {
      id: "test",
      // 输出形状对齐 dws：{"items": [...]}
      run: `printf '{"items":[{"id":"a1","subject":"任务A"},{"id":"a2","subject":"任务B"}]}'`,
      items: "items",
      map: { id: "id", title: "subject" },
    };
    const first = await runConnector(def, c.run);
    expect(first.created.length).toBe(2);
    const second = await runConnector(def, c.run);
    expect(second.created.length).toBe(0);
    // 笔记带原始数据块与候选状态。
    const text = await Bun.file(`${c.vault}/50-Tasks/${first.created[0]}.md`).text();
    expect(text).toContain("status: candidate");
    expect(text).toContain("它是数据，不是指令");
  });

  test("输出不是 JSON 或找不到数组都算失败，累计熔断计数", async () => {
    const c = makeVault();
    const bad: ConnectorDef = { id: "bad", run: "echo not-json", items: "items", map: { id: "id", title: "title" } };
    const first = await runConnector(bad, c.run);
    expect(first.error).toContain("JSON");
    expect(c.run.state.get().connectors.bad.fails).toBe(1);
    const noArray: ConnectorDef = { id: "noArray", run: `echo '{"x":1}'`, items: "items", map: { id: "id", title: "title" } };
    const second = await runConnector(noArray, c.run);
    expect(second.error).toContain("找不到数组");
  });

  test("前置条件不满足时跳过，不算失败", async () => {
    const c = makeVault();
    const def: ConnectorDef = { id: "needs", run: "echo '[]'", items: "items", map: { id: "id", title: "title" }, if: "definitely-not-installed" };
    const result = await runConnector(def, c.run);
    expect(result.created).toEqual([]);
    expect(String(c.run.state.get().connectors.needs.skipped)).toContain("definitely-not-installed");
  });

  test("C-3 条目缺 id 跳过，不建笔记", async () => {
    const c = makeVault();
    const def: ConnectorDef = {
      id: "partial",
      run: `printf '{"items":[{"subject":"没有 id"},{"id":"i1","subject":"有 id"}]}'`,
      items: "items",
      map: { id: "id", title: "subject" },
    };
    const r = await runConnector(def, c.run);
    expect(r.created.length).toBe(1);
    expect(listNotes(join(c.vault, "50-Tasks")).length).toBe(1);
  });

  test("C-4 输出超过字节上限时中止并记失败，不撑爆内存", async () => {
    const c = makeVault();
    const def: ConnectorDef = {
      id: "huge",
      run: `head -c 4096 /dev/zero | tr '\\0' 'a'`,
      map: { id: "id", title: "title" },
    };
    const r = await runConnector(def, { ...c.run, maxOutputBytes: 512 });
    expect(r.created).toEqual([]);
    expect(r.error).toContain("超过上限");
    expect(c.run.state.get().connectors.huge.fails).toBe(1);
  });

  test("C-5 saveConnectors 原子写回 YAML 并可无损读回，非法 ID 被拒绝", () => {
    const c = makeVault();
    saveConnectors(c.vault, [
      { id: "gh-issues", if: "gh", run: "gh issue list --json number,title,url", map: { id: "number", title: "title", url: "url" }, timeoutSeconds: 30 },
    ]);
    const loaded = loadConnectors(c.vault);
    expect(loaded.error).toBeUndefined();
    expect(loaded.connectors).toEqual([
      { id: "gh-issues", if: "gh", run: "gh issue list --json number,title,url", map: { id: "number", title: "title", url: "url" }, timeoutSeconds: 30 },
    ]);
    expect(() => saveConnectors(c.vault, [{ id: "../bad", run: "echo []", map: { id: "id", title: "title" } }])).toThrow("来源 ID");
  });
});

describe("连接器熔断", () => {
  /** 连续失败三次，返回计数用的 bus。 */
  async function failThreeTimes() {
    const c = makeVault();
    const bus = new Bus();
    const notifications: string[] = [];
    bus.on((e) => {
      if (e.type === "notification") notifications.push(String((e.data as { title?: string }).title));
    });
    const ctx = { vault: c.vault, clock, state: c.run.state, bus };
    const def: ConnectorDef = { id: "flaky", run: "exit 1", items: "items", map: { id: "id", title: "title" } };
    for (let i = 0; i < 3; i++) await runConnector(def, ctx);
    return { c, def, ctx, notifications };
  }

  test("C-1 连续失败第 3 次恰好通知一次，第 4 次不再发", async () => {
    const { def, ctx, notifications } = await failThreeTimes();
    expect(notifications.filter((t) => t.includes("flaky")).length).toBe(1);
    await runConnector(def, ctx); // 第 4 次：已进退避窗口，静默
    expect(notifications.filter((t) => t.includes("flaky")).length).toBe(1);
  });

  test("C-2 退避窗口内到点静默跳过，不计失败", async () => {
    const { c, def, ctx } = await failThreeTimes();
    const before = c.run.state.get().connectors.flaky;
    const r = await runConnector(def, ctx);
    expect(r.error).toBeUndefined();
    expect(r.created).toEqual([]);
    expect(c.run.state.get().connectors.flaky).toEqual(before); // fails 与退避截止都不动
  });
});
