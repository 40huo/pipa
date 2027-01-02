// 示教录制工作台弹窗（Studio 技能库入口）：发起录制 → 逐步记录操作步骤 → 模型总结 SKILL.md 草稿 → OCC 原子写入 bb://skills/<slug>.md 并绑定角色
import type {
  AgentRole,
  Project,
  TeachApproveResult,
  TeachDraftResult,
  TeachStepInput,
  TeachStepKind,
  TeachTraceSummary,
} from "@pipa/protocol";
import {
  AlertTriangle,
  CheckCircle2,
  CircleDot,
  History,
  Plus,
  Sparkles,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Checkbox } from "@/components/ui/checkbox.tsx";
import {
  Dialog,
  DialogClose,
  DialogDescription,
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
import { errorMessage } from "@/lib/utils.ts";
import { api } from "../../lib/query.ts";
import { rpcCall } from "../../lib/rpc.ts";

export type TeachApproveConflict = Extract<TeachApproveResult, { ok: false }>;

const STEP_KIND_ITEMS: Array<{ value: TeachStepKind; label: string }> = [
  { value: "navigate", label: "navigate（跳转页面）" },
  { value: "click", label: "click（点击操作）" },
  { value: "type", label: "type（输入内容）" },
  { value: "api_call", label: "api_call（接口调用）" },
  { value: "note", label: "note（备注说明）" },
];

const INJECT_MODE_ITEMS = [
  { value: "on_demand", label: "on_demand（按需披露，推荐）" },
  { value: "always", label: "always（常驻注入）" },
];

interface TeachSessionState {
  traceUri: string;
  title: string;
  skillSlug: string;
  projectId: string;
  steps: TeachStepInput[];
}

export interface TeachRecorderDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  roles: AgentRole[];
  projects?: Project[];
  onApproved: (result: { uri: string; rev: number; skillName: string }) => Promise<void> | void;
  onNotice: (tone: "success" | "info" | "danger", msg: string) => void;
  initialSession?: TeachSessionState | null;
  initialDraft?: TeachDraftResult | null;
}

export function TeachRecorderStepsPreview({ steps }: { steps: TeachStepInput[] }) {
  if (steps.length === 0) {
    return (
      <div className="rounded-md border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
        尚未记录操作步骤，请使用下方表单逐步添加 navigate / click / type / api_call / note。
      </div>
    );
  }
  return (
    <ol className="flex flex-col gap-1.5 rounded-md border border-border bg-code p-2.5 text-xs">
      {steps.map((s, idx) => (
        <li key={idx} className="flex flex-wrap items-baseline gap-1.5 font-mono text-[11px]">
          <span className="text-muted-foreground">{idx + 1}.</span>
          <Badge size="sm" variant="secondary">
            {s.kind}
          </Badge>
          {s.target ? <span className="text-foreground">{s.target}</span> : null}
          {s.value ? <span className="text-info-foreground">= {JSON.stringify(s.value)}</span> : null}
          {s.detail ? <span className="font-sans text-muted-foreground">— {s.detail}</span> : null}
        </li>
      ))}
    </ol>
  );
}

export function TeachRecorderDialog({
  open,
  onOpenChange,
  roles,
  projects = [],
  onApproved,
  onNotice,
  initialSession = null,
  initialDraft = null,
}: TeachRecorderDialogProps) {
  const [session, setSession] = useState<TeachSessionState | null>(initialSession);
  const [draft, setDraft] = useState<TeachDraftResult | null>(initialDraft);
  const [traces, setTraces] = useState<TeachTraceSummary[]>([]);

  // 步骤 1：新建示教会话表单
  const [titleInput, setTitleInput] = useState("");
  const [projectId, setProjectId] = useState("personal-ops");

  // 步骤 2：追加操作步骤表单
  const [stepKind, setStepKind] = useState<TeachStepKind>("navigate");
  const [stepTarget, setStepTarget] = useState("");
  const [stepValue, setStepValue] = useState("");
  const [stepDetail, setStepDetail] = useState("");

  // 步骤 3：草稿审阅与采纳表单
  const [draftName, setDraftName] = useState(initialDraft?.name ?? "");
  const [draftSlug, setDraftSlug] = useState(initialDraft?.slug ?? "");
  const [draftDesc, setDraftDesc] = useState(initialDraft?.description ?? "");
  const [draftInjectMode, setDraftInjectMode] = useState<"on_demand" | "always">(
    initialDraft?.injectMode ?? "on_demand",
  );
  const [draftContent, setDraftContent] = useState(initialDraft?.contentMd ?? "");
  const [bindRoleIds, setBindRoleIds] = useState<string[]>([]);
  const [conflict, setConflict] = useState<TeachApproveConflict | null>(null);

  const [busy, setBusy] = useState(false);

  const projectItems =
    projects.length > 0
      ? projects.map((p) => ({ value: p.id, label: p.title }))
      : [{ value: "personal-ops", label: "通用项目 (personal-ops)" }];

  useEffect(() => {
    if (!open) return;
    void api
      .teachTraces()
      .then((list) => setTraces(list))
      .catch(() => {
        // 读取历史轨迹失败不影响新发起示教
      });
  }, [open]);

  const resetAll = () => {
    setSession(null);
    setDraft(null);
    setConflict(null);
    setTitleInput("");
    setStepTarget("");
    setStepValue("");
    setStepDetail("");
    setBindRoleIds([]);
  };

  const applyDraft = (res: TeachDraftResult) => {
    setDraft(res);
    setDraftName(res.name);
    setDraftSlug(res.slug);
    setDraftDesc(res.description);
    setDraftInjectMode(res.injectMode);
    setDraftContent(res.contentMd);
    setConflict(null);
  };

  const handleStart = async () => {
    const title = titleInput.trim();
    if (!title) return;
    setBusy(true);
    try {
      const created = await rpcCall(
        "teach.start",
        { title, projectId: projectId || "personal-ops" },
        { mutate: true },
      );
      setSession({
        traceUri: created.traceUri,
        title: created.title,
        skillSlug: created.skillSlug,
        projectId: created.projectId,
        steps: created.steps ?? [],
      });
      setDraft(null);
      setConflict(null);
      onNotice("info", `已开始示教录制：${created.traceUri}`);
    } catch (err) {
      onNotice("danger", `发起示教会话失败：${errorMessage(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleAppendStep = async () => {
    if (!session) return;
    if (!stepTarget.trim() && !stepValue.trim() && !stepDetail.trim()) return;
    setBusy(true);
    try {
      const step: TeachStepInput = {
        kind: stepKind,
        ...(stepTarget.trim() ? { target: stepTarget.trim() } : {}),
        ...(stepValue.trim() ? { value: stepValue.trim() } : {}),
        ...(stepDetail.trim() ? { detail: stepDetail.trim() } : {}),
        ts: Date.now(),
      };
      await rpcCall("teach.step", { traceUri: session.traceUri, ...step }, { mutate: true });
      setSession({ ...session, steps: [...session.steps, step] });
      setStepTarget("");
      setStepValue("");
      setStepDetail("");
    } catch (err) {
      onNotice("danger", `记录步骤失败：${errorMessage(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleGenerateDraft = async (traceUri?: string, title?: string, skillSlug?: string) => {
    const targetUri = traceUri ?? session?.traceUri;
    if (!targetUri) return;
    setBusy(true);
    try {
      const res = await rpcCall("teach.draft", {
        traceUri: targetUri,
        title: title ?? session?.title,
        skillSlug: skillSlug ?? session?.skillSlug,
      });
      if (!session && traceUri) {
        setSession({
          traceUri,
          title: res.name,
          skillSlug: res.slug,
          projectId: "personal-ops",
          steps: [],
        });
      }
      applyDraft(res);
      if (!res.executed && res.reason === "model_unconfigured") {
        onNotice("info", "当前未配置可用模型，已生成原始步骤模板，请人工补充确认后采纳");
      } else {
        onNotice("success", `已生成 SKILL.md 草稿预览：${res.skillUri}`);
      }
    } catch (err) {
      onNotice("danger", `生成技能草稿失败：${errorMessage(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleApprove = async () => {
    if (!draft) return;
    setBusy(true);
    try {
      const res = await rpcCall(
        "teach.approve",
        {
          traceUri: draft.traceUri,
          slug: draftSlug.trim() || draft.slug,
          name: draftName.trim() || draft.name,
          description: draftDesc.trim(),
          injectMode: draftInjectMode,
          contentMd: draftContent,
          expectedVersion: draft.baseVersionToken,
          bindRoleIds,
          actor: "human",
        },
        { mutate: true },
      );
      if (!res.ok) {
        setConflict(res);
        onNotice("danger", `写入冲突：目标技能版本已变更为 ${res.currentVersion}`);
        return;
      }
      await onApproved({
        uri: res.uri,
        rev: res.entry.rev,
        skillName: res.skill.name,
      });
      onNotice("success", `已按 OCC 原子写入 ${res.uri} (r${res.entry.rev}) 并同步到技能库`);
      resetAll();
      onOpenChange(false);
    } catch (err) {
      onNotice("danger", `采纳技能失败：${errorMessage(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const toggleRole = (roleId: string, checked: boolean) => {
    setBindRoleIds((prev) =>
      checked ? [...new Set([...prev, roleId])] : prev.filter((id) => id !== roleId),
    );
  };

  const stepIndex = draft ? 3 : session ? 2 : 1;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setConflict(null);
        onOpenChange(next);
      }}
    >
      <DialogPopup className="sm:max-w-2xl" data-testid="teach-recorder-dialog">
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle>示教录制（Teach-a-Task）</DialogTitle>
            <Badge size="sm" variant="info" className="font-mono">
              步骤 {stepIndex}/3
            </Badge>
          </div>
          <DialogDescription>
            记录可复用操作轨迹到 <code className="font-mono">bb://scratch/demo-*.md</code>，
            经模型起草并由你审阅后按 OCC 原子写入 <code className="font-mono">bb://skills/&lt;slug&gt;.md</code>。
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="flex flex-col gap-4">
            {/* 阶段 1：发起新录制或从历史轨迹生成草稿 */}
            {!session && !draft ? (
              <>
                <div className="grid gap-3 sm:grid-cols-[1fr_180px]">
                  <Field>
                    <FieldLabel>流程 / 技能名称 *</FieldLabel>
                    <Input
                      value={titleInput}
                      onChange={(e) => setTitleInput(e.target.value)}
                      placeholder="例如：月度报销发票导出"
                    />
                  </Field>
                  <Field>
                    <FieldLabel>所属项目</FieldLabel>
                    <Select
                      items={projectItems}
                      value={projectId}
                      onValueChange={(v) => {
                        if (v) setProjectId(v);
                      }}
                    >
                      <SelectTrigger aria-label="所属项目" className="min-w-0">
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
                </div>

                {traces.length > 0 ? (
                  <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/25 p-3">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <History className="size-3.5 text-muted-foreground" />
                      <span>最近示教轨迹（可直接生成 SKILL.md 草稿）</span>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      {traces.slice(0, 6).map((t) => (
                        <div
                          key={t.uri}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-medium text-foreground">{t.title}</div>
                            <div className="truncate font-mono text-[10px] text-muted-foreground">
                              {t.uri} · {t.stepCount} 步
                            </div>
                          </div>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onClick={() => void handleGenerateDraft(t.uri, t.title, t.skillSlug)}
                          >
                            <Sparkles />
                            <span>生成草稿</span>
                          </Button>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
              </>
            ) : null}

            {/* 阶段 2：逐步记录操作步骤 */}
            {session && !draft ? (
              <div className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/35 px-3 py-2 text-xs">
                  <div className="flex min-w-0 items-center gap-2">
                    <CircleDot className="size-3.5 shrink-0 text-info-foreground" />
                    <span className="truncate font-medium text-foreground">{session.title}</span>
                    <span className="truncate font-mono text-[10px] text-muted-foreground">
                      {session.traceUri}
                    </span>
                  </div>
                  <Badge size="sm" variant="secondary" className="font-mono tabular-nums">
                    已记录 {session.steps.length} 步
                  </Badge>
                </div>

                <TeachRecorderStepsPreview steps={session.steps} />

                <div className="grid gap-2.5 rounded-lg border border-border p-3 sm:grid-cols-2">
                  <Field>
                    <FieldLabel>步骤类型</FieldLabel>
                    <Select
                      items={STEP_KIND_ITEMS}
                      value={stepKind}
                      onValueChange={(v) => {
                        if (v) setStepKind(v as TeachStepKind);
                      }}
                    >
                      <SelectTrigger aria-label="步骤类型" className="min-w-0">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectPopup>
                        {STEP_KIND_ITEMS.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </Field>
                  <Field>
                    <FieldLabel>目标（URL / 元素 / 接口）</FieldLabel>
                    <Input
                      value={stepTarget}
                      onChange={(e) => setStepTarget(e.target.value)}
                      placeholder="例如：GET /api/v1/invoices"
                      className="font-mono text-xs"
                    />
                  </Field>
                  <Field>
                    <FieldLabel>输入值（可选）</FieldLabel>
                    <Input
                      value={stepValue}
                      onChange={(e) => setStepValue(e.target.value)}
                      placeholder="例如：month=current"
                      className="font-mono text-xs"
                    />
                  </Field>
                  <Field>
                    <FieldLabel>说明（可选）</FieldLabel>
                    <Input
                      value={stepDetail}
                      onChange={(e) => setStepDetail(e.target.value)}
                      placeholder="补充该步目的或注意事项"
                    />
                  </Field>
                  <div className="flex justify-end sm:col-span-2">
                    <Button
                      size="xs"
                      variant="outline"
                      loading={busy}
                      disabled={!stepTarget.trim() && !stepValue.trim() && !stepDetail.trim()}
                      onClick={() => void handleAppendStep()}
                    >
                      <Plus />
                      <span>添加步骤</span>
                    </Button>
                  </div>
                </div>
              </div>
            ) : null}

            {/* 阶段 3：审阅编辑 SKILL.md 草稿并采纳 */}
            {draft ? (
              <div className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <Badge size="sm" variant="info">
                    草稿预览
                  </Badge>
                  <Badge size="sm" variant="outline" className="font-mono">
                    OCC 基线：{draft.baseVersionToken}
                  </Badge>
                  <span className="font-mono text-[11px] text-muted-foreground">
                    来源：{draft.traceUri}
                  </span>
                </div>

                {!draft.executed && draft.reason === "model_unconfigured" ? (
                  <Alert variant="info">
                    <Sparkles />
                    <AlertTitle>未配置可用模型，已生成原始步骤模板</AlertTitle>
                    <AlertDescription>
                      请直接编辑下方 Markdown 内容补充触发条件与说明后再采纳落盘。
                    </AlertDescription>
                  </Alert>
                ) : null}

                {conflict ? (
                  <Alert variant="warning">
                    <AlertTriangle />
                    <AlertTitle>写入冲突：目标技能文档已被并发修改</AlertTitle>
                    <AlertDescription>
                      期望版本 <span className="font-mono">{conflict.expectedVersion}</span>，
                      当前最新版本 <span className="font-mono">{conflict.currentVersion}</span>
                      （由 {conflict.updatedBy || "未知"} 更新）。本次未覆盖写入。
                    </AlertDescription>
                  </Alert>
                ) : null}

                <div className="grid gap-3 sm:grid-cols-3">
                  <Field>
                    <FieldLabel>技能名称 *</FieldLabel>
                    <Input
                      value={draftName}
                      onChange={(e) => setDraftName(e.target.value)}
                    />
                  </Field>
                  <Field>
                    <FieldLabel>Slug *</FieldLabel>
                    <Input
                      value={draftSlug}
                      onChange={(e) => setDraftSlug(e.target.value)}
                      className="font-mono"
                    />
                    <FieldDescription className="font-mono text-[10px]">
                      bb://skills/{draftSlug || draft.slug}.md
                    </FieldDescription>
                  </Field>
                  <Field>
                    <FieldLabel>注入模式</FieldLabel>
                    <Select
                      items={INJECT_MODE_ITEMS}
                      value={draftInjectMode}
                      onValueChange={(v) => {
                        if (v) setDraftInjectMode(v as "on_demand" | "always");
                      }}
                    >
                      <SelectTrigger aria-label="注入模式" className="min-w-0">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectPopup>
                        {INJECT_MODE_ITEMS.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </Field>
                </div>

                <Field>
                  <FieldLabel>摘要描述</FieldLabel>
                  <Input
                    value={draftDesc}
                    onChange={(e) => setDraftDesc(e.target.value)}
                    placeholder="供模型决定何时按需读取该技能"
                  />
                </Field>

                <Field>
                  <FieldLabel>SKILL.md 全文预览与编辑 *</FieldLabel>
                  <Textarea
                    rows={10}
                    value={draftContent}
                    onChange={(e) => setDraftContent(e.target.value)}
                    className="font-mono text-xs"
                  />
                </Field>

                {roles.length > 0 ? (
                  <div className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/25 p-2.5 text-xs">
                    <span className="font-medium text-foreground">采纳后立即绑定到角色（可选）</span>
                    <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                      {roles.map((r) => (
                        <label key={r.id} className="inline-flex cursor-pointer items-center gap-1.5">
                          <Checkbox
                            checked={bindRoleIds.includes(r.id)}
                            onCheckedChange={(v) => toggleRole(r.id, Boolean(v))}
                          />
                          <span>{r.name}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </DialogPanel>

        <DialogFooter>
          {stepIndex > 1 ? (
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => (draft ? setDraft(null) : resetAll())}
              className="me-auto"
            >
              {draft ? "返回编辑步骤" : "重置"}
            </Button>
          ) : null}
          <DialogClose render={<Button variant="outline" />}>取消</DialogClose>
          {stepIndex === 1 ? (
            <Button loading={busy} disabled={!titleInput.trim()} onClick={() => void handleStart()}>
              开始示教
            </Button>
          ) : stepIndex === 2 ? (
            <Button loading={busy} onClick={() => void handleGenerateDraft()}>
              <Sparkles />
              <span>结束并生成草稿</span>
            </Button>
          ) : (
            <Button
              loading={busy}
              disabled={!draftName.trim() || !draftSlug.trim() || !draftContent.trim()}
              onClick={() => void handleApprove()}
            >
              <CheckCircle2 />
              <span>采纳并写入技能库</span>
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
