import { RefreshCwIcon, ScrollTextIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { ACTOR_LABEL, describeEvent } from "@/lib/audit-text.ts"
import { useAudit } from "@/lib/queries.ts"

const fmt = (ts: string) => ts.slice(5, 19).replace("T", " ")

/** 设置页的审计记录，最新的在最上面。只读；想看更新的点刷新。 */
export function AuditLog() {
  const audit = useAudit(100)
  const events = audit.data?.events ?? []
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm">
          <ScrollTextIcon data-icon />
          审计记录
          <Button
            variant="outline"
            size="xs"
            className="ml-auto"
            disabled={audit.isFetching}
            onClick={() => void audit.refetch()}
          >
            <RefreshCwIcon data-icon="inline-start" />
            刷新
          </Button>
        </CardTitle>
        <CardDescription>
          谁在何时改了哪个任务、跑了什么命令、问过什么、人怎么答。只记事实，不记正文；完整记录在 ~/.pipa/audit/。
        </CardDescription>
      </CardHeader>
      <CardContent className="p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>时间</TableHead>
              <TableHead>谁</TableHead>
              <TableHead>做了什么</TableHead>
              <TableHead>对象</TableHead>
              <TableHead>细节</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {events
              .slice()
              .reverse()
              .map((e, i) => {
                const d = describeEvent(e)
                return (
                  <TableRow key={`${e.t}-${i}`}>
                    <TableCell className="whitespace-nowrap font-mono text-xs">{fmt(e.t)}</TableCell>
                    <TableCell className="whitespace-nowrap text-xs">{ACTOR_LABEL[e.actor] ?? e.actor}</TableCell>
                    <TableCell className="whitespace-nowrap text-xs">{d.what}</TableCell>
                    <TableCell className="font-mono text-xs">{d.target}</TableCell>
                    <TableCell className="max-w-80 truncate font-mono text-xs text-muted-foreground" title={d.detail}>
                      {d.detail}
                    </TableCell>
                  </TableRow>
                )
              })}
            {events.length === 0 && (
              <TableRow>
                <TableCell colSpan={5} className="py-6 text-center text-sm text-muted-foreground">
                  还没有记录。
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  )
}
