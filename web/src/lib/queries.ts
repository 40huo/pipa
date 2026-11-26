import { useQuery } from "@tanstack/react-query"
import { api } from "./api.ts"
import type { ModelsInfo, RouterInfo, StateSnapshot, TaskDetail, TranscriptItem } from "@server/web/contract.ts"

/** queryKey 统一在这里定义，SSE 失效与页面查询用同一份键。 */
export const qk = {
  state: ["state"] as const,
  task: (id: string) => ["task", id] as const,
  transcript: (id: string) => ["transcript", id] as const,
  router: ["router"] as const,
  models: ["models"] as const,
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
