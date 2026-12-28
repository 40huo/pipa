import { describe, expect, test } from "bun:test";
import { BunSqliteDB } from "@pipa/platform/bun";
import {
  applyCoreMigrations,
  extractWikiLinks,
  UnifiedBlackboard,
  WorkspaceService,
} from "../src/index.ts";

describe("UnifiedBlackboard（用户级统一黑板）", () => {
  test("6 表迁移幂等 + CAS 乐观锁 + 单调 bb_seq + FTS5 + [[WikiLink]] 反向链接", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    // 再次执行应完全幂等
    await applyCoreMigrations(db);

    const events: Array<{ uri: string; matchedTargets: string[] }> = [];
    const bb = new UnifiedBlackboard(db, {
      onEvent: (evt, matched) => {
        events.push({
          uri: String(evt.payload.uri),
          matchedTargets: matched.map((s) => s.target),
        });
      },
    });

    // 项目 B 订阅 travel 标签
    await bb.subscribe("project:tokyo-trip", "tag:travel", "追踪东京机票与航班动态");

    // 1. 项目 A 写入一条带 [[WikiLink]] 的黑板知识
    const w1 = await bb.write(
      {
        uri: "bb://knowledge/flight-nh962.md",
        body: "# NH962 航班变更\n\n已改签至明早 09:30，关联 [[knowledge/tokyo-hotels]] 与 [[plans/tokyo-trip|东京计划]]。",
        tags: ["travel", "flight"],
        updatedBy: "focus:lead-a",
      },
      "project:flight-ops",
    );
    expect(w1.ok).toBe(true);
    if (!w1.ok) throw new Error("unexpected");
    expect(w1.entry.rev).toBe(1);
    expect(w1.entry.bbSeq).toBe(1);
    expect(w1.backlinks).toEqual(["bb://knowledge/tokyo-hotels.md", "bb://plans/tokyo-trip.md"]);
    // 跨项目订阅应精确命中 project:tokyo-trip
    expect(events[0]?.matchedTargets).toEqual(["project:tokyo-trip"]);

    // 2. 反向链接查询：读 tokyo-hotels.md 应能看到来自 flight-nh962.md 的反链
    await bb.write({
      uri: "bb://knowledge/tokyo-hotels.md",
      body: "# 东京酒店清单\n\n希尔顿新宿优先。",
      tags: ["travel"],
      updatedBy: "human",
    });
    const hotels = await bb.read("bb://knowledge/tokyo-hotels.md");
    expect(hotels?.backlinks).toEqual(["bb://knowledge/flight-nh962.md"]);

    // 3. CAS 乐观锁：传旧 rev=1 覆盖 rev=2 必须返回冲突，不静默覆盖
    const w2 = await bb.write({
      uri: "bb://knowledge/flight-nh962.md",
      body: "# NH962 航班变更\n\n第二次更新：登机口改为 B12。",
      tags: ["travel"],
      expectedRev: 1,
      updatedBy: "focus:worker-1",
    });
    expect(w2.ok).toBe(true);
    if (!w2.ok) throw new Error("unexpected");
    expect(w2.entry.rev).toBe(2);
    expect(w2.entry.bbSeq).toBe(3);

    const stale = await bb.write({
      uri: "bb://knowledge/flight-nh962.md",
      body: "过期的写入",
      expectedRev: 1,
      updatedBy: "focus:worker-2",
    });
    expect(stale.ok).toBe(false);
    if (stale.ok) throw new Error("expected conflict");
    expect(stale.conflict).toBe(true);
    expect(stale.latestRev).toBe(2);
    expect(stale.latestBody).toContain("B12");

    // 4. FTS5 & 中文检索
    const hitsEn = await bb.search({ query: "NH962", tags: ["travel"] });
    expect(hitsEn.length).toBe(1);
    expect(hitsEn[0]?.uri).toBe("bb://knowledge/flight-nh962.md");

    const hitsZh = await bb.search({ query: "希尔顿新宿" });
    expect(hitsZh.length).toBe(1);
    expect(hitsZh[0]?.uri).toBe("bb://knowledge/tokyo-hotels.md");

    // 5. 单一全局 bb_seq 增量游标（Obsidian & 四端同步基石）
    const delta = await bb.delta(1);
    expect(delta.headBbSeq).toBe(3);
    expect(delta.entries.map((e) => e.uri)).toEqual([
      "bb://knowledge/tokyo-hotels.md",
      "bb://knowledge/flight-nh962.md",
    ]);

    // 6. Now 首页快照与常青项目
    const ws = new WorkspaceService(db, bb);
    await ws.ensureEvergreenProject();
    const snap = await ws.nowSnapshot();
    expect(snap.headBbSeq).toBe(4);
    expect(snap.projects.some((p) => p.slug === "personal-ops")).toBe(true);

    db.close();
  });

  test("extractWikiLinks 支持别名与标题锚点", () => {
    const links = extractWikiLinks(
      "参考 [[knowledge/btc#走势|BTC记录]] 和 [[bb://plans/demo.md]]，重复 [[knowledge/btc]]。",
    );
    expect(links).toEqual(["bb://knowledge/btc.md", "bb://plans/demo.md"]);
  });
});
