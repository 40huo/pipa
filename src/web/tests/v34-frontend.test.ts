import { describe, expect, test } from "bun:test";
import type { ExecutionChunk, TraceStep } from "@pipa/protocol";
import {
  joinFrontMatter,
  parseHumanLockedSections,
  parseYamlSafe,
  splitFrontMatter,
  stripLockCommentMarkers,
  updateYamlEntries,
} from "../src/lib/markdown-doc.ts";
import { markdownToTipTapDoc, tipTapDocToMarkdown } from "../src/lib/tiptap-markdown.ts";
import {
  appendStreamChunk,
  buildTraceDisplayRows,
  chunkToTraceStep,
  createEmptyStreamTrace,
  extractToolTargetLabel,
  mergeTraceSteps,
  reduceTraceSteps,
  resolveSpillUriKind,
} from "../src/lib/trace-adapter.ts";
import { unwrapBbGetResult, unwrapDocsDiffResult } from "../src/lib/query.ts";

describe("YAML Front Matter lossless round-trip", () => {
  test("preserves exact raw YAML (comments & order) when unchanged", () => {
    const raw = [
      "---",
      "# 项目文档元数据",
      "title: PiPa v3.4 架构说明",
      "tags:",
      "  - architecture",
      "  - v3.4",
      "draft: false",
      "---",
      "# 正文标题",
      "",
      "这里是正文内容。",
    ].join("\n");

    const parsed = splitFrontMatter(raw);
    expect(parsed.hasFrontMatter).toBe(true);
    expect(parsed.parseError).toBeNull();
    expect(parsed.entries.map((e) => e.key)).toEqual(["title", "tags", "draft"]);
    expect(parsed.data.title).toBe("PiPa v3.4 架构说明");
    expect(parsed.data.tags).toEqual(["architecture", "v3.4"]);
    expect(parsed.data.draft).toBe(false);

    const rebuilt = joinFrontMatter({
      hasFrontMatter: parsed.hasFrontMatter,
      rawYaml: parsed.rawYaml,
      body: parsed.body,
      eol: parsed.eol,
    });
    expect(rebuilt).toBe(raw);
  });

  test("preserves CRLF line endings during round-trip", () => {
    const raw = "---\r\nname: test\r\n---\r\nHello\r\nWorld\r\n";
    const parsed = splitFrontMatter(raw);
    expect(parsed.eol).toBe("\r\n");
    expect(
      joinFrontMatter({
        hasFrontMatter: parsed.hasFrontMatter,
        rawYaml: parsed.rawYaml,
        body: parsed.body,
        eol: parsed.eol,
      }),
    ).toBe(raw);
  });

  test("updateYamlEntries updates fields while keeping comments and key order", () => {
    const rawYaml = "# header comment\ntitle: Old\ntags:\n  - a\nowner: alice";
    const updated = updateYamlEntries(rawYaml, [
      { key: "title", value: "New Title" },
      { key: "tags", value: ["a", "b"] },
      { key: "owner", value: "alice" },
      { key: "reviewed", value: true },
    ]);
    expect(updated).toContain("# header comment");
    expect(updated).toContain("title: New Title");
    expect(updated).toContain("reviewed: true");
    const reparsed = parseYamlSafe(updated);
    expect(reparsed.error).toBeNull();
    expect(reparsed.data.tags).toEqual(["a", "b"]);
    expect(reparsed.entries.map((e) => e.key)).toEqual(["title", "tags", "owner", "reviewed"]);
  });

  test("reports YAML syntax errors safely without throwing", () => {
    const raw = "---\ntitle: [unclosed\n---\nBody stays intact";
    const parsed = splitFrontMatter(raw);
    expect(parsed.hasFrontMatter).toBe(true);
    expect(parsed.parseError).toBeTruthy();
    expect(parsed.body).toBe("Body stays intact");
  });
});

describe("human-locked section parsing", () => {
  test("splits locked blocks and keeps HTML comment markers intact", () => {
    const body = [
      "前缀说明",
      "",
      "<!-- human-locked -->",
      "## 人工底线",
      "严禁自动覆盖本段。",
      "<!-- /human-locked -->",
      "",
      "后续内容",
    ].join("\n");

    const segments = parseHumanLockedSections(body);
    expect(segments.length).toBe(3);
    expect(segments[0]?.kind).toBe("normal");
    expect(segments[1]?.kind).toBe("locked");
    expect(segments[1]?.text).toContain("<!-- human-locked -->");
    expect(segments[1]?.text).toContain("<!-- /human-locked -->");
    expect(stripLockCommentMarkers(segments[1]!.text)).toBe("## 人工底线\n严禁自动覆盖本段。");
    expect(segments[2]?.kind).toBe("normal");
    expect(segments.map((s) => s.text).join("")).toBe(body);
  });

  test("treats unclosed human-locked marker as locked until EOF", () => {
    const body = "Intro\n<!-- human-locked -->\nProtected forever";
    const segments = parseHumanLockedSections(body);
    expect(segments.length).toBe(2);
    expect(segments[1]?.kind).toBe("locked");
    expect(segments[1]?.text).toContain("Protected forever");
  });
});

describe("GFM Markdown <-> TipTap JSON bidirectional fidelity", () => {
  test("round-trips GFM tables, headings, task lists, code blocks, and human-locked comments", () => {
    const md = [
      "# 文档标题",
      "",
      "<!-- human-locked -->",
      "人工锁定说明",
      "<!-- /human-locked -->",
      "",
      "| 列A | 列B | 列C |",
      "| --- | --- | --- |",
      "| 普通 | **加粗** | `code` |",
      "| a \\| b | 123 | [链接](https://example.com) |",
      "",
      "- [x] 已完成事项",
      "- [ ] 待办事项",
      "",
      "```ts",
      "const x = 1;",
      "```",
    ].join("\n");

    const doc = markdownToTipTapDoc(md);
    const out = tipTapDocToMarkdown(doc);

    expect(out).toContain("# 文档标题");
    expect(out).toContain("<!-- human-locked -->");
    expect(out).toContain("<!-- /human-locked -->");
    expect(out).toContain("| 列A | 列B | 列C |");
    expect(out).toContain("| --- | --- | --- |");
    expect(out).toContain("| 普通 | **加粗** | `code` |");
    expect(out).toContain("a \\| b");
    expect(out).toContain("[链接](https://example.com)");
    expect(out).toContain("- [x] 已完成事项");
    expect(out).toContain("- [ ] 待办事项");
    expect(out).toContain("```ts\nconst x = 1;\n```");
  });

  test("round-trips nested lists and strikethrough/italic/bold", () => {
    const md = [
      "- 一级 A",
      "  - 二级 A1",
      "  - 二级 A2",
      "- 一级 B",
      "",
      "这里有 ~~删除线~~ 与 *斜体* 和 **加粗**。",
    ].join("\n");

    const out = tipTapDocToMarkdown(markdownToTipTapDoc(md));
    expect(out).toContain("- 一级 A");
    expect(out).toContain("  - 二级 A1");
    expect(out).toContain("~~删除线~~");
    expect(out).toContain("*斜体*");
    expect(out).toContain("**加粗**");
  });
});

describe("Trace adapter & reducer (live ExecutionChunk + persisted TraceStep)", () => {
  test("unifies real-time tool field and persisted toolName field", () => {
    const argsJson = JSON.stringify({ uri: "bb://projects/p1/charter.md?token=a/b#note", secret: "mock-input" });
    const liveStart: ExecutionChunk = {
      kind: "tool_start",
      callId: "c1",
      tool: "bb_read",
      summary: "读取 charter.md",
      argsJson,
    };
    const stepFromLive = chunkToTraceStep(liveStart, 10, { threadId: "t1", createdAt: 1000 });
    expect(stepFromLive.kind).toBe("tool_start");
    if (stepFromLive.kind === "tool_start") {
      expect(stepFromLive.toolName).toBe("bb_read");
    }

    const persistedEnd: TraceStep = {
      seq: 12,
      createdAt: 1250,
      kind: "tool_end",
      callId: "c1",
      toolName: "bb_read",
      ok: true,
      resultPreview: JSON.stringify({ rev: 3, authorization: "Bearer mock-output" }),
      durationMs: 250,
      spillUri: "trace://spill/c1",
    };

    const vm = reduceTraceSteps([stepFromLive, persistedEnd], { isLive: false });
    expect(vm.toolCount).toBe(1);
    expect(vm.totalDurationMs).toBe(250);
    expect(vm.hasError).toBe(false);
    expect(vm.segments.length).toBe(1);
    const seg = vm.segments[0]!;
    expect(seg.kind).toBe("tools");
    if (seg.kind === "tools") {
      expect(seg.calls[0]?.toolName).toBe("bb_read");
      expect(seg.calls[0]?.argsJson).toBe(argsJson);
      expect(seg.calls[0]?.resultPreview).toBe(persistedEnd.resultPreview);
      expect(extractToolTargetLabel(seg.calls[0]!)).toBe("charter.md?token=a/b#note");
      expect(seg.calls[0]?.status).toBe("success");
      expect(seg.calls[0]?.spillUri).toBe("trace://spill/c1");
    }
  });

  test("deduplicates by seq and preserves interleaved thinking/tool order", () => {
    let state = createEmptyStreamTrace();
    state = appendStreamChunk(state, 1, { kind: "thinking_delta", text: "第一步分析" }, { createdAt: 1000 });
    state = appendStreamChunk(state, 1, { kind: "thinking_delta", text: "重复帧" }, { createdAt: 1001 });
    state = appendStreamChunk(
      state,
      2,
      { kind: "tool_start", callId: "c1", tool: "bb_list", summary: "列出文档", argsJson: "{}" },
      { createdAt: 1100 },
    );
    state = appendStreamChunk(
      state,
      3,
      { kind: "tool_end", callId: "c1", tool: "bb_list", ok: true, resultPreview: "[]", durationMs: 40 },
      { createdAt: 1140 },
    );
    state = appendStreamChunk(state, 4, { kind: "thinking_delta", text: "第二步总结" }, { createdAt: 2000 });
    state = appendStreamChunk(state, 5, { kind: "text_delta", text: "完成。" }, { createdAt: 2100 });
    state = appendStreamChunk(
      state,
      6,
      { kind: "finished", status: "done", text: "完成。" },
      { createdAt: 2200 },
    );

    const vm = reduceTraceSteps(state.steps, { isLive: false });
    expect(vm.segments.map((s) => s.kind)).toEqual(["thinking", "tools", "thinking"]);
    if (vm.segments[0]?.kind === "thinking") {
      expect(vm.segments[0].text).toBe("第一步分析");
      expect(vm.segments[0].status).toBe("done");
    }
    expect(vm.text).toBe("完成。");
  });

  test("mergeTraceSteps prefers persisted steps on identical seq and sorts ascending", () => {
    const persisted: TraceStep[] = [
      { seq: 2, createdAt: 200, kind: "text", text: "persisted" },
    ];
    const live: TraceStep[] = [
      { seq: 2, createdAt: 200, kind: "text", text: "live-dup" },
      { seq: 1, createdAt: 100, kind: "thinking", text: "first" },
      { seq: 3, createdAt: 300, kind: "text", text: "third" },
    ];
    const merged = mergeTraceSteps(persisted, live);
    expect(merged.map((s) => s.seq)).toEqual([1, 2, 3]);
    expect(merged[1]?.kind === "text" ? merged[1].text : "").toBe("persisted");
  });

  test("marks unfinished tool calls as error when run aborted", () => {
    const steps: TraceStep[] = [
      {
        seq: 1,
        createdAt: 1000,
        kind: "tool_start",
        callId: "c-orphan",
        toolName: "sandbox_exec",
        argsJson: "{}",
        summary: "run",
      },
      { seq: 2, createdAt: 1200, kind: "finished", status: "failed", text: "" },
    ];
    const vm = reduceTraceSteps(steps, { isLive: false });
    expect(vm.hasError).toBe(true);
    const seg = vm.segments[0];
    expect(seg?.kind).toBe("tools");
    if (seg?.kind === "tools") {
      expect(seg.calls[0]?.status).toBe("error");
      expect(seg.calls[0]?.errorText).toBeTruthy();
    }
  });

  test("resolveSpillUriKind routes trace:// and bb:// separately", () => {
    expect(resolveSpillUriKind("trace://spill/abc")).toBe("trace");
    expect(resolveSpillUriKind("bb://scratch/spill-1.log")).toBe("bb");
    expect(resolveSpillUriKind("https://example.com")).toBe("unknown");
  });

  test("groups consecutive read-only tools into a single read_group display row", () => {
    const steps: TraceStep[] = [
      {
        seq: 1,
        createdAt: 1000,
        kind: "tool_start",
        callId: "r1",
        toolName: "bb_read",
        argsJson: JSON.stringify({ uri: "bb://projects/p1/charter.md" }),
        summary: "read charter",
      },
      {
        seq: 2,
        createdAt: 1010,
        kind: "tool_end",
        callId: "r1",
        toolName: "bb_read",
        ok: true,
        resultPreview: "ok",
        durationMs: 10,
      },
      {
        seq: 3,
        createdAt: 1012,
        kind: "tool_start",
        callId: "r2",
        toolName: "bb_read",
        argsJson: JSON.stringify({ uri: "bb://docs/v3.4-protocol.md" }),
        summary: "read protocol",
      },
      {
        seq: 4,
        createdAt: 1030,
        kind: "tool_end",
        callId: "r2",
        toolName: "bb_read",
        ok: true,
        resultPreview: "ok",
        durationMs: 18,
      },
      {
        seq: 5,
        createdAt: 1040,
        kind: "tool_start",
        callId: "t1",
        toolName: "manage_task",
        argsJson: JSON.stringify({ title: "优化 Trace" }),
        summary: "create task",
      },
      {
        seq: 6,
        createdAt: 1082,
        kind: "tool_end",
        callId: "t1",
        toolName: "manage_task",
        ok: true,
        resultPreview: '{"id":"t1"}',
        durationMs: 42,
      },
    ];
    const vm = reduceTraceSteps(steps, { isLive: false });
    const display = buildTraceDisplayRows(vm.segments);
    expect(display.logicalStepCount).toBe(2);
    expect(display.rows[0]?.kind).toBe("read_group");
    if (display.rows[0]?.kind === "read_group") {
      expect(display.rows[0].calls.length).toBe(2);
      expect(display.rows[0].durationMs).toBe(28);
      expect(display.rows[0].calls.map(extractToolTargetLabel)).toEqual([
        "charter.md",
        "v3.4-protocol.md",
      ]);
    }
    expect(display.rows[1]?.kind).toBe("tool");
  });
});

describe("P0 RPC response unwrapping (bb.get & docs.diff)", () => {
  test("unwrapBbGetResult unwraps wrapped { entry } payload and tolerates null/direct entry", () => {
    const entry = {
      uri: "bb://global/guide.md",
      projectId: null,
      docKind: "global" as const,
      title: "使用指南",
      body: "# Hello",
      tags: [],
      rev: 3,
      versionToken: "v3-abcd1234",
      contentHash: "abcd1234",
      updatedBy: "human",
      updatedAt: 1000,
    };
    expect(unwrapBbGetResult({ entry, backlinks: [], totalLines: 1 })).toEqual(entry);
    expect(unwrapBbGetResult({ entry: null })).toBeNull();
    expect(unwrapBbGetResult(entry)).toEqual(entry);
    expect(unwrapBbGetResult(null)).toBeNull();
    expect(unwrapBbGetResult(undefined)).toBeNull();
  });

  test("unwrapDocsDiffResult unwraps { uri, fromRev, toRev, lines } payload and tolerates array", () => {
    const lines = [
      { kind: "context" as const, text: "# Title" },
      { kind: "removed" as const, text: "old" },
      { kind: "added" as const, text: "new" },
    ];
    expect(
      unwrapDocsDiffResult({ uri: "bb://global/a.md", fromRev: 1, toRev: 2, lines }),
    ).toEqual(lines);
    expect(unwrapDocsDiffResult(lines)).toEqual(lines);
    expect(unwrapDocsDiffResult(null)).toEqual([]);
    expect(unwrapDocsDiffResult({})).toEqual([]);
  });
});
