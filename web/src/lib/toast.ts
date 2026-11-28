/** Arc toast 的全局入口：非组件代码也能弹提示；由 __root 挂一次 ToastStack。 */
import type { ToastOptions } from "@/components/arc/toast-stack/toast-stack"

type Show = (options: ToastOptions) => string
let show: Show | undefined

export function registerToastStack(impl: Show | undefined) {
  show = impl
}

export const toast = {
  add: (options: ToastOptions) => show?.(options) ?? "",
}
