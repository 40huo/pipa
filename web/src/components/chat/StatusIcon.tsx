import { CircleAlertIcon, CircleCheckIcon, LoaderCircleIcon } from "lucide-react"

/** 步骤行的状态图标：进行中转圈，失败感叹号，完成对勾。官方 chatbot 模板原样。 */
export function StatusIcon({ status }: { status?: "running" | "error" }) {
  if (status === "running") {
    return <LoaderCircleIcon className="animate-spin" />
  }

  if (status === "error") {
    return <CircleAlertIcon />
  }

  return <CircleCheckIcon />
}
