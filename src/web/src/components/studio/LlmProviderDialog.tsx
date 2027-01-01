import type { LlmApiProtocol, LlmModelOverride, LlmProviderProfile } from "@pipa/protocol";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Download, RotateCcw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { SecretInput } from "../SecretInput.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Checkbox } from "@/components/ui/checkbox.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import {
  Dialog, DialogClose, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle,
} from "@/components/ui/dialog.tsx";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { formatContextWindow } from "../../lib/format.ts";
import { refreshLlmQueries } from "../../lib/query.ts";
import { rpcCall } from "../../lib/rpc.ts";

const PROTOCOL_ITEMS = [
  { value: "openai-completions", label: "OpenAI 兼容" },
  { value: "anthropic-messages", label: "Anthropic Messages" },
  { value: "google-generative-ai", label: "Google Gemini" },
  { value: "openai-responses", label: "OpenAI Responses" },
];

function parseModelList(text: string) {
  return [...new Set(text.split(/[\n,，]+/).map(s => s.trim()).filter(Boolean))];
}

export function LlmProviderDialog({ provider, first, onClose }: {
  provider?: LlmProviderProfile;
  first: boolean;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState(provider?.name ?? "");
  const [protocol, setProtocol] = useState<LlmApiProtocol>(provider?.protocol ?? "openai-completions");
  const [baseUrl, setBaseUrl] = useState(provider?.baseUrl ?? "https://api.openai.com/v1");
  const [apiKey, setApiKey] = useState("");
  const [modelText, setModelText] = useState(provider?.models.join(", ") ?? "");
  const [preferred, setPreferred] = useState(provider?.defaultModel ?? "");
  const [makeDefault, setMakeDefault] = useState(provider?.isDefault ?? true);
  const [filter, setFilter] = useState("");
  const [overridesOpen, setOverridesOpen] = useState(
    Boolean(provider?.modelOverrides && Object.keys(provider.modelOverrides).length > 0),
  );
  const [modelOverrides, setModelOverrides] = useState<Record<string, LlmModelOverride>>(
    () => ({ ...(provider?.modelOverrides ?? {}) }),
  );
  const [overrideModelId, setOverrideModelId] = useState(provider?.defaultModel ?? "");
  const models = parseModelList(modelText);
  const defaultModel = models.includes(preferred) ? preferred : models[0] ?? "";
  const activeOverrideModel = models.includes(overrideModelId) ? overrideModelId : defaultModel;
  const activeOverride = activeOverrideModel ? modelOverrides[activeOverrideModel] : undefined;
  const activeResolved = activeOverrideModel ? provider?.resolvedModels?.[activeOverrideModel] : undefined;

  const updateModelOverride = (modelId: string, patch: Partial<LlmModelOverride>) => {
    setModelOverrides((prev) => {
      const current = prev[modelId] ?? {};
      const next: LlmModelOverride = {
        ...current,
        ...patch,
        ...(patch.cost !== undefined ? { cost: { ...current.cost, ...patch.cost } } : {}),
      };
      if (next.cost) {
        for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) {
          if (next.cost[k] === undefined) delete next.cost[k];
        }
        if (Object.keys(next.cost).length === 0) delete next.cost;
      }
      if (next.contextWindow === undefined) delete next.contextWindow;
      if (next.maxTokens === undefined) delete next.maxTokens;
      const copy = { ...prev };
      if (Object.keys(next).length === 0) delete copy[modelId];
      else copy[modelId] = next;
      return copy;
    });
  };

  const parseNum = (raw: string): number | undefined => {
    const t = raw.trim();
    if (!t) return undefined;
    const n = Number(t);
    return Number.isFinite(n) ? n : undefined;
  };

  const connection = {
    id: provider?.id, protocol, baseUrl: baseUrl.trim(), apiKey: apiKey.trim() || undefined,
  };
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const discover = useMutation({
    gcTime: 0,
    mutationFn: () => {
      request.current = new AbortController();
      return rpcCall("llm.fetchModels", connection, { signal: request.current.signal });
    },
  });
  // 表单切换端点时，前一次的迟到响应不能成为新端点的候选项。
  const resetDiscovery = () => {
    request.current?.abort();
    discover.reset();
    setFilter("");
  };
  const keyword = filter.trim().toLowerCase();
  const matches = discover.data?.models.filter(model => model.toLowerCase().includes(keyword)) ?? [];
  const save = useMutation({
    gcTime: 0,
    mutationFn: () => rpcCall("llm.upsert", {
      ...connection,
      name: name.trim(),
      models,
      defaultModel,
      modelOverrides,
      setAsDefault: makeDefault,
    }, { mutate: true }),
    onSuccess: snapshot => {
      refreshLlmQueries(qc, snapshot);
      onClose();
    },
  });

  return (
    <Dialog open onOpenChange={open => { if (!open && !save.isPending) onClose(); }}>
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{provider ? "编辑模型供应商" : "添加模型供应商"}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <form
            id="llm-provider-form" className="flex min-w-0 flex-col gap-4"
            onSubmit={event => {
              event.preventDefault();
              if (defaultModel && !save.isPending) save.mutate();
            }}
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel>供应商名称</FieldLabel>
                <Input value={name} onChange={e => setName(e.target.value)} required />
              </Field>
              <Field>
                <FieldLabel>协议类型</FieldLabel>
                <Select items={PROTOCOL_ITEMS} value={protocol}
                  onValueChange={v => {
                    if (v) {
                      setProtocol(v as LlmApiProtocol);
                      resetDiscovery();
                    }
                  }}>
                  <SelectTrigger aria-label="协议类型"><SelectValue /></SelectTrigger>
                  <SelectPopup>
                    {PROTOCOL_ITEMS.map(opt => <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>)}
                  </SelectPopup>
                </Select>
              </Field>
            </div>
            <Field>
              <FieldLabel>Base URL</FieldLabel>
              <Input className="font-mono" value={baseUrl} required type="url"
                onChange={e => { setBaseUrl(e.target.value); resetDiscovery(); }} />
            </Field>
            <Field className="[&_[data-slot=input-group-addon]]:me-0 [&_[data-slot=input-group-addon]]:pe-1">
              <FieldLabel>API Key</FieldLabel>
              <SecretInput
                aria-label="API Key" autoComplete="new-password" value={apiKey}
                placeholder={provider?.hasApiKey ? "留空保留已存密钥" : "本地免密端点可留空"}
                onChange={e => { setApiKey(e.target.value); resetDiscovery(); }}
                showLabel="显示密钥" hideLabel="隐藏密钥"
              />
              {provider?.hasApiKey && !apiKey.trim() && baseUrl.trim().replace(/\/+$/, "") !== provider.baseUrl ? (
                <FieldDescription>保存后将沿用原密钥。向新端点拉取模型时，请重新输入密钥。</FieldDescription>
              ) : null}
            </Field>

            <div className="flex min-w-0 flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="text-sm font-medium" htmlFor="llm-models">模型列表</label>
                <Button variant="outline" size="sm" disabled={!connection.baseUrl} loading={discover.isPending}
                  onClick={() => discover.mutate()}>
                  <Download />拉取模型
                </Button>
              </div>
              <Textarea
                id="llm-models" value={modelText} required placeholder="手动输入模型 ID，用逗号或换行分隔"
                className="min-w-0 font-mono [&_textarea]:max-h-28 [&_textarea]:min-w-0"
                onChange={e => setModelText(e.target.value)}
              />
              {discover.error ? (
                <p role="alert" className="text-xs text-destructive-foreground wrap-anywhere">{discover.error.message}</p>
              ) : null}
              {discover.data ? (
                <div className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border bg-muted/25 p-2">
                  <Input
                    aria-label="筛选模型" placeholder={`筛选 ${discover.data.models.length} 个可用模型…`}
                    value={filter} onChange={e => setFilter(e.target.value)}
                    onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }}
                  />
                  <div className="pipa-scroll-thin max-h-40 overflow-y-auto overscroll-contain">
                    {matches.map(model => (
                      <label key={model}
                        className="flex min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1.5 hover:bg-accent">
                        <Checkbox checked={models.includes(model)} aria-label={model}
                          onCheckedChange={checked => {
                            const next = checked ? [...models, model] : models.filter(id => id !== model);
                            setModelText(next.join(", "));
                            if (!next.includes(defaultModel)) setPreferred(next[0] ?? "");
                          }} />
                        <span className="min-w-0 truncate font-mono text-xs" title={model}>{model}</span>
                      </label>
                    ))}
                    {!matches.length ? <p className="p-2 text-xs text-muted-foreground">没有匹配的模型</p> : null}
                  </div>
                </div>
              ) : null}
            </div>
            <Field className="min-w-0">
              <FieldLabel>默认模型</FieldLabel>
              <Select value={defaultModel || null} disabled={!models.length} onValueChange={v => setPreferred(v ?? "")}>
                <SelectTrigger aria-label="默认模型" title={defaultModel} className="min-w-0 font-mono">
                  <SelectValue placeholder="先填写或勾选模型" />
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false} className="w-(--anchor-width)">
                  {models.map(model => <SelectItem key={model} value={model}>{model}</SelectItem>)}
                </SelectPopup>
              </Select>
            </Field>
            {models.length > 0 ? (
              <Collapsible
                open={overridesOpen}
                onOpenChange={setOverridesOpen}
                className="rounded-lg border border-border bg-muted/20"
              >
                <CollapsibleTrigger className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-foreground">
                  <span className="flex items-center gap-1.5">
                    {overridesOpen ? (
                      <ChevronDown className="size-3.5 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="size-3.5 text-muted-foreground" />
                    )}
                    <span>自定义模型单价与上下文窗口（可选）</span>
                  </span>
                  {Object.keys(modelOverrides).length > 0 ? (
                    <Badge size="sm" variant="info">
                      已覆盖 {Object.keys(modelOverrides).length} 个
                    </Badge>
                  ) : (
                    <span className="text-[11px] font-normal text-muted-foreground">默认使用内置目录</span>
                  )}
                </CollapsibleTrigger>
                <CollapsiblePanel className="flex flex-col gap-3 border-t border-border px-3 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Select
                      value={activeOverrideModel || null}
                      onValueChange={(v) => setOverrideModelId(v ?? "")}
                    >
                      <SelectTrigger aria-label="选择要覆盖的模型" className="min-w-0 flex-1 font-mono text-xs">
                        <SelectValue placeholder="选择模型" />
                      </SelectTrigger>
                      <SelectPopup alignItemWithTrigger={false} className="w-(--anchor-width)">
                        {models.map((m) => (
                          <SelectItem key={m} value={m}>
                            {m}
                            {modelOverrides[m] ? " · 自定义" : ""}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                    {activeOverrideModel && modelOverrides[activeOverrideModel] ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => {
                          setModelOverrides((prev) => {
                            const copy = { ...prev };
                            delete copy[activeOverrideModel];
                            return copy;
                          });
                        }}
                      >
                        <RotateCcw className="size-3" />
                        <span>恢复默认</span>
                      </Button>
                    ) : null}
                  </div>
                  {activeResolved ? (
                    <div className="text-[11px] text-muted-foreground">
                      当前目录默认：窗口 {formatContextWindow(activeResolved.contextWindow)} / 输出{" "}
                      {formatContextWindow(activeResolved.maxTokens)} · 单价 $/1M（入{" "}
                      {activeResolved.cost.input} / 出 {activeResolved.cost.output} / 缓存读{" "}
                      {activeResolved.cost.cacheRead} / 缓存写 {activeResolved.cost.cacheWrite}）
                    </div>
                  ) : null}
                  {activeOverrideModel ? (
                    <div className="grid grid-cols-2 gap-2.5">
                      <Field>
                        <FieldLabel className="text-xs">上下文窗口 (tokens)</FieldLabel>
                        <Input
                          type="number"
                          min="1"
                          step="1024"
                          className="font-mono text-xs"
                          placeholder={activeResolved ? String(activeResolved.contextWindow) : "200000"}
                          value={activeOverride?.contextWindow ?? ""}
                          onChange={(e) =>
                            updateModelOverride(activeOverrideModel, {
                              contextWindow: parseNum(e.target.value),
                            })
                          }
                        />
                      </Field>
                      <Field>
                        <FieldLabel className="text-xs">最大输出 (tokens)</FieldLabel>
                        <Input
                          type="number"
                          min="1"
                          step="1024"
                          className="font-mono text-xs"
                          placeholder={activeResolved ? String(activeResolved.maxTokens) : "64000"}
                          value={activeOverride?.maxTokens ?? ""}
                          onChange={(e) =>
                            updateModelOverride(activeOverrideModel, {
                              maxTokens: parseNum(e.target.value),
                            })
                          }
                        />
                      </Field>
                      <Field>
                        <FieldLabel className="text-xs">输入单价 ($/1M)</FieldLabel>
                        <Input
                          type="number"
                          min="0"
                          step="0.01"
                          className="font-mono text-xs"
                          placeholder={activeResolved ? String(activeResolved.cost.input) : "3"}
                          value={activeOverride?.cost?.input ?? ""}
                          onChange={(e) =>
                            updateModelOverride(activeOverrideModel, {
                              cost: { input: parseNum(e.target.value) },
                            })
                          }
                        />
                      </Field>
                      <Field>
                        <FieldLabel className="text-xs">输出单价 ($/1M)</FieldLabel>
                        <Input
                          type="number"
                          min="0"
                          step="0.01"
                          className="font-mono text-xs"
                          placeholder={activeResolved ? String(activeResolved.cost.output) : "15"}
                          value={activeOverride?.cost?.output ?? ""}
                          onChange={(e) =>
                            updateModelOverride(activeOverrideModel, {
                              cost: { output: parseNum(e.target.value) },
                            })
                          }
                        />
                      </Field>
                      <Field>
                        <FieldLabel className="text-xs">缓存读取 ($/1M)</FieldLabel>
                        <Input
                          type="number"
                          min="0"
                          step="0.01"
                          className="font-mono text-xs"
                          placeholder={activeResolved ? String(activeResolved.cost.cacheRead) : "0.3"}
                          value={activeOverride?.cost?.cacheRead ?? ""}
                          onChange={(e) =>
                            updateModelOverride(activeOverrideModel, {
                              cost: { cacheRead: parseNum(e.target.value) },
                            })
                          }
                        />
                      </Field>
                      <Field>
                        <FieldLabel className="text-xs">缓存写入 ($/1M)</FieldLabel>
                        <Input
                          type="number"
                          min="0"
                          step="0.01"
                          className="font-mono text-xs"
                          placeholder={activeResolved ? String(activeResolved.cost.cacheWrite) : "3.75"}
                          value={activeOverride?.cost?.cacheWrite ?? ""}
                          onChange={(e) =>
                            updateModelOverride(activeOverrideModel, {
                              cost: { cacheWrite: parseNum(e.target.value) },
                            })
                          }
                        />
                      </Field>
                    </div>
                  ) : null}
                </CollapsiblePanel>
              </Collapsible>
            ) : null}
            <label className="flex items-center justify-between gap-2 text-sm">
              设为默认供应商
              <Switch checked={makeDefault} onCheckedChange={setMakeDefault} disabled={first || provider?.isDefault} />
            </label>
            {save.error ? (
              <p role="alert" className="text-sm text-destructive-foreground wrap-anywhere">{save.error.message}</p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" disabled={save.isPending} />}>取消</DialogClose>
          <Button type="submit" form="llm-provider-form" loading={save.isPending}
            disabled={!defaultModel || !name.trim() || !connection.baseUrl}>保存</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
