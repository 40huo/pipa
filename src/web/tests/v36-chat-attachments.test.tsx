import { describe, expect, test } from "bun:test";
import type { ChatAttachmentSummary } from "@pipa/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import {
  type DraftAttachment,
  extractPastedFiles,
  formatFileSize,
  formatPastedFilename,
  getChatSendState,
  MAX_ATTACHMENT_FILE_BYTES,
  validateDraftAdditions,
} from "../src/lib/chat-attachments.ts";
import { DraftAttachmentBar } from "../src/pages/chat/ChatComposer.tsx";
import { UserMessageAttachments } from "../src/pages/chat/ChatMessages.tsx";

function makeSummary(overrides: Partial<ChatAttachmentSummary> = {}): ChatAttachmentSummary {
  const id = overrides.id ?? "att_test_1";
  const kind = overrides.kind ?? "image";
  return {
    id,
    threadId: "concierge",
    projectId: null,
    messageId: "cm_1",
    filename: kind === "image" ? "screenshot.png" : "notes.md",
    mimeType: kind === "image" ? "image/png" : "text/markdown",
    kind,
    sizeBytes: 2048,
    sha256: "abc123",
    width: kind === "image" ? 800 : null,
    height: kind === "image" ? 600 : null,
    bbUri: kind === "text" ? `bb://scratch/uploads/${id}-notes.md` : null,
    url: `/api/attachments/${id}`,
    previewUrl: kind === "image" ? `/api/attachments/${id}?inline=1` : null,
    createdAt: 1_750_000_000_000,
    ...overrides,
  };
}

function makeDraft(overrides: Partial<DraftAttachment> = {}): DraftAttachment {
  const file = overrides.file ?? new File([new Uint8Array([1, 2, 3])], "demo.png", { type: "image/png" });
  return {
    localId: overrides.localId ?? "local-1",
    file,
    filename: overrides.filename ?? file.name,
    sizeBytes: overrides.sizeBytes ?? file.size,
    mimeType: overrides.mimeType ?? file.type,
    isImage: overrides.isImage ?? true,
    localPreviewUrl: overrides.localPreviewUrl ?? "blob:preview-1",
    status: overrides.status ?? "ready",
    error: overrides.error ?? null,
    uploaded: overrides.uploaded ?? makeSummary({ messageId: null }),
  };
}

describe("剪贴板粘贴图片与文件提取", () => {
  test("无文件名截图自动命名 pasted-YYYYMMDD-HHmmss.png，同时含文本时保留纯文本标记", () => {
    const fixedDate = new Date(2027, 0, 2, 9, 5, 7);
    expect(formatPastedFilename("image/png", fixedDate)).toBe("pasted-20270102-090507.png");
    expect(formatPastedFilename("image/jpeg", fixedDate, 1)).toBe("pasted-20270102-090507-2.jpg");

    const unnamed = new File([new Uint8Array([0x89, 0x50])], "", { type: "image/png" });
    const generic = new File([new Uint8Array([0x89, 0x50])], "image.png", { type: "image/png" });
    const namedPdf = new File([new Uint8Array([0x25, 0x50])], "report.pdf", { type: "application/pdf" });

    const extracted = extractPastedFiles(
      {
        items: [
          { kind: "file", type: "image/png", getAsFile: () => unnamed },
          { kind: "file", type: "image/png", getAsFile: () => generic },
          { kind: "file", type: "application/pdf", getAsFile: () => namedPdf },
        ],
        getData: (fmt) => (fmt === "text/plain" ? "附带说明文字" : ""),
      },
      fixedDate,
    );

    expect(extracted.hasPlainText).toBe(true);
    expect(extracted.files.map((f) => f.name)).toEqual([
      "pasted-20270102-090507.png",
      "pasted-20270102-090507-2.png",
      "report.pdf",
    ]);
  });

  test("纯截图粘贴无文本时 hasPlainText 为 false", () => {
    const screenshot = new File([new Uint8Array([1, 2, 3])], "", { type: "image/webp" });
    const extracted = extractPastedFiles(
      {
        files: [screenshot],
        getData: () => "",
      },
      new Date(2027, 4, 18, 21, 30, 0),
    );
    expect(extracted.hasPlainText).toBe(false);
    expect(extracted.files[0]?.name).toBe("pasted-20270518-213000.webp");
  });
});

describe("附件选择校验与纯附件发送状态机", () => {
  test("校验单文件 10 MiB、最多 5 个附件与总计 20 MiB 上限", () => {
    const oversized = new File([new Uint8Array(MAX_ATTACHMENT_FILE_BYTES + 1)], "huge.bin");
    const empty = new File([], "empty.txt");
    const valid = [1, 2, 3, 4, 5, 6].map(
      (i) => new File([new Uint8Array(1024)], `file-${i}.txt`, { type: "text/plain" }),
    );

    const res = validateDraftAdditions([], [empty, oversized, ...valid]);
    expect(res.accepted).toHaveLength(5);
    expect(res.errors.length).toBeGreaterThanOrEqual(3);
    expect(res.errors.some((e) => e.includes("10 MiB"))).toBe(true);
    expect(res.errors.some((e) => e.includes("最多附加 5 个"))).toBe(true);

    // 总大小超 20 MiB 拦截
    const existingTwo = [
      makeDraft({ localId: "a", sizeBytes: 9 * 1024 * 1024 }),
      makeDraft({ localId: "b", sizeBytes: 9 * 1024 * 1024 }),
    ];
    const thirdBig = new File([new Uint8Array(4 * 1024 * 1024)], "third.bin");
    const totalRes = validateDraftAdditions(existingTwo, [thirdBig]);
    expect(totalRes.accepted).toHaveLength(0);
    expect(totalRes.errors[0]).toContain("20 MiB");
  });

  test("支持纯附件发送，上传中与失败态阻止发送，移除失败项后恢复且保留已上传 ID 供重试", () => {
    // 空草稿无附件不可发送
    expect(getChatSendState("   ", [], false)).toEqual({
      canSend: false,
      isUploading: false,
      hasFailed: false,
      readyAttachmentIds: [],
    });

    // 空文字 + 已就绪附件 → 可发送
    const ready = makeDraft({
      localId: "r1",
      status: "ready",
      uploaded: makeSummary({ id: "att_ready_1", messageId: null }),
    });
    expect(getChatSendState("", [ready], false)).toEqual({
      canSend: true,
      isUploading: false,
      hasFailed: false,
      readyAttachmentIds: ["att_ready_1"],
    });

    // 存在上传中附件 → 禁用发送
    const uploading = makeDraft({ localId: "u1", status: "uploading", uploaded: null });
    expect(getChatSendState("hello", [ready, uploading], false)).toMatchObject({
      canSend: false,
      isUploading: true,
      readyAttachmentIds: ["att_ready_1"],
    });

    // 存在失败附件 → 禁用发送；删除草稿项后恢复并保留已上传 ID
    const failed = makeDraft({ localId: "f1", status: "error", error: "网络中断", uploaded: null });
    expect(getChatSendState("hello", [ready, failed], false)).toMatchObject({
      canSend: false,
      hasFailed: true,
      readyAttachmentIds: ["att_ready_1"],
    });
    const afterDelete = [ready];
    expect(getChatSendState("", afterDelete, false)).toEqual({
      canSend: true,
      isUploading: false,
      hasFailed: false,
      readyAttachmentIds: ["att_ready_1"],
    });
  });
});

describe("输入区待发附件条与消息气泡附件卡片渲染", () => {
  test("DraftAttachmentBar 渲染 56×56 图片缩略图、失败重试按钮、非图片卡片与移除按钮", () => {
    const html = renderToStaticMarkup(
      <DraftAttachmentBar
        items={[
          makeDraft({ localId: "i1", filename: "snap.png", isImage: true, status: "ready" }),
          makeDraft({
            localId: "i2",
            filename: "broken.png",
            isImage: true,
            status: "error",
            error: "上传失败",
            uploaded: null,
          }),
          makeDraft({
            localId: "f1",
            filename: "config.yaml",
            isImage: false,
            localPreviewUrl: null,
            sizeBytes: 3072,
            status: "ready",
            uploaded: makeSummary({ id: "att_yaml", kind: "text", filename: "config.yaml", sizeBytes: 3072 }),
          }),
        ]}
        onRemove={() => {}}
        onRetry={() => {}}
      />,
    );

    expect(html).toContain("size-14");
    expect(html).toContain('alt="snap.png"');
    expect(html).toContain('aria-label="重试上传 broken.png"');
    expect(html).toContain('aria-label="移除附件 snap.png"');
    expect(html).toContain("config.yaml");
    expect(html).toContain(formatFileSize(3072));
  });

  test("UserMessageAttachments 渲染图片网格预览、文本附件 Docs 打开入口与二进制下载卡片", () => {
    const html = renderToStaticMarkup(
      <UserMessageAttachments
        attachments={[
          makeSummary({ id: "att_img_1", kind: "image", filename: "page-1.png" }),
          makeSummary({ id: "att_img_2", kind: "image", filename: "page-2.png" }),
          makeSummary({
            id: "att_txt_1",
            kind: "text",
            filename: "error.log",
            mimeType: "text/plain",
            sizeBytes: 4096,
            bbUri: "bb://scratch/uploads/att_txt_1-error.log",
          }),
          makeSummary({
            id: "att_bin_1",
            kind: "binary",
            filename: "archive.zip",
            mimeType: "application/zip",
            sizeBytes: 120_000,
            bbUri: null,
          }),
        ]}
        onPreviewImage={() => {}}
        onOpenDoc={() => {}}
      />,
    );

    // 2 张图片使用网格并带 inline 预览地址与点击预览按钮
    expect(html).toContain("grid-cols-2");
    expect(html).toContain('aria-label="预览图片 page-1.png"');
    expect(html).toContain("/api/attachments/att_img_1?inline=1");
    expect(html).toContain("/api/attachments/att_img_2?inline=1");

    // 文本附件同时带 Docs 打开入口与下载链接
    expect(html).toContain("error.log");
    expect(html).toContain('aria-label="在 Docs 中打开 error.log"');
    expect(html).toContain('href="/api/attachments/att_txt_1"');

    // 二进制附件带下载链接且不显示 Docs 按钮
    expect(html).toContain("archive.zip");
    expect(html).toContain('href="/api/attachments/att_bin_1"');
    expect(html).not.toContain('aria-label="在 Docs 中打开 archive.zip"');
  });
});
