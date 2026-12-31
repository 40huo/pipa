// 首次启动 3 步引导流（全 Coss UI 原语与语义 Token，DialogPanel 滚动 + 底部固定）
import type {
  AgentRole,
  LlmApiProtocol,
  LlmProbeResult,
  LlmProviderUpsertInput,
} from "@pipa/protocol";
import { AlertCircle, ArrowRight, Check, CheckCircle2, Sparkles } from "lucide-react";
import { useState } from "react";
import { cn } from "@/lib/utils";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Frame, FramePanel } from "@/components/ui/frame";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { rpcCall } from "../lib/rpc.ts";
import { SecretInput } from "./SecretInput.tsx";

export const ONBOARDING_STORAGE_KEY = "pipa_v3_onboarding_done";

const PROTOCOL_DEFAULTS: Record<LlmApiProtocol, { baseUrl: string; model: string; label: string }> = {
  "openai-completions": {
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
    label: "OpenAI 兼容",
  },
  "anthropic-messages": {
    baseUrl: "https://api.anthropic.com",
    model: "claude-sonnet-4-20250514",
    label: "Anthropic",
  },
  "google-generative-ai": {
    baseUrl: "https://generativelanguage.googleapis.com",
    model: "gemini-2.5-flash",
    label: "Google Gemini",
  },
  "openai-responses": {
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1",
    label: "OpenAI Responses",
  },
};

const PROTOCOL_ITEMS = (Object.keys(PROTOCOL_DEFAULTS) as LlmApiProtocol[]).map((k) => ({
  value: k,
  label: PROTOCOL_DEFAULTS[k].label,
}));

export interface OnboardingDialogProps {
  open: boolean;
  roles: AgentRole[];
  onClose: () => void;
  onCompleted: (opts?: { openChat?: boolean; draft?: string }) => void;
  onModelSaved: () => void;
}

export function OnboardingDialog({
  open,
  roles,
  onClose,
  onCompleted,
  onModelSaved,
}: OnboardingDialogProps) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [protocol, setProtocol] = useState<LlmApiProtocol>("openai-completions");
  const [name, setName] = useState("默认模型");
  const [baseUrl, setBaseUrl] = useState(PROTOCOL_DEFAULTS["openai-completions"].baseUrl);
  const [model, setModel] = useState(PROTOCOL_DEFAULTS["openai-completions"].model);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [savedModel, setSavedModel] = useState(false);
  const [feedback, setFeedback] = useState<{
    variant: "success" | "error" | "info";
    title: string;
    detail?: string;
  } | null>(null);

  const handleProtocolChange = (next: LlmApiProtocol) => {
    setProtocol(next);
    setBaseUrl(PROTOCOL_DEFAULTS[next].baseUrl);
    setModel(PROTOCOL_DEFAULTS[next].model);
    setFeedback(null);
  };

  const handleTest = async () => {
    if (!baseUrl.trim() || !model.trim()) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await rpcCall<LlmProbeResult>("llm.test", {
        protocol,
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim(),
        model: model.trim(),
      });
      setFeedback({
        variant: res.ok ? "success" : "error",
        title: res.ok ? `连通成功（${res.latencyMs}ms）` : "连通失败",
        detail: res.message,
      });
    } catch (err) {
      setFeedback({
        variant: "error",
        title: "测试失败",
        detail: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveModel = async () => {
    if (!name.trim() || !baseUrl.trim() || !model.trim()) {
      setFeedback({ variant: "error", title: "请填写完整名称、端点与模型名" });
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      const payload: LlmProviderUpsertInput = {
        name: name.trim(),
        protocol,
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim() || undefined,
        models: [model.trim()],
        defaultModel: model.trim(),
        setAsDefault: true,
      };
      await rpcCall("llm.upsert", payload as unknown as Record<string, unknown>, { mutate: true });
      setSavedModel(true);
      onModelSaved();
      setStep(2);
    } catch (err) {
      setFeedback({
        variant: "error",
        title: "保存失败",
        detail: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const finish = (opts?: { openChat?: boolean; draft?: string }) => {
    try {
      localStorage.setItem(ONBOARDING_STORAGE_KEY, "1");
    } catch {
      // 隐私模式忽略
    }
    onCompleted(opts);
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && finish()}>
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>欢迎使用 PiPa</DialogTitle>
          <DialogDescription>
            3 步完成初始化：配置模型、确认角色阵容、发起第一条对话。
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="mb-4 flex flex-wrap items-center gap-2 text-xs">
            {[
              { n: 1 as const, label: "配置模型" },
              { n: 2 as const, label: "确认角色" },
              { n: 3 as const, label: "开始对话" },
            ].map((item) => (
              <div
                key={item.n}
                className={cn(
                  "flex items-center gap-1.5 rounded-md border px-2 py-1",
                  step === item.n
                    ? "border-ring bg-accent font-medium text-foreground"
                    : step > item.n
                      ? "border-border bg-muted text-foreground"
                      : "border-border text-muted-foreground",
                )}
              >
                {step > item.n ? (
                  <Check className="size-3 text-success-foreground" />
                ) : (
                  <span className="font-mono tabular-nums">{item.n}</span>
                )}
                <span>{item.label}</span>
              </div>
            ))}
          </div>

          {step === 1 ? (
            <div className="flex flex-col gap-3.5">
              {feedback ? (
                <Alert variant={feedback.variant}>
                  {feedback.variant === "success" ? <CheckCircle2 /> : <AlertCircle />}
                  <AlertTitle>{feedback.title}</AlertTitle>
                  {feedback.detail ? <AlertDescription>{feedback.detail}</AlertDescription> : null}
                </Alert>
              ) : null}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field>
                  <FieldLabel>供应商名称 *</FieldLabel>
                  <Input value={name} onChange={(e) => setName(e.target.value)} />
                </Field>
                <Field>
                  <FieldLabel>接口协议 *</FieldLabel>
                  <Select
                    items={PROTOCOL_ITEMS}
                    value={protocol}
                    onValueChange={(v) => {
                      if (v) handleProtocolChange(v as LlmApiProtocol);
                    }}
                  >
                    <SelectTrigger aria-label="接口协议">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {PROTOCOL_ITEMS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>
              </div>

              <Field>
                <FieldLabel>Base URL *</FieldLabel>
                <Input
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  className="font-mono"
                />
              </Field>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field>
                  <FieldLabel>默认模型 *</FieldLabel>
                  <Input
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    className="font-mono"
                  />
                </Field>
                <Field>
                  <FieldLabel>API Key</FieldLabel>
                  <SecretInput
                    aria-label="API Key"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder="sk-..."
                    showLabel="显示密钥"
                    hideLabel="隐藏密钥"
                  />
                  <FieldDescription>仅写入本机存储，可稍后在工作台配置。</FieldDescription>
                </Field>
              </div>
            </div>
          ) : null}

          {step === 2 ? (
            <div className="flex flex-col gap-3">
              <p className="text-sm text-muted-foreground">
                {savedModel ? "默认模型已就绪。" : ""}
                以下是当前工作台可用的角色阵容，可在「工作台」随时新增或编辑。
              </p>
              <Frame>
                <FramePanel className="divide-y divide-border p-0">
                  {roles.slice(0, 6).map((role) => (
                    <div
                      key={role.id}
                      className="flex items-center justify-between gap-3 px-3 py-2"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm font-medium text-foreground">
                            {role.name}
                          </span>
                          <Badge size="sm" variant={role.kind === "concierge" ? "info" : "secondary"}>
                            {role.kind === "concierge" ? "总管家" : "Worker"}
                          </Badge>
                        </div>
                        <div className="truncate text-xs text-muted-foreground">
                          {role.description || role.slug}
                        </div>
                      </div>
                      <Badge size="sm" variant={role.enabled ? "success" : "secondary"}>
                        {role.enabled ? "已启用" : "停用"}
                      </Badge>
                    </div>
                  ))}
                </FramePanel>
              </Frame>
            </div>
          ) : null}

          {step === 3 ? (
            <div className="flex items-center gap-2.5 rounded-lg border border-border bg-muted/40 p-4 text-sm text-foreground">
              <Sparkles className="size-4 shrink-0 text-info-foreground" />
              <span>准备就绪，可以立即开始对话或创建你的第一个项目空间。</span>
            </div>
          ) : null}
        </DialogPanel>
        <DialogFooter className="justify-between">
          {step === 1 ? (
            <>
              <Button variant="ghost" onClick={() => setStep(2)}>
                稍后配置
              </Button>
              <div className="flex items-center gap-2">
                <Button variant="outline" onClick={() => void handleTest()} disabled={busy}>
                  测试连通
                </Button>
                <Button onClick={() => void handleSaveModel()} loading={busy}>
                  <span>保存并下一步</span>
                  <ArrowRight />
                </Button>
              </div>
            </>
          ) : step === 2 ? (
            <>
              <Button variant="ghost" onClick={() => setStep(1)}>
                上一步
              </Button>
              <Button onClick={() => setStep(3)}>
                <span>下一步</span>
                <ArrowRight />
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={() => finish()}>
                先随便看看
              </Button>
              <Button
                onClick={() =>
                  finish({
                    openChat: true,
                    draft: "你好，请介绍一下你能帮我管理哪些项目、任务与知识文档。",
                  })
                }
              >
                打开总管家对话
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
