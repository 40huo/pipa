import { useEffect } from "react"
import { HeadContent, Scripts, createRootRoute, useRouter } from "@tanstack/react-router"
import { QueryClientProvider, useQueryClient } from "@tanstack/react-query"
import { Toaster } from "@/components/ui/toast"
import { Spinner } from "@/components/ui/spinner"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { CircleAlertIcon, RotateCwIcon } from "lucide-react"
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
  notFoundComponent: () => <div className="p-8 text-muted-foreground">没有这个页面。</div>,
  shellComponent: RootDocument,
  component: RootApp,
})

/** 首帧脚本：按已存的偏好切暗色，避免闪白。 */
const themeScript = `try{var t=localStorage.getItem("pipa-theme");var d=t?t==="dark":matchMedia("(prefers-color-scheme: dark)").matches;if(d)document.documentElement.classList.add("dark")}catch(e){}`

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
      <Toaster />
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

  const { data: snap, isPending, isError, error, refetch } = useSnapshot()

  return (
    <>
      {isPending && (
        <div className="flex min-h-svh flex-col items-center justify-center gap-3 text-muted-foreground">
          <Spinner className="size-6" />
          <p className="text-sm">正在连上 pipa…</p>
        </div>
      )}
      {isError && (
        <div className="mx-auto max-w-lg p-8">
          <Alert>
            <CircleAlertIcon data-icon />
            <AlertTitle>连不上内核</AlertTitle>
            <AlertDescription>{error instanceof Error ? error.message : String(error)}</AlertDescription>
          </Alert>
          <Button variant="outline" className="mt-4" onClick={() => void refetch()}>
            <RotateCwIcon data-icon="inline-start" />
            重试
          </Button>
        </div>
      )}
      {snap && (snap.setup ? <SetupPage /> : <AppShell />)}
    </>
  )
}
