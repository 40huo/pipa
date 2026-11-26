import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useForm } from "@tanstack/react-form"
import { ListPlusIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { toast } from "@/components/ui/toast"
import { post } from "@/lib/api.ts"
import { qk } from "@/lib/queries.ts"

/** 今日页的快速新建。 */
export function NewTaskForm() {
  const qc = useQueryClient()
  const create = useMutation({
    mutationFn: (v: { title: string; instructions: string; dispatch: boolean }) =>
      post<{ id: string }>("/api/tasks", { title: v.title, instructions: v.instructions || undefined, dispatch: v.dispatch }),
    onSuccess: () => {
      toast.add({ title: "已记下" })
      void qc.invalidateQueries({ queryKey: qk.state })
    },
    onError: (e) => toast.add({ title: "没记上", description: e instanceof Error ? e.message : String(e) }),
  })

  const form = useForm({
    defaultValues: { title: "", instructions: "", dispatch: true },
    onSubmit: ({ value }) => {
      create.mutate(value)
      form.reset()
    },
  })

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm">记一件新任务</CardTitle>
        <CardDescription>一句话写清要做什么；勾上派工就直接开工。</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            e.stopPropagation()
            void form.handleSubmit()
          }}
        >
          <FieldGroup>
            <form.Field name="title">
              {(field) => (
                <Field data-invalid={!field.state.value.trim() && field.state.meta.isTouched}>
                  <FieldLabel htmlFor="new-task-title">要做什么</FieldLabel>
                  <Input
                    id="new-task-title"
                    placeholder="一句话"
                    value={field.state.value}
                    onBlur={field.handleBlur}
                    onChange={(e) => field.handleChange(e.target.value)}
                  />
                </Field>
              )}
            </form.Field>
            <form.Field name="instructions">
              {(field) => (
                <Field>
                  <FieldLabel htmlFor="new-task-instructions">怎么算完成（可选）</FieldLabel>
                  <Textarea
                    id="new-task-instructions"
                    placeholder="验收标准、边界、要参考的文件…"
                    className="min-h-16"
                    value={field.state.value}
                    onBlur={field.handleBlur}
                    onChange={(e) => field.handleChange(e.target.value)}
                  />
                </Field>
              )}
            </form.Field>
            <form.Field name="dispatch">
              {(field) => (
                <Field>
                  <label htmlFor="new-task-dispatch" className="flex items-center gap-2 text-sm">
                    <Checkbox
                      id="new-task-dispatch"
                      checked={field.state.value}
                      onCheckedChange={(c) => field.handleChange(c === true)}
                    />
                    建完立刻派给 Worker
                  </label>
                  <FieldDescription>会真实起一个模型会话，确认这条值得跑再勾。</FieldDescription>
                </Field>
              )}
            </form.Field>
          </FieldGroup>
          <form.Subscribe selector={(s) => s.values.title}>
            {(title) => (
              <Button type="submit" size="sm" disabled={create.isPending || !title.trim()}>
                <ListPlusIcon data-icon="inline-start" />
                记下
              </Button>
            )}
          </form.Subscribe>
        </form>
      </CardContent>
    </Card>
  )
}
