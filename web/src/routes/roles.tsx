import { createFileRoute } from "@tanstack/react-router"
import { PageContainer, PageHeader } from "@/components/Page.tsx"
import { RoleBuilder } from "@/components/RoleBuilder.tsx"

export const Route = createFileRoute("/roles")({ component: RolesPage })

function RolesPage() {
  return (
    <PageContainer>
      <PageHeader
        title="角色定制"
        description="定义与调整 Worker 及内置角色的名称、描述、模型、系统提示词、内置工具、Skill 与 MCP 服务。改动直接原子写入 vault 的 90-Meta/roles/。"
      />
      <RoleBuilder />
    </PageContainer>
  )
}
