import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { ArrowUpIcon } from "lucide-react"
import { Spinner } from "@/components/ui/spinner"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from "@/components/ui/input-group"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { toast } from "@/components/ui/toast"
import { post } from "@/lib/api.ts"
import { qk, useModels } from "@/lib/queries.ts"

/** 模型选择：官方 chatbot 模板的 ModelSelect 范式（Select 单选，选完即切换 Router 的模型）。 */
function ModelSelect({ disabled }: { disabled: boolean }) {
  const qc = useQueryClient()
  const { data } = useModels()
  const current = data?.current

  const items = React.useMemo(
    () => (data?.models ?? []).map((m) => ({ label: m.label, value: m.ref })),
    [data],
  )

  const setModel = useMutation({
    mutationFn: (ref: string) => post("/api/router/model", { ref }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.models })
      void qc.invalidateQueries({ queryKey: qk.router })
    },
    onError: (e) => toast.add({ title: "切换模型失败", description: e instanceof Error ? e.message : String(e) }),
  })

  return (
    <Select
      items={items}
      value={current}
      onValueChange={(next) => {
        if (typeof next === "string" && next !== current) setModel.mutate(next)
      }}
    >
      <SelectTrigger aria-label="模型" className="bg-background" disabled={disabled || setModel.isPending}>
        <SelectValue placeholder="默认模型" />
      </SelectTrigger>
      <SelectContent alignItemWithTrigger={false}>
        <SelectGroup>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  )
}

/** 对话输入：模型选择 + 多行输入 + 发送。写法对齐官方模板的 PromptForm。 */
export function ChatInput({
  busy,
  value,
  onChange,
  onSend,
  pending,
  disconnected,
}: {
  busy: boolean
  value: string
  onChange: (v: string) => void
  onSend: () => void
  pending: boolean
  disconnected: boolean
}) {
  function handleSubmit(event?: React.FormEvent) {
    event?.preventDefault()
    const text = value.trim()
    if (!text || pending || disconnected) return
    onSend()
  }

  return (
    <form onSubmit={handleSubmit}>
      <InputGroup>
        <InputGroupTextarea
          aria-label="发给 Router 的消息"
          placeholder="发消息给 Router…"
          className="max-h-[25svh] overflow-y-auto"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            // 中文输入法正在组字的 Enter 不算发送。
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              handleSubmit()
            }
          }}
        />
        <InputGroupAddon align="block-end">
          <ModelSelect disabled={disconnected} />
          <InputGroupButton
            type="submit"
            size="icon-sm"
            variant="default"
            aria-label={pending ? "发送中" : "发送"}
            className="ml-auto"
            disabled={disconnected || pending || !value.trim()}
          >
            {pending ? <Spinner /> : <ArrowUpIcon />}
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
      <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 px-1 pt-2 text-xs text-muted-foreground">
        <span role="status">{disconnected ? "连接恢复后可发送" : busy ? "Router 正在处理；新消息会插入当前轮次" : "发给 Router"}</span>
        <span className="hidden sm:inline">Enter 发送 · Shift + Enter 换行</span>
      </div>
    </form>
  )
}
