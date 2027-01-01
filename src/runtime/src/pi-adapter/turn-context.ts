import { formatLocalWallClock } from "@pipa/core";
import type { ImageContent, TextContent, UserInput } from "../host.ts";

export interface TurnContextHeaderInput {
  nowMs: number;
  timezone: string;
  triggerHeader?: string;
  originMessageId?: string | null;
  presenceHeader?: string;
}

/**
 * 构建每轮必变的动态帧头（[NOW]/[TRIGGER]/[ORIGIN]/[PRESENCE]）。
 * 该动态头注入当轮 UserInput 头部而非 System Prompt，避免击穿 Prompt/KV Cache 前缀。
 */
export function formatTurnContextHeader(input: TurnContextHeaderInput): string {
  const lines = [
    `[NOW] ${formatLocalWallClock(input.nowMs, input.timezone)}`,
    `[TRIGGER] ${input.triggerHeader || "direct"}`,
    ...(input.originMessageId ? [`[ORIGIN] ${input.originMessageId}`] : []),
    ...(input.presenceHeader ? [input.presenceHeader] : []),
  ];
  return lines.join("\n");
}

/**
 * 将当轮动态上下文头安全前置到 UserInput（兼容纯文本与多模态 TextContent | ImageContent 数组）。
 * 不修改入参对象，确保外部展示或持久化消息原文不受污染。
 */
export function prependTurnContext(content: UserInput, header: string): UserInput {
  if (!header) return content;
  if (typeof content === "string") {
    return content.length > 0 ? `${header}\n\n${content}` : header;
  }
  const blocks: Array<TextContent | ImageContent> = content.map((block) => ({ ...block }));
  const firstTextIdx = blocks.findIndex((block): block is TextContent => block.type === "text");
  if (firstTextIdx >= 0) {
    const first = blocks[firstTextIdx] as TextContent;
    blocks[firstTextIdx] = {
      ...first,
      text: first.text.length > 0 ? `${header}\n\n${first.text}` : header,
    };
    return blocks;
  }
  return [{ type: "text", text: header }, ...blocks];
}
