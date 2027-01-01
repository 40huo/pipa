// 前端对话附件状态、剪贴板提取、体积校验与 Canvas 入模压缩辅助（纯逻辑，支持无 DOM 离线单测）
import type { ChatAttachmentSummary } from "@pipa/protocol";

export const MAX_ATTACHMENT_COUNT = 5;
export const MAX_ATTACHMENT_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_ATTACHMENT_TOTAL_BYTES = 20 * 1024 * 1024; // 20 MiB
export const MODEL_IMAGE_MAX_EDGE = 1920;
export const MODEL_IMAGE_MAX_BYTES = Math.floor(1.5 * 1024 * 1024); // 1.5 MiB

const PREVIEWABLE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export interface DraftAttachment {
  localId: string;
  file: File;
  filename: string;
  sizeBytes: number;
  mimeType: string;
  isImage: boolean;
  localPreviewUrl: string | null;
  status: "uploading" | "ready" | "error";
  error: string | null;
  uploaded: ChatAttachmentSummary | null;
}

export interface ChatSendState {
  canSend: boolean;
  isUploading: boolean;
  hasFailed: boolean;
  readyAttachmentIds: string[];
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function isPreviewableImageFile(file: Pick<File, "type" | "name">): boolean {
  const mime = (file.type || "").toLowerCase();
  if (PREVIEWABLE_IMAGE_MIMES.has(mime)) return true;
  if (!mime) {
    return /\.(png|jpe?g|webp|gif)$/i.test(file.name);
  }
  return false;
}

function extFromImageMime(mime: string): string {
  switch (mime.toLowerCase()) {
    case "image/jpeg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    default:
      return "png";
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** 剪贴板无文件名截图默认命名：pasted-YYYYMMDD-HHmmss.png */
export function formatPastedFilename(mimeType: string, now = new Date(), index = 0): string {
  const stamp =
    `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}` +
    `-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
  const ext = extFromImageMime(mimeType);
  const suffix = index > 0 ? `-${index + 1}` : "";
  return `pasted-${stamp}${suffix}.${ext}`;
}

export interface ClipboardLike {
  items?: ArrayLike<{ kind: string; type: string; getAsFile(): File | null }>;
  files?: ArrayLike<File>;
  getData?: (format: string) => string;
}

/** 从粘贴事件提取文件；对无文件名截图自动命名，并保留是否同时含纯文本的判断 */
export function extractPastedFiles(
  clipboardData: ClipboardLike | null | undefined,
  now = new Date(),
): { files: File[]; hasPlainText: boolean } {
  if (!clipboardData) return { files: [], hasPlainText: false };
  const plainText = clipboardData.getData?.("text/plain") ?? "";
  const hasPlainText = plainText.length > 0;
  const rawFiles: File[] = [];

  if (clipboardData.items && clipboardData.items.length > 0) {
    for (let i = 0; i < clipboardData.items.length; i++) {
      const item = clipboardData.items[i];
      if (!item || item.kind !== "file") continue;
      const f = item.getAsFile();
      if (f) rawFiles.push(f);
    }
  } else if (clipboardData.files && clipboardData.files.length > 0) {
    for (let i = 0; i < clipboardData.files.length; i++) {
      const f = clipboardData.files[i];
      if (f) rawFiles.push(f);
    }
  }

  let pastedImgIndex = 0;
  const files = rawFiles.map((file) => {
    const trimmedName = (file.name ?? "").trim();
    const isUnnamedImage =
      file.type.startsWith("image/") &&
      (!trimmedName || trimmedName === "image.png" || trimmedName === "blob");
    if (!isUnnamedImage) return file;
    const nextName = formatPastedFilename(file.type || "image/png", now, pastedImgIndex++);
    return new File([file], nextName, {
      type: file.type || "image/png",
      lastModified: file.lastModified || now.getTime(),
    });
  });

  return { files, hasPlainText };
}

/** 校验新增附件的数量（≤5）、单文件体积（≤10 MiB）与总大小（≤20 MiB）限制 */
export function validateDraftAdditions(
  existing: readonly DraftAttachment[],
  incoming: readonly File[],
): { accepted: File[]; errors: string[] } {
  const accepted: File[] = [];
  const errors: string[] = [];
  let count = existing.length;
  let totalBytes = existing.reduce((sum, item) => sum + item.sizeBytes, 0);

  for (const file of incoming) {
    if (file.size <= 0) {
      errors.push(`「${file.name || "未命名文件"}」为空文件，已跳过`);
      continue;
    }
    if (file.size > MAX_ATTACHMENT_FILE_BYTES) {
      errors.push(`「${file.name}」超过单文件 10 MiB 上限`);
      continue;
    }
    if (count >= MAX_ATTACHMENT_COUNT) {
      errors.push(`单条消息最多附加 ${MAX_ATTACHMENT_COUNT} 个附件，已跳过「${file.name}」`);
      continue;
    }
    if (totalBytes + file.size > MAX_ATTACHMENT_TOTAL_BYTES) {
      errors.push(`附件总大小超过 20 MiB 上限，已跳过「${file.name}」`);
      continue;
    }
    accepted.push(file);
    count += 1;
    totalBytes += file.size;
  }

  return { accepted, errors };
}

/** 根据文本草稿与附件队列计算发送可用性（支持纯附件发送，上传中或有失败项时禁用发送） */
export function getChatSendState(
  draft: string,
  attachments: readonly DraftAttachment[],
  isSending: boolean,
): ChatSendState {
  const isUploading = attachments.some((a) => a.status === "uploading");
  const hasFailed = attachments.some((a) => a.status === "error");
  const readyAttachmentIds = attachments
    .filter((a): a is DraftAttachment & { uploaded: ChatAttachmentSummary } => a.status === "ready" && Boolean(a.uploaded))
    .map((a) => a.uploaded.id);
  const canSend =
    !isSending &&
    !isUploading &&
    !hasFailed &&
    (draft.trim().length > 0 || readyAttachmentIds.length > 0);
  return { canSend, isUploading, hasFailed, readyAttachmentIds };
}

/**
 * 浏览器端对超大栅格图片通过 Canvas 缩放生成入模副本（最长边 ≤ 1920px、≤ 1.5 MiB）。
 * 原始文件仍无损上传保存；未超限或非浏览器环境返回 null。
 */
export async function prepareModelImageForUpload(file: File): Promise<Blob | null> {
  if (!isPreviewableImageFile(file)) return null;
  if (typeof document === "undefined" || typeof Image === "undefined" || typeof URL.createObjectURL !== "function") {
    return null;
  }
  // 静态图/动图先读取尺寸；若尺寸与体积均在限额内无需压缩
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("无法解码图片"));
      el.src = objectUrl;
    });
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h) return null;
    const maxEdge = Math.max(w, h);
    if (maxEdge <= MODEL_IMAGE_MAX_EDGE && file.size <= MODEL_IMAGE_MAX_BYTES) {
      return null;
    }

    const scale = maxEdge > MODEL_IMAGE_MAX_EDGE ? MODEL_IMAGE_MAX_EDGE / maxEdge : 1;
    const targetW = Math.max(1, Math.round(w * scale));
    const targetH = Math.max(1, Math.round(h * scale));
    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, targetW, targetH);

    const targetMime = file.type === "image/png" ? "image/webp" : "image/jpeg";
    for (const quality of [0.88, 0.74, 0.58]) {
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), targetMime, quality),
      );
      if (blob && blob.size <= MODEL_IMAGE_MAX_BYTES) {
        return blob;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
