// 首次启动 3 步引导流（全 UIArc 组件与语义令牌，无原生 <select>）
import type {
  AgentRole,
  LlmApiProtocol,
  LlmProbeResult,
  LlmProviderUpsertInput,
} from "@pipa/protocol";
import { ArrowRight, Check, Sparkles } from "lucide-react";
import { useState } from "react";
import { rpcCall } from "../lib/rpc.ts";
import { Alert } from "./arc/alert/alert.tsx";
import { Badge } from "./arc/badge/badge.tsx";
import { Button } from "./arc/button/button.tsx";
import { Dialog, DialogContent } from "./arc/dialog/dialog.tsx";
import { FormField } from "./arc/form-field/form-field.tsx";
import { Input } from "./arc/input/input.tsx";
import { PasswordField } from "./arc/password-field/password-field.tsx";
import { Select } from "./arc/select/select.tsx";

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
    tone: "success" | "danger" | "info";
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
        tone: res.ok ? "success" : "danger",
        title: res.ok ? `连通成功（${res.latencyMs}ms）` : "连通失败",
        detail: res.message,
      });
    } catch (err) {
      setFeedback({
        tone: "danger",
        title: "测试失败",
        detail: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveModel = async () => {
    if (!name.trim() || !baseUrl.trim() || !model.trim()) {
      setFeedback({ tone: "danger", title: "请填写完整名称、端点与模型名" });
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
        tone: "danger",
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
      <DialogContent
        title="欢迎使用 PiPa"
        description="3 步完成初始化：配置模型、确认角色阵容、发起第一条对话。"
      >
        <div className="mb-4 flex items-center gap-2 text-xs">
          {[
            { n: 1 as const, label: "配置模型" },
            { n: 2 as const, label: "确认角色" },
            { n: 3 as const, label: "开始对话" },
          ].map((item) => (
            <div
              key={item.n}
              className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 ${
                step === item.n
                  ? "border-[var(--accent)] bg-[var(--accent-subtle)] text-[var(--foreground)] font-medium"
                  : step > item.n
                    ? "border-[var(--border)] bg-[var(--surface-muted)] text-[var(--foreground)]"
                    : "border-[var(--border-subtle)] text-[var(--text-muted)]"
              }`}
            >
              {step > item.n ? <Check className="h-3 w-3 text-[var(--success)]" /> : <span className="pipa-num">{item.n}</span>}
              <span>{item.label}</span>
            </div>
          ))}
        </div>

        {step === 1 ? (
          <div className="space-y-3.5">
            {feedback ? (
              <Alert tone={feedback.tone} title={feedback.title}>
                {feedback.detail}
              </Alert>
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <FormField label="供应商名称" required>
                <Input label="" value={name} onChange={(e) => setName(e.target.value)} />
              </FormField>
              <FormField label="接口协议" required>
                <Select
                  label=""
                  aria-label="接口协议"
                  value={protocol}
                  onValueChange={(v) => handleProtocolChange(v as LlmApiProtocol)}
                  options={(Object.keys(PROTOCOL_DEFAULTS) as LlmApiProtocol[]).map((k) => ({
                    value: k,
                    label: PROTOCOL_DEFAULTS[k].label,
                  }))}
                />
              </FormField>
            </div>

            <FormField label="Base URL" required>
              <Input
                label=""
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                className="pipa-mono"
              />
            </FormField>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <FormField label="默认模型" required>
                <Input
                  label=""
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  className="pipa-mono"
                />
              </FormField>
              <FormField label="API Key" optional hint="仅写入本机加密存储，可稍后在工作台配置">
                <PasswordField
                  label=""
                  aria-label="API Key"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="sk-..."
                  messages={{ showPassword: "显示密钥", hidePassword: "隐藏密钥" }}
                />
              </FormField>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
              <Button variant="ghost" onClick={() => setStep(2)}>
                稍后配置
              </Button>
              <div className="flex items-center gap-2">
                <Button variant="secondary" onClick={() => void handleTest()} disabled={busy}>
                  测试连通
                </Button>
                <Button variant="primary" onClick={() => void handleSaveModel()} loading={busy}>
                  <span>保存并下一步</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          </div>
        ) : null}

        {step === 2 ? (
          <div className="space-y-4">
            <p className="text-sm text-[var(--text-secondary)]">
              {savedModel ? "默认模型已就绪。" : ""}以下是当前工作台可用的角色阵容，可在「工作台」随时新增或编辑。
            </p>
            <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border)] bg-[var(--surface)]">
              {roles.slice(0, 6).map((role) => (
                <div key={role.id} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium text-[var(--foreground)]">
                        {role.name}
                      </span>
                      <Badge size="sm" tone={role.kind === "concierge" ? "info" : "neutral"}>
                        {role.kind === "concierge" ? "总管家" : "Worker"}
                      </Badge>
                    </div>
                    <div className="truncate text-xs text-[var(--text-muted)]">
                      {role.description || role.slug}
                    </div>
                  </div>
                  <Badge size="sm" tone={role.enabled ? "success" : "neutral"}>
                    {role.enabled ? "已启用" : "停用"}
                  </Badge>
                </div>
              ))}
            </div>
            <div className="flex items-center justify-between gap-2 pt-2">
              <Button variant="ghost" onClick={() => setStep(1)}>
                上一步
              </Button>
              <Button variant="primary" onClick={() => setStep(3)}>
                <span>下一步</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        ) : null}

        {step === 3 ? (
          <div className="space-y-4">
            <div className="flex items-center gap-2 text-sm text-[var(--foreground)]">
              <Sparkles className="h-4 w-4 text-[var(--accent)]" />
              <span>准备就绪，可以立即开始对话或创建你的第一个项目空间。</span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
              <Button variant="secondary" onClick={() => finish()}>
                先随便看看
              </Button>
              <Button
                variant="primary"
                onClick={() =>
                  finish({
                    openChat: true,
                    draft: "你好，请介绍一下你能帮我管理哪些项目、任务与知识文档。",
                  })
                }
              >
                打开总管家对话
              </Button>
            </div>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
