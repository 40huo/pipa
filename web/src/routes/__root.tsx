import { useEffect } from "react"
import { HeadContent, Scripts, createRootRoute, useRouter } from "@tanstack/react-router"
import { QueryClientProvider, useQueryClient } from "@tanstack/react-query"
import { RotateCw } from "lucide-react"
import { Alert } from "@/components/arc/alert/alert"
import { Button } from "@/components/arc/button/button"
import { AppToaster } from "@/components/AppToaster.tsx"
import { initToken } from "@/lib/api.ts"
import { useSnapshot } from "@/lib/queries.ts"
import { startEvents } from "@/lib/live.ts"
import { queryClient } from "@/router.tsx"
import { AppShell } from "@/components/AppShell.tsx"
import { SetupPage } from "@/pages/SetupPage.tsx"
import appCss from "@/styles.css?url"

// SPA 模式：token 在路由生效前取好。
initToken()

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "pipa" },
    ],
    links: [
      { rel: "icon", href: "/favicon.ico" },
      { rel: "stylesheet", href: appCss },
    ],
  }),
  notFoundComponent: () => (
    <p className="p-8 text-[color:var(--text-secondary)]">没有这个页面。</p>
  ),
  shellComponent: RootDocument,
  component: RootApp,
})

/** 首帧脚本：按已存的偏好切暗色，避免闪色。Arc 用 data-theme，旧页面的 .dark 一并同步。 */
const themeScript = `try{var t=localStorage.getItem("pipa-theme");var d=t?t==="dark":matchMedia("(prefers-color-scheme: dark)").matches;document.documentElement.dataset.theme=d?"dark":"light";if(d)document.documentElement.classList.add("dark")}catch(e){}`

function RootDocument({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <head>
        <HeadContent />
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  )
}

function RootApp() {
  return (
    <QueryClientProvider client={queryClient}>
      <RootInner />
      <AppToaster />
    </QueryClientProvider>
  )
}

function RootInner() {
  const qc = useQueryClient()
  const router = useRouter()
  useEffect(() => {
    startEvents(qc, (to) => void router.navigate({ href: to }))
    // 只挂一次；断线重连由 EventSource 自己处理。
  }, [qc, router])

  const { data: snap, isError, isFetching, error, refetch } = useSnapshot()

  // 后台刷新失败时 Query 仍保留上次的快照，不能把整页错误插到应用壳前面。
  if (snap) return snap.setup ? <SetupPage /> : <AppShell />

  if (isError) {
    return (
      <div className="mx-auto grid max-w-lg gap-4 p-8">
        <Alert tone="danger" title="连不上内核">{error instanceof Error ? error.message : String(error)}</Alert>
        <div>
          <Button variant="secondary" disabled={isFetching} onClick={() => void refetch()}>
            <RotateCw size={14} />重试
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="grid min-h-svh place-content-center justify-items-center gap-3 text-[color:var(--text-secondary)]">
      <p role="status">正在连上 pipa…</p>
    </div>
  )
}
