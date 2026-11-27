import { Button } from "@/components/ui/button"

/** 空态的快捷入口：点了直接发一条消息给 Router。 */
const suggestions = [
  { label: "现在状态怎么样？", prompt: "现在整体状态怎么样？有没有需要我处理的事？" },
  { label: "今天做什么", prompt: "看看今天的任务，建议我先做哪一件？" },
  { label: "回顾昨天", prompt: "读昨天的日记，跟我讲讲昨天发生了什么。" },
  { label: "建个任务", prompt: "我想建一个新任务，先问我标题和要做的事。" },
]

export function Suggestions({ onSelect, disabled }: { onSelect: (prompt: string) => void; disabled?: boolean }) {
  return (
    <div className="flex flex-wrap justify-center gap-2">
      {suggestions.map((suggestion) => (
        <Button key={suggestion.label} variant="outline" size="sm" disabled={disabled} onClick={() => onSelect(suggestion.prompt)}>
          {suggestion.label}
        </Button>
      ))}
    </div>
  )
}
