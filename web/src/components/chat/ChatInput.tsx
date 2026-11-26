import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { ArrowUpIcon } from "lucide-react"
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
function ModelSelect() {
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
      <SelectTrigger aria-label="模型" className="bg-background" disabled={setModel.isPending}>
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
}: {
  busy: boolean
  value: string
  onChange: (v: string) => void
  onSend: () => void
  pending: boolean
}) {
  function handleSubmit(event?: React.FormEvent) {
    event?.preventDefault()
    const text = value.trim()
    if (!text || pending) return
    onSend()
  }

  return (
    <form onSubmit={handleSubmit}>
      <InputGroup>
        <InputGroupTextarea
          placeholder={busy ? "Router 在忙，这条会插进它正在做的事…" : "对 Router 说…"}
          className="p-3.5"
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
          <ModelSelect />
          <InputGroupButton
            type="submit"
            size="icon-sm"
            variant="default"
            aria-label="发送"
            className="ml-auto"
            disabled={pending || !value.trim()}
          >
            <ArrowUpIcon />
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </form>
  )
}
