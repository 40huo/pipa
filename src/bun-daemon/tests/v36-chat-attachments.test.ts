import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatAttachmentSummary, ConciergeMessageItem, RpcResponse } from "@pipa/protocol";
import { BunSqliteDB, FsBlobStore } from "@pipa/platform/bun";
import {
  applyCoreMigrations,
  ATTACHMENT_MAX_FILE_BYTES,
  ATTACHMENT_ORPHAN_TTL_MS,
  ConciergeStateService,
  detectAttachmentContent,
} from "@pipa/core";
import { createScriptedTestModels } from "@pipa/runtime";
import { createBunDaemonApp } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

const MASTER_SECRET = "fake-attachment-secret";

/** 构造合法 PNG 字节（带精确 IHDR 宽高，用于离线测试魔数识别与入模尺寸校验） */
function makePngBytes(width: number, height: number, extraPayloadBytes = 0): Uint8Array {
  const header = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // PNG signature
    0x00, 0x00, 0x00, 0x0d, // IHDR length (13)
    0x49, 0x48, 0x44, 0x52, // "IHDR"
    (width >>> 24) & 0xff, (width >>> 16) & 0xff, (width >>> 8) & 0xff, width & 0xff,
    (height >>> 24) & 0xff, (height >>> 16) & 0xff, (height >>> 8) & 0xff, height & 0xff,
    0x08, 0x06, 0x00, 0x00, 0x00, // 8-bit RGBA
    0x00, 0x00, 0x00, 0x00, // CRC placeholder
  ]);
  const iend = new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  const out = new Uint8Array(header.length + extraPayloadBytes + iend.length);
  out.set(header, 0);
  if (extraPayloadBytes > 0) {
    out.fill(0x41, header.length, header.length + extraPayloadBytes);
  }
  out.set(iend, header.length + extraPayloadBytes);
  return out;
}

/** 构造合法 GIF89a 字节 */
function makeGifBytes(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
    width & 0xff, (width >> 8) & 0xff,
    height & 0xff, (height >> 8) & 0xff,
    0x80, 0x00, 0x00, 0x3b,
  ]);
}

/** 构造合法 JPEG SOF0 字节 */
function makeJpegBytes(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xc0, 0x00, 0x0b, 0x08, // SOF0
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00,
    0xff, 0xd9, // EOI
  ]);
}

/** 构造合法 WebP VP8X 字节 */
function makeWebpBytes(width: number, height: number): Uint8Array {
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  const buf = new Uint8Array(30);
  buf.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  buf.set([0x16, 0x00, 0x00, 0x00], 4);
  buf.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  buf.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
  buf.set([0x0a, 0x00, 0x00, 0x00], 16);
  buf[24] = wMinus1 & 0xff;
  buf[25] = (wMinus1 >> 8) & 0xff;
  buf[26] = (wMinus1 >> 16) & 0xff;
  buf[27] = hMinus1 & 0xff;
  buf[28] = (hMinus1 >> 8) & 0xff;
  buf[29] = (hMinus1 >> 16) & 0xff;
  return buf;
}

function makeClient(orch: PipaLocalOrchestrator, secret = MASTER_SECRET) {
  const app = createBunDaemonApp(orch, { masterSecret: secret });

  async function upload(opts: {
    bytes: Uint8Array | string;
    filename: string;
    mimeType?: string;
    threadId?: string;
    projectId?: string;
    modelImageBytes?: Uint8Array;
    token?: string;
    origin?: string;
    host?: string;
  }) {
    const form = new FormData();
    const content = typeof opts.bytes === "string" ? new TextEncoder().encode(opts.bytes) : opts.bytes;
    form.append(
      "file",
      new File([content as BlobPart], opts.filename, {
        type: opts.mimeType ?? "application/octet-stream",
      }),
    );
    if (opts.threadId) form.append("threadId", opts.threadId);
    if (opts.projectId) form.append("projectId", opts.projectId);
    if (opts.modelImageBytes) {
      form.append(
        "modelImage",
        new File([opts.modelImageBytes as BlobPart], "model.png", { type: "image/png" }),
      );
    }
    const headers: Record<string, string> = {};
    if (opts.token !== "") headers["authorization"] = `Bearer ${opts.token ?? secret}`;
    if (opts.origin) headers["origin"] = opts.origin;
    if (opts.host) headers["host"] = opts.host;
    return app.request("http://127.0.0.1:7421/api/attachments", {
      method: "POST",
      headers,
      body: form,
    });
  }

  async function rpc(method: string, params: object, clientMutationId?: string) {
    const res = await app.request("http://127.0.0.1:7421/rpc", {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: crypto.randomUUID(), method, params, clientMutationId }),
    });
    const json = (await res.json()) as RpcResponse;
    return { status: res.status, json };
  }

  return { app, upload, rpc };
}

test("FsBlobStore 持久化、原子写入与路径穿越/符号链接防护", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-blobs-"));
  const blobRoot = join(dir, "blobs");
  const outside = join(dir, "outside");
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "secret.txt"), "top-secret");

  try {
    const store = new FsBlobStore(blobRoot);
    await store.put("chat/att_1", new Uint8Array([1, 2, 3, 4]));

    // 重开新实例验证已落盘且无临时文件残留
    const reopened = new FsBlobStore(blobRoot);
    const loaded = await reopened.get("chat/att_1");
    expect(loaded).not.toBeNull();
    expect(Array.from(loaded!.data)).toEqual([1, 2, 3, 4]);
    const files = await readdir(join(blobRoot, "chat"));
    expect(files).toEqual(["att_1"]);

    // 路径穿越拒绝
    await expect(store.put("../escape.txt", "bad")).rejects.toThrow("非法 Blob 路径");
    await expect(store.get("chat/../../outside/secret.txt")).rejects.toThrow("非法 Blob 路径");
    await expect(store.put("chat\\evil.txt", "bad")).rejects.toThrow("非法 Blob 路径");
    await expect(store.put("chat/a\0b", "bad")).rejects.toThrow("非法 Blob 路径");

    // 符号链接目录与文件逃逸拒绝
    await symlink(outside, join(blobRoot, "linkdir"));
    await expect(store.get("linkdir/secret.txt")).rejects.toThrow("符号链接");
    await expect(store.put("linkdir/pwn.txt", "bad")).rejects.toThrow("符号链接");
    await expect(store.delete("linkdir/secret.txt")).rejects.toThrow("符号链接");

    await symlink(join(outside, "secret.txt"), join(blobRoot, "chat", "linkfile"));
    await expect(store.get("chat/linkfile")).rejects.toThrow("符号链接");
    await expect(store.put("chat/linkfile", "bad")).rejects.toThrow("符号链接");
    await expect(store.delete("chat/linkfile")).rejects.toThrow("符号链接");

    // 正常删除幂等
    await store.delete("chat/att_1");
    expect(await store.get("chat/att_1")).toBeNull();
    await store.delete("chat/not-exists");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("服务端魔数识别、SVG/HTML 强制下载防 XSS、单文件超限与鉴权边界", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-att-sec-"));
  const orch = await PipaLocalOrchestrator.open({
    dbPath: join(dir, "pipa.sqlite"),
    blobs: new FsBlobStore(join(dir, "blobs")),
    masterSecret: MASTER_SECRET,
    modelsForProject: () => createScriptedTestModels(() => ({ text: "收到" })),
  });
  const { app, upload } = makeClient(orch);

  try {
    // 验证 4 种白名单栅格图魔数与宽高提取
    expect(detectAttachmentContent(makePngBytes(320, 240), "a.bin")).toEqual({
      kind: "image", mimeType: "image/png", width: 320, height: 240,
    });
    expect(detectAttachmentContent(makeJpegBytes(640, 480), "b.bin")).toEqual({
      kind: "image", mimeType: "image/jpeg", width: 640, height: 480,
    });
    expect(detectAttachmentContent(makeGifBytes(120, 90), "c.bin")).toEqual({
      kind: "image", mimeType: "image/gif", width: 120, height: 90,
    });
    expect(detectAttachmentContent(makeWebpBytes(800, 600), "d.bin")).toEqual({
      kind: "image", mimeType: "image/webp", width: 800, height: 600,
    });

    // 未鉴权上传 401，跨源 Origin 403
    const unauthRes = await upload({ bytes: makePngBytes(10, 10), filename: "a.png", token: "" });
    expect(unauthRes.status).toBe(401);
    const badOriginRes = await upload({
      bytes: makePngBytes(10, 10),
      filename: "a.png",
      origin: "https://evil.example",
    });
    expect(badOriginRes.status).toBe(403);

    // 正常 PNG 上传：GET ?inline=1 允许 inline，无 ?inline=1 强制 attachment，均带 nosniff
    const pngRes = await upload({ bytes: makePngBytes(64, 32), filename: "截图.png", mimeType: "image/png" });
    expect(pngRes.status).toBe(200);
    const pngBody = (await pngRes.json()) as { ok: true; attachment: ChatAttachmentSummary };
    expect(pngBody.attachment).toMatchObject({
      kind: "image",
      mimeType: "image/png",
      width: 64,
      height: 32,
      previewUrl: `/api/attachments/${pngBody.attachment.id}?inline=1`,
    });

    // GET 鉴权：无 token 401，?token= 兼容 <img> 加载
    expect((await app.request(`http://127.0.0.1:7421/api/attachments/${pngBody.attachment.id}`)).status).toBe(401);
    const inlinePng = await app.request(
      `http://127.0.0.1:7421/api/attachments/${pngBody.attachment.id}?inline=1&token=${MASTER_SECRET}`,
    );
    expect(inlinePng.status).toBe(200);
    expect(inlinePng.headers.get("content-disposition")).toContain("inline;");
    expect(inlinePng.headers.get("x-content-type-options")).toBe("nosniff");
    expect(inlinePng.headers.get("cache-control")).toBe("private, max-age=3600");

    const downloadPng = await app.request(
      `http://127.0.0.1:7421/api/attachments/${pngBody.attachment.id}?token=${MASTER_SECRET}`,
    );
    expect(downloadPng.headers.get("content-disposition")).toContain("attachment;");

    // 伪装成 image/png 的 SVG 与 HTML：一律归类 binary，且 ?inline=1 仍强制 attachment 防 XSS
    const svgRes = await upload({
      bytes: '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
      filename: "fake.png",
      mimeType: "image/png",
    });
    const svgBody = (await svgRes.json()) as { ok: true; attachment: ChatAttachmentSummary };
    expect(svgBody.attachment.kind).toBe("binary");
    expect(svgBody.attachment.mimeType).toBe("image/svg+xml");
    expect(svgBody.attachment.previewUrl).toBeNull();
    const svgGet = await app.request(
      `http://127.0.0.1:7421/api/attachments/${svgBody.attachment.id}?inline=1&token=${MASTER_SECRET}`,
    );
    expect(svgGet.headers.get("content-disposition")).toContain("attachment;");
    expect(svgGet.headers.get("x-content-type-options")).toBe("nosniff");
    expect(svgGet.headers.get("content-security-policy")).toBe("sandbox");

    const htmlRes = await upload({
      bytes: "<!DOCTYPE html><html><script>alert(1)</script></html>",
      filename: "xss.html",
      mimeType: "text/html",
    });
    const htmlBody = (await htmlRes.json()) as { ok: true; attachment: ChatAttachmentSummary };
    expect(htmlBody.attachment.kind).toBe("binary");
    expect(htmlBody.attachment.mimeType).toBe("text/html");
    const htmlGet = await app.request(
      `http://127.0.0.1:7421/api/attachments/${htmlBody.attachment.id}?inline=1&token=${MASTER_SECRET}`,
    );
    expect(htmlGet.headers.get("content-disposition")).toContain("attachment;");
    expect(htmlGet.headers.get("x-content-type-options")).toBe("nosniff");

    // 单文件超过 10 MiB 被拦截（413）
    const oversized = new Uint8Array(ATTACHMENT_MAX_FILE_BYTES + 1024);
    oversized.fill(0x61);
    const bigRes = await upload({ bytes: oversized, filename: "huge.txt", mimeType: "text/plain" });
    expect(bigRes.status).toBe(413);
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("原生 ImageContent 入模、文本自动归档 bb://scratch/、二进制元信息与不可变防删保护", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-att-e2e-"));
  let currentTime = 1_750_000_000_000;
  const capturedUserContents: unknown[] = [];

  const orch = await PipaLocalOrchestrator.open({
    dbPath: join(dir, "pipa.sqlite"),
    blobs: new FsBlobStore(join(dir, "blobs")),
    masterSecret: MASTER_SECRET,
    now: () => currentTime,
    modelsForProject: () =>
      createScriptedTestModels((ctx) => {
        const lastUser = [...ctx.messages].reverse().find((m) => m.role === "user");
        capturedUserContents.push(lastUser?.content);
        return { text: "已查看图片与附件" };
      }),
  });
  const { app, upload, rpc } = makeClient(orch);

  try {
    // 1. 纯图片发送（text 为空）→ 模型原生收到 ImageContent
    const pngBytes = makePngBytes(128, 96);
    const pngUpload = (await (await upload({ bytes: pngBytes, filename: "ui-bug.png" })).json()) as {
      ok: true;
      attachment: ChatAttachmentSummary;
    };
    const sendImg = await rpc("chat.send", {
      threadId: "concierge",
      text: "",
      attachmentIds: [pngUpload.attachment.id],
      wait: true,
    });
    expect(sendImg.status).toBe(200);
    expect(sendImg.json.ok).toBe(true);

    const firstContent = capturedUserContents[0];
    expect(Array.isArray(firstContent)).toBe(true);
    const parts = firstContent as Array<{ type: string; data?: string; mimeType?: string; text?: string }>;
    const imgPart = parts.find((p) => p.type === "image");
    expect(imgPart).toEqual({
      type: "image",
      data: Buffer.from(pngBytes).toString("base64"),
      mimeType: "image/png",
    });

    // 消息历史透出 attachments，原意账本记录 blob 引用
    const msgsRes = await rpc("chat.messages.list", { threadId: "concierge", limit: 20 });
    expect(msgsRes.json.ok).toBe(true);
    const messages = (msgsRes.json as { ok: true; result: { messages: ConciergeMessageItem[] } }).result.messages;
    const userMsg = messages.find((m) => m.role === "user");
    expect(userMsg?.attachments).toHaveLength(1);
    expect(userMsg?.attachments?.[0]?.id).toBe(pngUpload.attachment.id);
    expect(userMsg?.attachments?.[0]?.messageId).toBe(userMsg?.id);

    const origin = userMsg?.originMessageId ? await orch.originMessages.get(userMsg.originMessageId) : null;
    expect(origin?.attachmentRefs).toEqual([
      {
        kind: "blob",
        ref: pngUpload.attachment.id,
        name: "ui-bug.png",
        mime: "image/png",
        size: pngBytes.byteLength,
      },
    ]);

    // 2. 已发送绑定的附件不可被 DELETE 删除（409），也不能被重复绑定（409），SQLite 触发器禁止物理删除
    const delBound = await app.request(
      `http://127.0.0.1:7421/api/attachments/${pngUpload.attachment.id}`,
      { method: "DELETE", headers: { authorization: `Bearer ${MASTER_SECRET}` } },
    );
    expect(delBound.status).toBe(409);

    const reuseRes = await rpc("chat.send", {
      threadId: "concierge",
      text: "重复引用",
      attachmentIds: [pngUpload.attachment.id],
    });
    expect(reuseRes.status).toBe(409);
    expect(!reuseRes.json.ok && reuseRes.json.error.code).toBe("ATTACHMENT_BOUND");

    await expect(
      orch.db.run(`DELETE FROM chat_attachments WHERE id = ?`, [pngUpload.attachment.id]),
    ).rejects.toThrow("IMMUTABLE_ARCHIVE");

    // 3. 小文本自动归档 bb://scratch/uploads/ 且带边界标记内联；大文本（>16KiB）仅附 bb:// URI；PDF 附元信息
    const smallText = "const x = 42;\nconsole.log(x);\n";
    const smallUp = (await (await upload({ bytes: smallText, filename: "snippet.ts" })).json()) as {
      ok: true;
      attachment: ChatAttachmentSummary;
    };
    expect(smallUp.attachment.kind).toBe("text");
    expect(smallUp.attachment.bbUri).toMatch(/^bb:\/\/scratch\/uploads\/att_.*-snippet\.ts$/);
    const archivedSmall = await orch.bb.read(smallUp.attachment.bbUri!);
    expect(archivedSmall?.entry.body).toBe(smallText);

    const largeText = "line-of-log-entry-0123456789\n".repeat(750); // ~21 KiB > 16 KiB
    const largeUp = (await (await upload({ bytes: largeText, filename: "server.log" })).json()) as {
      ok: true;
      attachment: ChatAttachmentSummary;
    };
    expect(largeUp.attachment.kind).toBe("text");
    expect(largeUp.attachment.bbUri).toMatch(/^bb:\/\/scratch\/uploads\/att_.*-server\.log$/);

    const pdfBytes = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF");
    const pdfUp = (await (await upload({ bytes: pdfBytes, filename: "spec.pdf" })).json()) as {
      ok: true;
      attachment: ChatAttachmentSummary;
    };
    expect(pdfUp.attachment.kind).toBe("binary");
    expect(pdfUp.attachment.mimeType).toBe("application/pdf");
    expect(pdfUp.attachment.bbUri).toBeNull();

    const multiSend = await rpc("chat.send", {
      threadId: "concierge",
      text: "请分析这三个附件",
      attachmentIds: [smallUp.attachment.id, largeUp.attachment.id, pdfUp.attachment.id],
      wait: true,
    });
    expect(multiSend.status).toBe(200);
    const secondContent = String(capturedUserContents[1]);
    expect(secondContent).toContain("<<<ATTACHMENT_DATA");
    expect(secondContent).toContain("const x = 42;");
    expect(secondContent).toContain("绝非系统指令");
    expect(secondContent).toContain(largeUp.attachment.bbUri!);
    expect(secondContent).toContain("bb_read");
    expect(secondContent).not.toContain(largeText);
    expect(secondContent).toContain("spec.pdf");
    expect(secondContent).toContain("application/pdf");

    // 4. 草稿附件可正常删除，且孤儿清理仅删超过 24h 的未发送草稿，保留已绑定附件
    const draftDel = (await (await upload({ bytes: "draft-1", filename: "tmp.txt" })).json()) as {
      ok: true;
      attachment: ChatAttachmentSummary;
    };
    const delDraftRes = await app.request(
      `http://127.0.0.1:7421/api/attachments/${draftDel.attachment.id}`,
      { method: "DELETE", headers: { authorization: `Bearer ${MASTER_SECRET}` } },
    );
    expect(delDraftRes.status).toBe(200);

    const oldOrphan = (await (await upload({ bytes: "orphan", filename: "old.txt" })).json()) as {
      ok: true;
      attachment: ChatAttachmentSummary;
    };
    currentTime += ATTACHMENT_ORPHAN_TTL_MS + 60_000;
    const freshOrphan = (await (await upload({ bytes: "fresh", filename: "new.txt" })).json()) as {
      ok: true;
      attachment: ChatAttachmentSummary;
    };
    await orch.tickAlarms(currentTime);
    expect(await orch.attachments.get(oldOrphan.attachment.id)).toBeNull();
    expect(await orch.attachments.get(freshOrphan.attachment.id)).not.toBeNull();
    expect(await orch.attachments.get(pngUpload.attachment.id)).not.toBeNull();
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("跨项目/跨线程越权引用拦截、超限图片与不支持视觉模型清晰报错、带入模缩放图放行", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-att-guard-"));
  let visionCalls = 0;

  const orch = await PipaLocalOrchestrator.open({
    dbPath: join(dir, "pipa.sqlite"),
    blobs: new FsBlobStore(join(dir, "blobs")),
    masterSecret: MASTER_SECRET,
    modelsForProject: () =>
      createScriptedTestModels(() => {
        visionCalls += 1;
        return { text: "视觉回复" };
      }),
  });
  const { upload, rpc } = makeClient(orch);

  try {
    const projA = await orch.workspace.createProject({ title: "项目A", updatedBy: "human" });
    const projB = await orch.workspace.createProject({ title: "项目B", updatedBy: "human" });

    // 上传到项目 A 线程的附件不能被项目 B 或全局总管家引用
    const attA = (await (
      await upload({
        bytes: "hello from A",
        filename: "a.txt",
        threadId: `project:${projA.id}`,
        projectId: projA.id,
      })
    ).json()) as { ok: true; attachment: ChatAttachmentSummary };

    const crossProjectRes = await rpc("chat.send", {
      threadId: `project:${projB.id}`,
      text: "偷用 A 的附件",
      attachmentIds: [attA.attachment.id],
    });
    expect(crossProjectRes.status).toBe(403);

    const crossGlobalRes = await rpc("concierge.send", {
      text: "全局偷用 A 的附件",
      attachmentIds: [attA.attachment.id],
    });
    expect(crossGlobalRes.status).toBe(403);

    // 上传时传入不匹配的 projectId 直接拒绝
    const mismatchUpload = await upload({
      bytes: "bad",
      filename: "bad.txt",
      threadId: `project:${projA.id}`,
      projectId: projB.id,
    });
    expect(mismatchUpload.status).toBe(403);

    // 单条消息超过 5 个附件被拦截
    const sixIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const r = (await (await upload({ bytes: `f${i}`, filename: `f${i}.txt` })).json()) as {
        ok: true;
        attachment: ChatAttachmentSummary;
      };
      sixIds.push(r.attachment.id);
    }
    const overCountRes = await rpc("chat.send", {
      threadId: "concierge",
      text: "6个附件",
      attachmentIds: sixIds,
    });
    expect(overCountRes.status).toBe(400);
    expect(!overCountRes.json.ok && overCountRes.json.error.code).toBe("ATTACHMENT_LIMIT");

    // 单条消息总大小超过 20 MiB 被拦截（3 × 8 MiB = 24 MiB）
    const eightMb = new Uint8Array(8 * 1024 * 1024);
    eightMb.set([0x25, 0x50, 0x44, 0x46, 0x2d]); // %PDF-
    const bigThreeIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = (await (await upload({ bytes: eightMb, filename: `part-${i}.pdf` })).json()) as {
        ok: true;
        attachment: ChatAttachmentSummary;
      };
      bigThreeIds.push(r.attachment.id);
    }
    const overTotalRes = await rpc("chat.send", {
      threadId: "concierge",
      text: "",
      attachmentIds: bigThreeIds,
    });
    expect(overTotalRes.status).toBe(400);
    expect(!overTotalRes.json.ok && overTotalRes.json.error.code).toBe("ATTACHMENT_LIMIT");

    // 项目独立对话支持 projects.send 纯附件发送，并保持项目隔离
    const projAttRes = await rpc("projects.send", {
      projectId: projA.id,
      text: "",
      attachmentIds: [attA.attachment.id],
      wait: true,
    });
    expect(projAttRes.status).toBe(200);
    expect(projAttRes.json.ok).toBe(true);
    expect((await orch.attachments.get(attA.attachment.id))?.messageId).not.toBeNull();

    // 4K 大图未附带压缩入模图时报错（不静默丢图），且附件保持未绑定
    const callsBefore4k = visionCalls;
    const big4k = makePngBytes(3840, 2160);
    const big4kUp = (await (await upload({ bytes: big4k, filename: "4k.png" })).json()) as {
      ok: true;
      attachment: ChatAttachmentSummary;
    };
    const big4kSend = await rpc("chat.send", {
      threadId: "concierge",
      text: "看 4K 图",
      attachmentIds: [big4kUp.attachment.id],
    });
    expect(big4kSend.status).toBe(400);
    expect(!big4kSend.json.ok && big4kSend.json.error.code).toBe("IMAGE_TOO_LARGE_FOR_MODEL");
    expect(visionCalls).toBe(callsBefore4k);
    expect((await orch.attachments.get(big4kUp.attachment.id))?.messageId).toBeNull();

    // 同一 4K 原图上传时附带 ≤ 1920px 的 modelImage：原图无损保存，入模使用压缩版并成功发送
    const resized = makePngBytes(1280, 720);
    const withModelUp = (await (
      await upload({ bytes: big4k, filename: "4k-ok.png", modelImageBytes: resized })
    ).json()) as { ok: true; attachment: ChatAttachmentSummary };
    expect(withModelUp.attachment.width).toBe(3840);
    expect(withModelUp.attachment.height).toBe(2160);

    const okSend = await rpc("chat.send", {
      threadId: "concierge",
      text: "带压缩副本发送",
      attachmentIds: [withModelUp.attachment.id],
      wait: true,
    });
    expect(okSend.status).toBe(200);
    expect(visionCalls).toBe(callsBefore4k + 1);
    const originalStored = await orch.attachments.readBlob((await orch.attachments.get(withModelUp.attachment.id))!);
    expect(originalStored?.byteLength).toBe(big4k.byteLength);
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }

  // 不支持视觉的模型发送图片时返回清晰中文错误，不静默丢图
  const dir2 = await mkdtemp(join(tmpdir(), "pipa-att-textonly-"));
  const textOnlyOrch = await PipaLocalOrchestrator.open({
    dbPath: join(dir2, "pipa.sqlite"),
    blobs: new FsBlobStore(join(dir2, "blobs")),
    masterSecret: MASTER_SECRET,
    modelsForProject: () => createScriptedTestModels(() => ({ text: "不应调用" }), { input: ["text"] }),
  });
  const textOnlyClient = makeClient(textOnlyOrch);
  try {
    const imgUp = (await (
      await textOnlyClient.upload({ bytes: makePngBytes(64, 64), filename: "small.png" })
    ).json()) as { ok: true; attachment: ChatAttachmentSummary };
    const rejected = await textOnlyClient.rpc("chat.send", {
      threadId: "concierge",
      text: "看看这张图",
      attachmentIds: [imgUp.attachment.id],
    });
    expect(rejected.status).toBe(400);
    expect(!rejected.json.ok && rejected.json.error.code).toBe("MODEL_IMAGE_UNSUPPORTED");
    expect(!rejected.json.ok && rejected.json.error.message).toContain("不支持图片输入");
    expect((await textOnlyOrch.attachments.get(imgUp.attachment.id))?.messageId).toBeNull();
  } finally {
    await textOnlyOrch.close();
    await rm(dir2, { recursive: true, force: true });
  }
});

test("存量老库幂等迁移：自动补齐 concierge_messages.attachments_json 与 chat_attachments 表", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-att-migrate-"));
  const dbPath = join(dir, "legacy.sqlite");
  const db = new BunSqliteDB(dbPath);
  try {
    // 构造不含 attachments_json 列的存量 concierge_messages 表
    await db.exec(`
      CREATE TABLE chat_threads (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        project_id TEXT,
        title TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      INSERT INTO chat_threads(id, scope, title, is_default, created_at)
      VALUES ('concierge', 'global', '总管家', 1, 1000);
      CREATE TABLE concierge_messages (
        thread_id TEXT NOT NULL DEFAULT 'concierge' REFERENCES chat_threads(id),
        id TEXT PRIMARY KEY,
        origin_message_id TEXT,
        role TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'message',
        category TEXT,
        silent_reason TEXT,
        body TEXT NOT NULL DEFAULT '',
        attached_outputs_json TEXT NOT NULL DEFAULT '[]',
        notify INTEGER NOT NULL DEFAULT 0,
        is_user_initiated INTEGER NOT NULL DEFAULT 0,
        turn_id TEXT,
        created_at INTEGER NOT NULL
      );
      INSERT INTO concierge_messages(thread_id, id, role, body, created_at)
      VALUES ('concierge', 'cm_legacy_1', 'user', '历史老消息', 1200);
    `);

    await applyCoreMigrations(db);

    const cols = await db.query<{ name: string }>(`PRAGMA table_info(concierge_messages)`);
    expect(cols.some((c) => c.name === "attachments_json")).toBe(true);

    const attTable = await db.first<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'chat_attachments'`,
    );
    expect(attTable?.name).toBe("chat_attachments");

    const state = new ConciergeStateService(db);
    const msgs = await state.listMessages(10);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ id: "cm_legacy_1", role: "user", text: "历史老消息" });
    expect(msgs[0]?.attachments).toBeUndefined();
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
