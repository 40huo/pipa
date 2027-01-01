import type { ScheduleKind } from "@pipa/protocol";
import { Button } from "@/components/ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog.tsx";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field.tsx";
import { Input } from "@/components/ui/input.tsx";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import type { useStudio } from "./useStudio.ts";

const SCHEDULE_KIND_ITEMS: Array<{ value: ScheduleKind; label: string }> = [
  { value: "every", label: "固定间隔 (every)" },
  { value: "cron", label: "Cron 表达式" },
  { value: "at", label: "指定时间 (at)" },
  { value: "idle", label: "闲时触发 (idle)" },
];

export function ScheduleDialog({
  schedDialogOpen, setSchedDialogOpen, schedTitle, setSchedTitle, schedKind, setSchedKind,
  schedExpr, setSchedExpr, schedProjectId, setSchedProjectId, schedRoleId, setSchedRoleId,
  schedPrompt, setSchedPrompt, projectItems, roleItems, createScheduleMutation,
}: ReturnType<typeof useStudio>["schedule"]) {
  return (
    <Dialog open={schedDialogOpen} onOpenChange={setSchedDialogOpen}>
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>新建定时日程</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <form
            id="create-schedule-form"
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              createScheduleMutation.mutate();
            }}
          >
            <Field>
              <FieldLabel>日程名称 *</FieldLabel>
              <Input
                value={schedTitle}
                onChange={(e) => setSchedTitle(e.target.value)}
                required
              />
            </Field>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel>触发类型</FieldLabel>
                <Select
                  items={SCHEDULE_KIND_ITEMS}
                  value={schedKind}
                  onValueChange={(v) => {
                    if (v) setSchedKind(v);
                  }}
                >
                  <SelectTrigger aria-label="触发类型">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {SCHEDULE_KIND_ITEMS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>
              <Field>
                <FieldLabel>表达式 *</FieldLabel>
                <Input
                  value={schedExpr}
                  onChange={(e) => setSchedExpr(e.target.value)}
                  className="font-mono"
                />
                <FieldDescription>如 1h、30m 或 0 9 * * *</FieldDescription>
              </Field>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel>归属项目</FieldLabel>
                <Select
                  items={projectItems}
                  value={schedProjectId}
                  onValueChange={(v) => {
                    if (v) setSchedProjectId(v);
                  }}
                >
                  <SelectTrigger aria-label="归属项目">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {projectItems.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>
              <Field>
                <FieldLabel>唤醒角色</FieldLabel>
                <Select
                  items={roleItems}
                  value={schedRoleId}
                  onValueChange={(v) => {
                    if (v) setSchedRoleId(v);
                  }}
                >
                  <SelectTrigger aria-label="唤醒角色">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {roleItems.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>
            </div>
            <Field>
              <FieldLabel>唤醒指令 *</FieldLabel>
              <Textarea
                aria-label="唤醒指令"
                value={schedPrompt}
                onChange={(e) => setSchedPrompt(e.target.value)}
                rows={3}
                placeholder="到期后要提醒或执行什么？"
              />
            </Field>
          </form>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>取消</DialogClose>
          <Button
            type="submit"
            form="create-schedule-form"
            loading={createScheduleMutation.isPending}
          >
            创建日程
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
