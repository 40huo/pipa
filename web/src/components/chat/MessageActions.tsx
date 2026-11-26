import * as React from "react"
import { CheckIcon, CopyIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { MessageFooter } from "@/components/ui/message"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

/** 助手消息脚注：复制正文。对齐官方模板的 MessageActions（无重试，pi 后端没有重发）。 */
export function MessageActions({ text }: { text: string }) {
  const [copied, setCopied] = React.useState(false)

  React.useEffect(() => {
    if (!copied) {
      return
    }

    const timeout = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timeout)
  }, [copied])

  return (
    <MessageFooter className="px-0">
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={copied ? "已复制" : "复制"}
              onClick={() => {
                navigator.clipboard
                  .writeText(text)
                  .then(() => setCopied(true))
                  .catch(() => {})
              }}
            />
          }
        >
          {copied ? <CheckIcon /> : <CopyIcon />}
        </TooltipTrigger>
        <TooltipContent>
          <p>{copied ? "已复制" : "复制"}</p>
        </TooltipContent>
      </Tooltip>
    </MessageFooter>
  )
}
