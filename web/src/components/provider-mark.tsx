import type { ChatModel } from "@/components/arc/blocks/ai-chat/ai-chat"
import { ClaudeMark, GeminiColorMark, GrokMark, MistralColorMark, OpenaiMark, type MarkProps } from "@/components/arc/blocks/ai-chat/ai-chat-marks"

/** 已有品牌标记时沿用 Arc 图标，其余提供商使用首字母。 */
export function providerMark(provider: string): ChatModel["mark"] {
  switch (provider) {
    case "anthropic": return ClaudeMark
    case "google":
    case "google-vertex":
    case "google-gemini-cli": return GeminiColorMark
    case "openai":
    case "openai-codex": return OpenaiMark
    case "mistral": return MistralColorMark
    case "xai": return GrokMark
  }
  const letter = (provider[0] ?? "p").toUpperCase()
  return function Mark({ title, ...rest }: MarkProps) {
    return (
      <svg viewBox="0 0 24 24" role="img" aria-label={title} {...rest}>
        <rect x="1" y="1" width="22" height="22" rx="7" fill="var(--accent)" />
        <text x="12" y="16.5" textAnchor="middle" fontSize="12" fontWeight="500" fill="var(--accent-foreground)">{letter}</text>
      </svg>
    )
  }
}
