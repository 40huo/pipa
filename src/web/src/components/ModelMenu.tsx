import type { LlmProviderProfile } from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Check, ChevronDown, Cpu, Settings2, UserRoundCog } from "lucide-react";
import { useEffect } from "react";
import { Button } from "@/components/ui/button.tsx";
import {
  Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator, MenuTrigger,
} from "@/components/ui/menu.tsx";
import { toastManager } from "@/components/ui/toast.tsx";
import { api, qk, refreshLlmQueries } from "../lib/query.ts";
import { rpcCall } from "../lib/rpc.ts";

function useSetDefaultModel() {
  const qc = useQueryClient();
  const change = useMutation({
    mutationFn: (params: { providerId: string; model: string }) =>
      rpcCall("llm.setDefault", params, { mutate: true }),
    onSuccess: snapshot => refreshLlmQueries(qc, snapshot),
    onError: (err) => toastManager.add({ type: "error", title: "切换模型失败", description: err.message }),
  });
  // 在原位短暂显示成功标识，避免浮层挡住正在运行的对话的中止按钮。
  const { isSuccess, reset } = change;
  useEffect(() => {
    if (!isSuccess) return;
    const timer = window.setTimeout(reset, 2000);
    return () => window.clearTimeout(timer);
  }, [isSuccess, reset]);
  return change;
}

function ModelGroup({ provider, select }: {
  provider: LlmProviderProfile;
  select: (params: { providerId: string; model: string }) => void;
}) {
  return (
    <MenuGroup>
      <MenuGroupLabel className="truncate" title={provider.name}>{provider.name}</MenuGroupLabel>
      {provider.models.map(model => {
        const selected = provider.isDefault && model === provider.defaultModel;
        return (
          <MenuItem
            key={model}
            title={model}
            aria-current={selected || undefined}
            className="text-sm"
            onClick={() => { if (!selected) select({ providerId: provider.id, model }); }}
          >
            <span className="min-w-0 flex-1 truncate">{model}</span>
            {selected ? <Check aria-label="全局默认" /> : null}
          </MenuItem>
        );
      })}
    </MenuGroup>
  );
}

export function ChatModelMenu({ roleModelRef }: { roleModelRef?: string | null }) {
  const navigate = useNavigate();
  const llm = useQuery({ queryKey: qk.llm(), queryFn: api.llm });
  const change = useSetDefaultModel();
  const providers = llm.data?.providers ?? [];
  const active = providers.find(p => p.id === llm.data?.activeProviderId);
  const manage = () => void navigate({ to: "/studio", search: { tab: "models" } });
  if (!roleModelRef && !active) {
    return (
      <Button variant="ghost" size="xs" onClick={manage} disabled={llm.isLoading}>
        <Cpu />
        {llm.isLoading ? "加载模型…" : llm.isError ? "模型加载失败" : "未配置模型"}
      </Button>
    );
  }
  // 聚合网关的模型 ID 也可能含斜杠，仅去掉首段供应商标识。
  const modelName = roleModelRef?.slice(roleModelRef.indexOf("/") + 1) || active?.defaultModel;
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            variant="ghost" size="xs" className="max-w-full min-w-0"
            title={roleModelRef || `${active?.name} / ${modelName}`}
            disabled={change.isPending}
          />
        }
      >
        {change.isSuccess ? <Check className="text-success" /> : <Cpu />}
        {roleModelRef ? <span className="shrink-0 text-muted-foreground">角色指定</span> : null}
        <span className="max-w-40 truncate">{modelName}</span>
        <ChevronDown />
      </MenuTrigger>
      <span role="status" className="sr-only">
        {change.isSuccess ? `全局默认模型已切换为 ${change.variables.model}` : ""}
      </span>
      <MenuPopup side="top" align="start" className="w-72 max-w-[calc(100vw-1.5rem)]">
        {roleModelRef ? (
          <>
            <div className="space-y-1 px-2 py-1.5 text-xs text-muted-foreground">
              <p className="font-medium text-foreground wrap-anywhere">角色指定 · {roleModelRef}</p>
              <p>切换全局默认模型不会更改此角色的模型。</p>
            </div>
            <MenuItem onClick={() => void navigate({ to: "/studio/$tab", params: { tab: "agents" } })}>
              <UserRoundCog />角色与能力
            </MenuItem>
            <MenuSeparator />
          </>
        ) : null}
        {providers.length > 0 ? (
          <div className="px-2 pt-1.5 text-xs font-medium">切换全局默认模型</div>
        ) : null}
        {providers.map(provider => <ModelGroup key={provider.id} provider={provider} select={change.mutate} />)}
        {providers.length > 0 ? <MenuSeparator /> : null}
        <MenuItem onClick={manage}><Settings2 />管理模型供应商…</MenuItem>
      </MenuPopup>
    </Menu>
  );
}

export function ProviderModelMenu({ provider }: { provider: LlmProviderProfile }) {
  const change = useSetDefaultModel();
  if (provider.models.length === 1) {
    return provider.isDefault ? null : (
      <Button variant="outline" size="xs" loading={change.isPending}
        onClick={() => change.mutate({ providerId: provider.id, model: provider.defaultModel })}>
        设为默认
      </Button>
    );
  }
  return (
    <Menu>
      <MenuTrigger render={<Button variant="outline" size="xs" disabled={change.isPending} />}>
        {change.isSuccess ? "已切换" : provider.isDefault ? "切换默认模型" : "设为默认"}
        {change.isSuccess ? <Check className="text-success" /> : <ChevronDown />}
      </MenuTrigger>
      <MenuPopup align="end" className="w-72 max-w-[calc(100vw-1.5rem)]">
        <ModelGroup provider={provider} select={change.mutate} />
      </MenuPopup>
    </Menu>
  );
}
