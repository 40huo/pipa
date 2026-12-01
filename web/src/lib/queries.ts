import { useQuery } from "@tanstack/react-query"
import { api } from "./api.ts"
import type { AuditEvent, ModelsInfo, NotifyChannelView, ProposalsInfo, RolesInfo, RouterInfo, StateSnapshot, TaskDetail, TranscriptItem } from "@server/web/contract.ts"

/** queryKey 统一在这里定义，SSE 失效与页面查询用同一份键。 */
export const qk = {
  state: ["state"] as const,
  task: (id: string) => ["task", id] as const,
  transcript: (id: string) => ["transcript", id] as const,
  router: ["router"] as const,
  models: ["models"] as const,
  roles: ["roles"] as const,
  proposals: ["proposals"] as const,
  notifyConfig: ["notify-config"] as const,
  audit: ["audit"] as const,
}

export function useSnapshot() {
  return useQuery({
    queryKey: qk.state,
    queryFn: () => api<StateSnapshot>("/api/state"),
    // 后端是事实来源，SSE 会推失效；这里只兜底。
    refetchInterval: 60_000,
  })
}

export function useTaskDetail(id: string) {
  return useQuery({ queryKey: qk.task(id), queryFn: () => api<TaskDetail>(`/api/tasks/${id}`) })
}

export function useTranscript(id: string, running: boolean) {
  return useQuery({
    queryKey: qk.transcript(id),
    queryFn: () => api<{ items: TranscriptItem[] }>(`/api/tasks/${id}/transcript`),
    // Worker 在跑时轮询，与旧行为一致。
    refetchInterval: running ? 2_500 : false,
  })
}

export function useRouterInfo() {
  return useQuery({ queryKey: qk.router, queryFn: () => api<RouterInfo>("/api/router") })
}

export function useModels() {
  return useQuery({ queryKey: qk.models, queryFn: () => api<ModelsInfo>("/api/models") })
}

export function useRoles() {
  return useQuery({ queryKey: qk.roles, queryFn: () => api<RolesInfo>("/api/roles") })
}

export function useProposals() {
  return useQuery({ queryKey: qk.proposals, queryFn: () => api<ProposalsInfo>("/api/proposals") })
}

export function useNotifyConfig() {
  return useQuery({ queryKey: qk.notifyConfig, queryFn: () => api<NotifyChannelView>("/api/config/notify") })
}

/** 审计日志的只读视图，最新的在后。只记事实，所以直接渲染。 */
export function useAudit(limit = 100) {
  return useQuery({
    queryKey: [...qk.audit, limit],
    queryFn: () => api<{ events: AuditEvent[] }>(`/api/audit?limit=${limit}`),
    // 一页最多几百条短文本，进页面和点刷新时拉就够了。
    refetchOnWindowFocus: false,
  })
}
