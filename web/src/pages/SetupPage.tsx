import { useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { BirdIcon, FolderInputIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { toast } from "@/components/ui/toast"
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
    onError: (e) => toast.add({ title: "没设置上", description: e instanceof Error ? e.message : String(e) }),
  })

  return (
    <div className="flex min-h-svh items-center justify-center p-6">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle className="flex items-center gap-2.5 text-base">
            <BirdIcon className="size-5 text-muted-foreground" />
            欢迎使用 pipa
          </CardTitle>
          <CardDescription>第一步：给知识库（vault）指定一个目录。建议是你 Obsidian 用的目录。</CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault()
              if (vault.trim()) setup.mutate()
            }}
          >
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="vault-path">vault 目录</FieldLabel>
                <Input
                  id="vault-path"
                  placeholder="比如 ~/Workspace/pipa-vault"
                  className="font-mono"
                  value={vault}
                  onChange={(e) => setVault(e.target.value)}
                />
                <FieldDescription>
                  目录里没有骨架时，pipa 会把 runbook、角色、日程、来源的模板落进去；90-Meta
                  已存在时不动它。
                </FieldDescription>
              </Field>
            </FieldGroup>
            <div>
              <Button type="submit" disabled={setup.isPending || !vault.trim()}>
                <FolderInputIcon data-icon="inline-start" />
                就用这个目录
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}
