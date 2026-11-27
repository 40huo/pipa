import type { ReactNode } from "react"
import { BotIcon } from "lucide-react"
import { Avatar, AvatarFallback } from "@/components/ui/avatar"
import { Message, MessageAvatar, MessageContent, MessageHeader } from "@/components/ui/message"

export function AssistantMessage({ children, label = "Router", showAuthor = true }: { children: ReactNode; label?: string; showAuthor?: boolean }) {
  return (
    <Message>
      {showAuthor ? (
        <MessageAvatar className="self-start" aria-hidden="true">
          <Avatar>
            <AvatarFallback><BotIcon className="size-4" /></AvatarFallback>
          </Avatar>
        </MessageAvatar>
      ) : <div className="size-8 shrink-0" aria-hidden="true" />}
      <MessageContent className="gap-2">
        {showAuthor && <MessageHeader className="min-h-8 px-0">{label}</MessageHeader>}
        {children}
      </MessageContent>
    </Message>
  )
}
