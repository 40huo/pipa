import { useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Bird, FolderInput } from "lucide-react"
import { Alert } from "@/components/arc/alert/alert"
import { Button } from "@/components/arc/button/button"
import { Card } from "@/components/arc/card/card"
import { Input } from "@/components/arc/input/input"
import { toast } from "@/lib/toast.ts"
import { post } from "@/lib/api.ts"
import { qk } from "@/lib/queries.ts"

/** 首次启动：指定 vault 目录。 */
export function SetupPage() {
  const [vault, setVault] = useState("")
  const qc = useQueryClient()
  const setup = useMutation({
    mutationFn: () => post("/api/setup", { vault }),
    onSuccess: () => {
      toast.add({ title: "vault 已就绪，pipa 开始干活" })
      void qc.invalidateQueries({ queryKey: qk.state })
    },
    onError: (e) => toast.add({ title: "没设置上", description: e instanceof Error ? e.message : String(e), type: "error" }),
  })

  return (
    <div className="grid min-h-svh place-items-center p-6">
      <Card
        title="欢迎使用 pipa"
        description="第一步：给知识库（vault）指定一个目录。建议是你 Obsidian 用的目录。"
        media={<Bird size={18} strokeWidth={1.75} aria-hidden="true" />}
        className="w-full max-w-md"
      >
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            if (vault.trim()) setup.mutate()
          }}
        >
          <Input
            label="vault 目录"
            placeholder="比如 ~/Workspace/pipa-vault"
            description="目录里没有骨架时，pipa 会把 runbook、角色、日程、来源的模板落进去；90-Meta 已存在时不动它。"
            value={vault}
            onChange={(e) => setVault(e.target.value)}
          />
          {setup.isError && <Alert tone="danger" title="没设置上">{setup.error.message}</Alert>}
          <div>
            <Button type="submit" disabled={setup.isPending || !vault.trim()}>
              <FolderInput size={14} />
              就用这个目录
            </Button>
          </div>
        </form>
      </Card>
    </div>
  )
}
