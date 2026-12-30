// 纯字节阈值 8KB Auto-Spill 护栏：防止超长工具输出撑爆 LLM 上下文窗口
import type { BlobStore } from "@pipa/platform";
import { redactTraceText, sha256Hex, type ExecutionTraceService, type UnifiedBlackboard } from "@pipa/core";

export const DEFAULT_SPILL_THRESHOLD_BYTES = 8192;
const HEAD_CHARS = 1500;
const TAIL_CHARS = 800;

export interface SpillOutcome {
  text: string;
  spilled: boolean;
  spillUri?: string;
  totalBytes: number;
}

export async function maybeSpillOutput(
  text: string,
  deps: {
    blobs: BlobStore;
    bb: UnifiedBlackboard;
    updatedBy: string;
    thresholdBytes?: number;
    traces?: ExecutionTraceService;
  },
): Promise<SpillOutcome> {
  const rawBytes = new TextEncoder().encode(text);
  const threshold = deps.thresholdBytes ?? DEFAULT_SPILL_THRESHOLD_BYTES;
  if (rawBytes.byteLength <= threshold) {
    return { text, spilled: false, totalBytes: rawBytes.byteLength };
  }

  text = deps.traces?.clean(text) ?? redactTraceText(text);
  const bytes = new TextEncoder().encode(text);
  const hash = await sha256Hex(bytes);
  const shortHash = hash.slice(0, 12);
  const blobKey = `scratch/spill-${shortHash}.txt`;
  const spillUri = `bb://scratch/spill-${shortHash}.txt`;

  await deps.blobs.put(blobKey, bytes, { contentType: "text/plain; charset=utf-8" });
  await deps.bb.write({
    uri: spillUri,
    title: `Spill ${shortHash}`,
    body: text,
    tags: ["scratch", "spill"],
    updatedBy: deps.updatedBy,
  });

  const head = text.slice(0, HEAD_CHARS);
  const tail = text.slice(-TAIL_CHARS);
  const preview = [
    `[AUTO-SPILL] 输出共 ${bytes.byteLength} 字节，超过 ${threshold} 字节阈值，完整内容已存入 ${spillUri}。`,
    `可用 bb_read(uri="${spillUri}", offset=..., limit=...) 或 grep 按需读取。`,
    `--- HEAD (${HEAD_CHARS} chars) ---`,
    head,
    `--- ... 省略中间内容 ... ---`,
    `--- TAIL (${TAIL_CHARS} chars) ---`,
    tail,
  ].join("\n");

  return {
    text: preview,
    spilled: true,
    spillUri,
    totalBytes: bytes.byteLength,
  };
}
