// 产品内设置中心：Tab 1 = 模型 API 配置（端点/协议/密钥/模型 + 预留 OAuth） | Tab 2 = 后端与 Edge 节点连接
import { Scroll, signal, Text, View } from "nsh";
import {
  applyConnectionConfig,
  authToken,
  connError,
  connStatus,
  deleteLlmProvider,
  endpointUrl,
  flushOutboxNow,
  llmConfig,
  llmProbeResult,
  llmProbing,
  onlineEdgeNodes,
  outboxCount,
  saveLlmProvider,
  serverInfo,
  setDefaultLlmProvider,
  settingsOpen,
  settingsTab,
  testLlmProvider,
} from "../client/store";
import type { LlmApiProtocol, LlmAuthMode, LlmProviderProfileItem } from "../client/types";
import {
  Badge,
  Button,
  Card,
  colors,
  Dialog,
  Field,
  radius,
  scrollbarTheme,
  Segmented,
} from "../ui";

const PRESETS: ReadonlyArray<{
  key: string;
  label: string;
  protocol: LlmApiProtocol;
  baseUrl: string;
  defaultModel: string;
  models: string[];
}> = [
  {
    key: "anthropic",
    label: "Anthropic",
    protocol: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    defaultModel: "claude-sonnet-4-5",
    models: ["claude-sonnet-4-5", "claude-opus-4-5", "claude-haiku-4-5"],
  },
  {
    key: "openai",
    label: "OpenAI",
    protocol: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1",
    models: ["gpt-4.1", "gpt-4.1-mini", "o4-mini"],
  },
  {
    key: "deepseek",
    label: "DeepSeek",
    protocol: "openai-completions",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
  },
  {
    key: "gemini",
    label: "Gemini",
    protocol: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.5-pro",
    models: ["gemini-2.5-pro", "gemini-2.5-flash"],
  },
  {
    key: "openrouter",
    label: "OpenRouter",
    protocol: "openai-completions",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "anthropic/claude-sonnet-4.5",
    models: ["anthropic/claude-sonnet-4.5", "openai/gpt-4.1"],
  },
  {
    key: "ollama",
    label: "本机 Ollama",
    protocol: "openai-completions",
    baseUrl: "http://127.0.0.1:11434/v1",
    defaultModel: "qwen2.5:14b",
    models: ["qwen2.5:14b", "deepseek-r1:14b"],
  },
  {
    key: "custom",
    label: "自定义",
    protocol: "openai-completions",
    baseUrl: "https://",
    defaultModel: "",
    models: [],
  },
];

const PROTOCOL_OPTIONS: ReadonlyArray<{ value: LlmApiProtocol; label: string }> = [
  { value: "anthropic-messages", label: "Anthropic" },
  { value: "openai-completions", label: "OpenAI 兼容" },
  { value: "openai-responses", label: "OpenAI Responses" },
  { value: "google-generative-ai", label: "Google Gemini" },
];

function protocolLabel(p: LlmApiProtocol): string {
  return PROTOCOL_OPTIONS.find((o) => o.value === p)?.label ?? p;
}

export function SettingsDialog() {
  // === Tab 1: LLM API 表单状态 ===
  const editingId = signal<string | undefined>(undefined);
  const authMode = signal<LlmAuthMode>("api_key");
  const name = signal("DeepSeek");
  const protocol = signal<LlmApiProtocol>("openai-completions");
  const baseUrl = signal("https://api.deepseek.com/v1");
  const apiKey = signal("");
  const defaultModel = signal("deepseek-chat");
  const extraModels = signal("deepseek-chat, deepseek-reasoner");

  // === Tab 2: 后端连接状态 ===
  const draftEndpoint = signal(endpointUrl());
  const draftToken = signal(authToken());

  const applyPreset = (preset: (typeof PRESETS)[number]) => {
    editingId.set(undefined);
    authMode.set("api_key");
    name.set(preset.key === "custom" ? "自定义兼容端点" : preset.label);
    protocol.set(preset.protocol);
    baseUrl.set(preset.baseUrl);
    apiKey.set("");
    defaultModel.set(preset.defaultModel);
    extraModels.set(preset.models.join(", "));
    llmProbeResult.set(null);
  };

  const loadForEdit = (p: LlmProviderProfileItem) => {
    editingId.set(p.id);
    authMode.set(p.authMode);
    name.set(p.name);
    protocol.set(p.protocol);
    baseUrl.set(p.baseUrl);
    apiKey.set("");
    defaultModel.set(p.defaultModel);
    extraModels.set(p.models.join(", "));
    llmProbeResult.set(null);
  };

  const resetForm = () => {
    editingId.set(undefined);
    apiKey.set("");
    llmProbeResult.set(null);
  };

  const parseModelList = (): string[] =>
    extraModels()
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean);

  const handleTest = async () => {
    const res = await testLlmProvider({
      id: editingId(),
      protocol: protocol(),
      baseUrl: baseUrl(),
      apiKey: apiKey().trim() || undefined,
      model: defaultModel().trim() || undefined,
    });
    if (res?.ok && res.discoveredModels && res.discoveredModels.length > 0) {
      if (!defaultModel().trim()) {
        defaultModel.set(res.discoveredModels[0]!);
      }
      const merged = [...new Set([...parseModelList(), ...res.discoveredModels.slice(0, 8)])];
      extraModels.set(merged.join(", "));
    }
  };

  const handleSaveLlm = async () => {
    const ok = await saveLlmProvider({
      id: editingId(),
      name: name(),
      protocol: protocol(),
      baseUrl: baseUrl(),
      authMode: authMode(),
      apiKey: apiKey().trim() || undefined,
      defaultModel: defaultModel(),
      models: parseModelList(),
      setAsDefault: true,
    });
    if (ok) {
      resetForm();
    }
  };

  return (
    <Dialog
      testID="settings-dialog"
      open={settingsOpen()}
      onClose={() => settingsOpen.set(false)}
      title="设置中心"
      description="在产品内直接配置模型 API（端点、协议、密钥、模型）与后端连接，无需环境变量"
      width={640}
      footer={
        <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
          <If when={settingsTab() === "connection"}>
            <Button
              testID="settings-flush-outbox-btn"
              label={`补发离线队列 (${outboxCount()})`}
              variant="secondary"
              size="small"
              onPress={() => void flushOutboxNow()}
            />
          </If>
          <Button
            testID="settings-close-btn"
            label="关闭"
            variant="ghost"
            size="small"
            onPress={() => settingsOpen.set(false)}
          />
          <If when={settingsTab() === "connection"}>
            <Button
              testID="settings-apply-btn"
              label="保存并重连"
              variant="accent"
              size="small"
              onPress={() => void applyConnectionConfig(draftEndpoint(), draftToken())}
            />
          </If>
        </View>
      }
    >
      <View style={{ gap: 12 }}>
        <Segmented
          testID="settings-tab"
          value={settingsTab()}
          onChange={(v) => {
            settingsTab.set(v);
            if (v === "connection") {
              draftEndpoint.set(endpointUrl());
              draftToken.set(authToken());
            }
          }}
          options={[
            { value: "llm", label: "模型 API", count: llmConfig().providers.length },
            { value: "connection", label: "后端与 Edge 节点" },
          ]}
        />

        <Scroll style={{ maxHeight: 460 }} scrollbar={scrollbarTheme}>
          {/* === Tab 1: 产品内置 LLM API 配置 === */}
          <If when={settingsTab() === "llm"}>
            <View style={{ gap: 14, paddingRight: 4 }}>
              {/* 已配置的供应商列表 */}
              <If when={llmConfig().providers.length > 0}>
                <View style={{ gap: 8 }}>
                  <Text style={{ fontSize: 12, fontWeight: "600", color: colors.muted }}>
                    已配置的模型供应商（切换默认后立即热生效）
                  </Text>
                  <Each of={llmConfig().providers}>
                    {(p) => (
                      <View testID={`llm-provider-${p().id}`}>
                        <Card style={{ padding: 10, borderRadius: radius.control, gap: 6 }}>
                          <View
                            style={{
                              flexDirection: "row",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: 8,
                            }}
                          >
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                              <Text style={{ fontSize: 13, fontWeight: "600", color: colors.text }}>
                                {p().name}
                              </Text>
                              <Badge label={protocolLabel(p().protocol)} tone="neutral" />
                              <If when={p().isDefault}>
                                <Badge label="当前默认" tone="up" />
                              </If>
                            </View>
                            <View style={{ flexDirection: "row", gap: 6 }}>
                              <If when={!p().isDefault}>
                                <Button
                                  testID={`llm-default-${p().id}`}
                                  label="设为默认"
                                  size="small"
                                  variant="secondary"
                                  onPress={() => void setDefaultLlmProvider(p().id)}
                                />
                              </If>
                              <Button
                                testID={`llm-edit-${p().id}`}
                                label="编辑"
                                size="small"
                                variant="ghost"
                                onPress={() => loadForEdit(p())}
                              />
                              <Button
                                testID={`llm-del-${p().id}`}
                                label="删除"
                                size="small"
                                variant="ghost"
                                onPress={() => void deleteLlmProvider(p().id)}
                              />
                            </View>
                          </View>
                          <Text style={{ fontSize: 11, color: colors.muted }}>
                            {`${p().baseUrl} · 模型: ${p().defaultModel} · 密钥: ${p().hasApiKey ? p().apiKeyHint : "免密钥/本地"}`}
                          </Text>
                        </Card>
                      </View>
                    )}
                  </Each>
                </View>
              </If>

              {/* 添加 / 编辑供应商表单 */}
              <Card
                title={editingId() ? `编辑供应商：${name()}` : "新增 LLM API 配置"}
                subtitle="手动配置端点、协议、API Key 与模型；密钥加密落盘且绝不同步进 Obsidian Vault"
              >
                <View style={{ gap: 10 }}>
                  {/* 鉴权方式（预留 OAuth 登录） */}
                  <View style={{ gap: 4 }}>
                    <Text style={{ fontSize: 12, color: colors.muted }}>鉴权方式</Text>
                    <Segmented
                      testID="llm-auth-mode"
                      size="small"
                      value={authMode()}
                      onChange={(v) => authMode.set(v)}
                      options={[
                        { value: "api_key", label: "API Key（手动配置）" },
                        { value: "oauth", label: "OAuth 登录（即将支持）" },
                      ]}
                    />
                  </View>

                  <If when={authMode() === "oauth"}>
                    <Card style={{ padding: 12, borderRadius: radius.control, gap: 6 }}>
                      <Text style={{ fontSize: 13, fontWeight: "600", color: colors.text }}>
                        OAuth 一键登录即将开放
                      </Text>
                      <Text style={{ fontSize: 12, color: colors.muted }}>
                        后续版本将接入 Claude / OpenAI / Google 官方 OAuth 授权登录，无需复制 Key。当前请切回「API Key」完成配置。
                      </Text>
                    </Card>
                  </If>

                  <If when={authMode() === "api_key"}>
                    <View style={{ gap: 10 }}>
                      {/* 一键预设模板 */}
                      <View style={{ gap: 4 }}>
                        <Text style={{ fontSize: 12, color: colors.muted }}>
                          快捷填充预设（可任意修改下方端点与协议）
                        </Text>
                        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                          {PRESETS.map((preset) => (
                            <Button
                              testID={`llm-preset-${preset.key}`}
                              label={preset.label}
                              size="small"
                              variant="secondary"
                              onPress={() => applyPreset(preset)}
                            />
                          ))}
                        </View>
                      </View>

                      {/* 名称 + 协议 */}
                      <View style={{ gap: 4 }}>
                        <Text style={{ fontSize: 12, color: colors.muted }}>显示名称</Text>
                        <Field
                          testID="llm-name-input"
                          value={name()}
                          onChange={(v) => name.set(v)}
                          placeholder="例如：DeepSeek、公司内部网关、Anthropic"
                        />
                      </View>

                      <View style={{ gap: 4 }}>
                        <Text style={{ fontSize: 12, color: colors.muted }}>接口协议（Protocol）</Text>
                        <Segmented
                          testID="llm-protocol-select"
                          size="small"
                          value={protocol()}
                          onChange={(v) => protocol.set(v)}
                          options={PROTOCOL_OPTIONS}
                        />
                      </View>

                      {/* 端点 Base URL */}
                      <View style={{ gap: 4 }}>
                        <Text style={{ fontSize: 12, color: colors.muted }}>API 端点（Base URL）</Text>
                        <Field
                          testID="llm-baseurl-input"
                          value={baseUrl()}
                          onChange={(v) => baseUrl.set(v)}
                          placeholder="https://api.deepseek.com/v1 或自定义中转地址"
                        />
                      </View>

                      {/* API Key */}
                      <View style={{ gap: 4 }}>
                        <Text style={{ fontSize: 12, color: colors.muted }}>
                          {editingId()
                            ? "API Key（留空则保留当前已加密存储的密钥）"
                            : "API Key（本机 Ollama 等免密端点可留空）"}
                        </Text>
                        <Field
                          testID="llm-apikey-input"
                          value={apiKey()}
                          masked
                          onChange={(v) => apiKey.set(v)}
                          placeholder={editingId() ? "留空保持不变" : "sk-..."}
                        />
                      </View>

                      {/* 默认模型与备选模型 */}
                      <View style={{ gap: 4 }}>
                        <Text style={{ fontSize: 12, color: colors.muted }}>默认模型 ID</Text>
                        <Field
                          testID="llm-model-input"
                          value={defaultModel()}
                          onChange={(v) => defaultModel.set(v)}
                          placeholder="例如：claude-sonnet-4-5 / deepseek-chat / gpt-4.1"
                        />
                      </View>

                      <View style={{ gap: 4 }}>
                        <Text style={{ fontSize: 12, color: colors.muted }}>
                          可用模型列表（逗号分隔，点击测试可自动拉取）
                        </Text>
                        <Field
                          testID="llm-models-input"
                          value={extraModels()}
                          onChange={(v) => extraModels.set(v)}
                          placeholder="model-a, model-b"
                        />
                      </View>

                      {/* 探测结果反馈 */}
                      <If when={Boolean(llmProbeResult())}>
                        <View
                          testID="llm-probe-result"
                          style={{
                            padding: 8,
                            borderRadius: radius.control,
                            backgroundColor: colors.raised,
                            gap: 4,
                          }}
                        >
                          <Text
                            style={{
                              fontSize: 12,
                              color: llmProbeResult()?.ok ? colors.up : colors.down,
                            }}
                          >
                            {llmProbeResult()?.message ?? ""}
                          </Text>
                        </View>
                      </If>

                      <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
                        <If when={Boolean(editingId())}>
                          <Button
                            testID="llm-cancel-edit-btn"
                            label="取消编辑"
                            size="small"
                            variant="ghost"
                            onPress={resetForm}
                          />
                        </If>
                        <Button
                          testID="llm-test-btn"
                          label={llmProbing() ? "探测中..." : "测试连接并拉取模型"}
                          size="small"
                          variant="secondary"
                          busy={llmProbing()}
                          onPress={() => void handleTest()}
                        />
                        <Button
                          testID="llm-save-btn"
                          label="保存并立即生效"
                          size="small"
                          variant="accent"
                          onPress={() => void handleSaveLlm()}
                        />
                      </View>
                    </View>
                  </If>
                </View>
              </Card>
            </View>
          </If>

          {/* === Tab 2: 后端地址与 Edge 节点连接 === */}
          <If when={settingsTab() === "connection"}>
            <View style={{ gap: 12, paddingRight: 4 }}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                <Badge
                  label={`后端: ${serverInfo()?.runtime ?? "未检测"}`}
                  tone={connStatus() === "connected" ? "up" : "warn"}
                />
                <Badge label={`当前模型: ${serverInfo()?.defaultModel ?? "未配置"}`} tone="neutral" />
                <Badge
                  label={`Edge 节点: ${onlineEdgeNodes().length > 0 ? onlineEdgeNodes().join(", ") : "无在线节点"}`}
                  tone={onlineEdgeNodes().length > 0 ? "accent" : "neutral"}
                />
              </View>

              <If when={Boolean(connError())}>
                <Text style={{ fontSize: 12, color: colors.down }}>{connError() ?? ""}</Text>
              </If>

              <View style={{ flexDirection: "row", gap: 6 }}>
                <Button
                  testID="preset-local-btn"
                  label="本机 Bun (7421)"
                  size="small"
                  variant="secondary"
                  onPress={() => draftEndpoint.set("http://127.0.0.1:7421")}
                />
                <Button
                  testID="preset-cf-btn"
                  label="Cloudflare Workers"
                  size="small"
                  variant="secondary"
                  onPress={() => draftEndpoint.set("https://pipa-v2.workers.dev")}
                />
              </View>

              <View style={{ gap: 6 }}>
                <Text style={{ fontSize: 12, color: colors.muted }}>后端地址（Endpoint）</Text>
                <Field
                  testID="settings-endpoint-input"
                  value={draftEndpoint()}
                  onChange={(v) => draftEndpoint.set(v)}
                  placeholder="http://127.0.0.1:7421 或 https://..."
                />
              </View>

              <View style={{ gap: 6 }}>
                <Text style={{ fontSize: 12, color: colors.muted }}>
                  后端鉴权令牌（Bearer Token，可选）
                </Text>
                <Field
                  testID="settings-token-input"
                  value={draftToken()}
                  masked
                  onChange={(v) => draftToken.set(v)}
                  placeholder="MASTER_SECRET"
                />
              </View>
            </View>
          </If>
        </Scroll>
      </View>
    </Dialog>
  );
}
