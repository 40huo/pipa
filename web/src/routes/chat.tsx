import { createFileRoute } from "@tanstack/react-router"
import { RouterChat } from "@/components/RouterChat.tsx"

export const Route = createFileRoute("/chat")({ component: ChatPage })

function ChatPage() {
  return <RouterChat />
}
