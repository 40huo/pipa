import type { AutonomyMode, Task } from "@pipa/protocol";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge.tsx";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field.tsx";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { qk } from "@/lib/query.ts";
import { rpcCall } from "@/lib/rpc.ts";
import { errorMessage } from "@/lib/utils.ts";

const options = [
  { value: "default", label: "沿用项目策略" },
  { value: "supervised", label: "主管自动派发" },
  { value: "manual", label: "人工确认" },
];

export function AutonomyBadge({ task }: { task: Task }) {
  const manual = task.effectiveAutonomyMode === "manual";
  if (!manual && !task.autonomyMode) return null;
  return <Badge size="sm" variant={manual ? "warning" : "secondary"} className="shrink-0">
    {manual ? "人工确认" : "主管派发"}
  </Badge>;
}

export function AutonomyPicker({ value, onChange, disabled, inherited }: {
  value?: AutonomyMode | null; onChange: (mode: AutonomyMode | null) => void; disabled?: boolean; inherited?: boolean;
}) {
  return (
    <Field className="gap-1.5">
      <div className="flex flex-wrap items-center gap-3">
        <FieldLabel>任务自主度</FieldLabel>
        <Select items={options} value={value ?? "default"} disabled={disabled}
          onValueChange={mode => onChange(mode === "manual" || mode === "supervised" ? mode : null)}>
          <SelectTrigger size="sm" aria-label="任务自主度"><SelectValue /></SelectTrigger>
          <SelectPopup>
            {options.map(opt => <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>)}
          </SelectPopup>
        </Select>
      </div>
      <FieldDescription>
        {inherited ? "父任务要求人工确认。当前任务必须由人派发和验收。" :
          value === "manual" ? "本任务和子任务均需在详情中手动派发，由人验收后才能推进阶段。" :
          "主管可自动派发并验收普通子任务。顶层任务、高风险子任务和合并代码仍需人确认。"}
      </FieldDescription>
    </Field>
  );
}

export function TaskAutonomy({ task }: { task: Task }) {
  const qc = useQueryClient();
  const mutation = useMutation({
    mutationFn: (autonomyMode: AutonomyMode | null) =>
      rpcCall("tasks.update", { id: task.id, autonomyMode, actor: "human" }, { mutate: true }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["task"] });
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
    },
  });
  return (
    <div className="grid gap-1">
      <AutonomyPicker value={task.autonomyMode} disabled={mutation.isPending}
        inherited={task.effectiveAutonomyMode === "manual" && task.autonomyMode !== "manual"}
        onChange={mode => mutation.mutate(mode)} />
      {mutation.error ? <p className="text-xs text-destructive" role="alert">{errorMessage(mutation.error)}</p> : null}
    </div>
  );
}
