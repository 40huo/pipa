import { useEffect } from "react"
import { ToastStack, ToastStackProvider, useToastStack } from "@/components/arc/toast-stack/toast-stack"
import { registerToastStack } from "@/lib/toast.ts"

/** 把 Arc toast 的句柄交给非组件代码（lib/toast）。Provider 挂在根部，全应用共享一个栈。 */
function Register() {
  const api = useToastStack()
  useEffect(() => {
    registerToastStack(api.toast)
    return () => registerToastStack(undefined)
  }, [api.toast])
  return null
}

export function AppToaster() {
  return (
    <ToastStackProvider>
      <Register />
      <ToastStack label="通知" position="bottom-right" />
    </ToastStackProvider>
  )
}
