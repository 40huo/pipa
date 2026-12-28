// 首次启动 3 步引导流（基于 UIArc 组件与语义令牌）：配置模型 -> 确认内置角色 -> 发起第一条总管家对话
import type {
  AgentRole,
  LlmApiProtocol,
  LlmProbeResult,
  LlmProviderUpsertInput,
} from "@pipa/protocol";
import { ArrowRight, Check, Sparkles } from "lucide-react";
import { useState } from "react";
import { Alert } from "./arc/alert/alert.tsx";
import { Badge } from "./arc/badge/badge.tsx";
import { Button } from "./arc/button/button.tsx";
import { Dialog, DialogContent } from "./arc/dialog/dialog.tsx";
import { Input } from "./arc/input/input.tsx";
import { rpcCall } from "../lib/rpc.ts";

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
  onCompleted: (opts?: { openConcierge?: boolean; draft?: string }) => void;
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
  const [feedback, setFeedback] = useState<{ tone: "success" | "danger" | "info"; title: string; detail?: string } | null>(null);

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
        title: "保存模型配置失败",
        detail: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const finish = (openConcierge: boolean) => {
    try {
      localStorage.setItem(ONBOARDING_STORAGE_KEY, "1");
    } catch {
      // 忽略存储限制
    }
    onCompleted(
      openConcierge
        ? { openConcierge: true, draft: "你好，请简要介绍你当前能协作的项目与可派发角色。" }
        : { openConcierge: false },
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        title="欢迎使用 PiPa v3.2 个人 AI 管家"
        description="三步完成开箱初始化：连接模型、确认内置幕僚团角色、发起第一条对话。"
      >
        <div className="space-y-4">
          {/* 步骤指示器 */}
          <div className="flex items-center gap-2 text-[12px]">
            {[
              { id: 1 as const, label: "1. 连接模型" },
              { id: 2 as const, label: "2. 确认角色" },
              { id: 3 as const, label: "3. 开始对话" },
            ].map((item) => (
              <Badge
                key={item.id}
                tone={step === item.id ? "info" : step > item.id ? "success" : "neutral"}
                pill
              >
                {step > item.id && <Check className="mr-1 h-3 w-3" aria-hidden="true" />}
                {item.label}
              </Badge>
            ))}
          </div>

          {step === 1 && (
            <div className="space-y-3">
              <div className="flex flex-col gap-1.5">
                <label className="text-[12px] font-medium text-[var(--foreground)]">接口协议</label>
                <select
                  value={protocol}
                  onChange={(e) => handleProtocolChange(e.target.value as LlmApiProtocol)}
                  className="pipa-field w-full"
                >
                  {(Object.keys(PROTOCOL_DEFAULTS) as LlmApiProtocol[]).map((key) => (
                    <option key={key} value={key}>
                      {PROTOCOL_DEFAULTS[key].label}
                    </option>
                  ))}
                </select>
              </div>
              <Input
                label="配置名称"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：OpenAI 主力"
              />
              <Input
                label="API Base URL"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://api.openai.com/v1"
              />
              <Input
                label="默认模型"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="gpt-4.1-mini"
              />
              <Input
                label="API Key（加密落盘，仅存于本机 SQLite）"
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="sk-..."
              />

              {feedback && (
                <Alert tone={feedback.tone} title={feedback.title}>
                  {feedback.detail}
                </Alert>
              )}

              <div className="flex items-center justify-between gap-2 pt-1">
                <Button variant="ghost" size="sm" onClick={() => setStep(2)}>
                  稍后再配
                </Button>
                <div className="flex items-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy || !baseUrl.trim() || !model.trim()}
                    onClick={() => void handleTest()}
                  >
                    测试连通
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={busy}
                    onClick={() => void handleSaveModel()}
                  >
                    保存并下一步
                    <ArrowRight className="ml-1 h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-3">
              <p className="text-[13px] text-[var(--text-secondary)]">
                首次启动已自动播种以下开箱角色；你随时可在「配置工作台 → 角色与能力」中编辑提示词、挂载
                Skills / MCP 或导入无密钥 YAML / SKILL.md 开源角色包。
              </p>
              <div className="space-y-2 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--background)] p-3">
                {roles.length === 0 ? (
                  <p className="text-[12px] text-[var(--text-secondary)]">暂未读取到角色列表。</p>
                ) : (
                  roles.map((r) => (
                    <div
                      key={r.id}
                      className="flex items-start justify-between gap-3 border-b border-[var(--border)] pb-2 last:border-b-0 last:pb-0"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-[13px] font-medium text-[var(--foreground)]">
                            {r.name}
                          </span>
                          <Badge tone={r.kind === "concierge" ? "info" : "neutral"} size="sm">
                            {r.kind === "concierge" ? "总管家" : "Worker"}
                          </Badge>
                        </div>
                        <p className="mt-0.5 text-[12px] text-[var(--text-secondary)]">
                          {r.description || r.slug}
                        </p>
                      </div>
                      <Badge tone={r.enabled ? "success" : "warning"} size="sm" dot>
                        {r.enabled ? "已启用" : "停用"}
                      </Badge>
                    </div>
                  ))
                )}
              </div>

              <div className="flex items-center justify-between pt-1">
                <Button variant="ghost" size="sm" onClick={() => setStep(1)}>
                  上一步
                </Button>
                <Button variant="primary" size="sm" onClick={() => setStep(3)}>
                  下一步
                  <ArrowRight className="ml-1 h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-4">
              <Alert
                tone={savedModel ? "success" : "info"}
                title={savedModel ? "模型已连接，总管家已就绪" : "随时可开始体验"}
              >
                {savedModel
                  ? "日常在顶栏唤起「总管家」（⌘J）或接入飞书 / 钉钉 / Telegram，只需一句话即可自动归类项目、拆轻量任务并派发角色执行。"
                  : "你跳过了模型配置，稍后可在「配置工作台 → 模型 / IM / 导出」中添加 API Key 后再唤醒总管家。"}
              </Alert>

              <div className="flex items-center justify-between pt-1">
                <Button variant="ghost" size="sm" onClick={() => finish(false)}>
                  先浏览工作台
                </Button>
                <Button variant="primary" size="sm" onClick={() => finish(true)}>
                  <Sparkles className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                  打开总管家发起首条对话
                </Button>
              </div>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
