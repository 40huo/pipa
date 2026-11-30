import type { BusEvent } from "@server/web/contract.ts"

let token = ""

/** 首次启动的地址形如 #token=xxx；记下后从地址里抹掉。构建预渲染在 Node 里跑，先挡住。 */
export function initToken(): boolean {
  if (typeof window === "undefined") return false
  const m = location.hash.match(/token=([0-9a-f]+)/)
  if (m) {
    token = m[1]
    localStorage.setItem("pipa-token", token)
    let hash = location.hash.replace(/([#&])token=[0-9a-f]+/, "$1").replace(/#$/, "").replace(/#&/, "#")
    if (hash === "#") hash = ""
    history.replaceState(null, "", location.pathname + hash)
  }
  if (!token) token = localStorage.getItem("pipa-token") ?? ""
  return !!token
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(init?.headers as Record<string, string>) },
  })
  const body = (await res.json().catch(() => ({}))) as { error?: string }
  if (!res.ok) throw new Error(body.error ?? res.statusText)
  return body as T
}

export function post<T>(path: string, body?: unknown): Promise<T> {
  return api<T>(path, { method: "POST", body: JSON.stringify(body ?? {}) })
}

export function put<T>(path: string, body?: unknown): Promise<T> {
  return api<T>(path, { method: "PUT", body: JSON.stringify(body ?? {}) })
}

export function del<T>(path: string): Promise<T> {
  return api<T>(path, { method: "DELETE" })
}

export async function downloadArtifact(taskId: string, path: string): Promise<void> {
  const encoded = path.split("/").map(encodeURIComponent).join("/")
  const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/artifacts/${encoded}`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: string }
    throw new Error(body.error ?? `下载失败（${res.status}）`)
  }
  const url = URL.createObjectURL(await res.blob())
  const link = document.createElement("a")
  link.href = url
  link.download = path.split("/").at(-1) ?? "artifact"
  document.body.append(link)
  link.click()
  link.remove()
  // 浏览器可能在这次事件处理结束后才读取下载地址。
  setTimeout(() => URL.revokeObjectURL(url), 30_000)
}

export function connect(onEvent: (event: BusEvent) => void, onOpen: () => void, onError: () => void): () => void {
  const es = new EventSource(`/api/events?token=${encodeURIComponent(token)}`)
  es.onopen = () => onOpen()
  es.onerror = () => onError()
  es.onmessage = (m) => {
    try {
      onEvent(JSON.parse(m.data) as BusEvent)
    } catch {
      // 忽略不认识的消息。
    }
  }
  return () => es.close()
}
