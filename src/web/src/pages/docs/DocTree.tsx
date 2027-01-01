import type { BbEntrySummary } from "@pipa/protocol";
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  FileText,
  FolderKanban,
  Plus,
  Search,
  ShieldCheck,
} from "lucide-react";
import { useState } from "react";
import { cn } from "@/lib/utils.ts";
import { Button } from "@/components/ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import type { useDocs } from "./useDocs.ts";

function TreeDocRow({
  doc,
  selected,
  onSelect,
}: {
  doc: BbEntrySummary;
  selected: boolean;
  onSelect: (uri: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onSelect(doc.uri)}
      title={doc.uri}
      className={cn(
        "flex h-[26px] w-full cursor-pointer items-center gap-1.5 rounded-md px-2 text-left text-[12.5px] transition-colors",
        selected
          ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
          : "text-sidebar-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground",
      )}
    >
      {doc.docKind === "charter" ? (
        <BookOpen className="size-3.5 shrink-0 text-info-foreground" />
      ) : (
        <FileText className="size-3.5 shrink-0 opacity-70" />
      )}
      <span className="min-w-0 flex-1 truncate">{doc.title || doc.uri}</span>
    </button>
  );
}

function TreeSection({
  title,
  count,
  defaultOpen = true,
  icon,
  children,
}: {
  title: string;
  count: number;
  defaultOpen?: boolean;
  icon?: React.ReactNode;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="flex flex-col gap-0.5">
      <CollapsibleTrigger className="flex h-[26px] w-full cursor-pointer items-center gap-1 rounded-md px-1.5 text-left text-[11px] font-medium text-muted-foreground hover:bg-sidebar-accent/40 hover:text-foreground">
        {open ? (
          <ChevronDown className="size-3 shrink-0 opacity-75" />
        ) : (
          <ChevronRight className="size-3 shrink-0 opacity-75" />
        )}
        {icon}
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <span className="font-mono text-[10.5px] tabular-nums opacity-75">{count}</span>
      </CollapsibleTrigger>
      <CollapsiblePanel className="flex flex-col gap-px pl-3">{children}</CollapsiblePanel>
    </Collapsible>
  );
}

export function DocTree({
  lockedProjectId, selectedUri, search, setSearch, setRightOpen, setRightTab, setCreateOpen,
  docsQuery, cadences, reports, activeRules, visibleDocs, globalDocs, projectGroups, reportDocs,
  scratchDocs, handleSelectUri,
}: ReturnType<typeof useDocs>["tree"]) {
  return (
    <div className="flex h-full flex-col bg-sidebar text-sidebar-foreground">
      {/* 顶栏 44px 与主侧栏齐平 */}
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-sidebar-border px-2.5">
        <span className="text-[13px] font-medium text-foreground">知识库</span>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="新建文档"
          onClick={() => setCreateOpen(true)}
        >
          <Plus />
        </Button>
      </div>

      {/* 紧凑搜索 */}
      <div className="border-b border-sidebar-border px-2 py-1.5">
        <InputGroup className="h-[26px]">
          <InputGroupAddon align="inline-start">
            <Search className="size-3.5 text-muted-foreground" />
          </InputGroupAddon>
          <InputGroupInput
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索文档…"
            aria-label="搜索文档"
            className="h-[26px] text-xs"
          />
        </InputGroup>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-2 px-1.5 py-2">
          {docsQuery.isLoading ? (
            <div className="flex flex-col gap-1 px-1">
              <Skeleton className="h-5 w-full" />
              <Skeleton className="h-5 w-4/5" />
              <Skeleton className="h-5 w-full" />
            </div>
          ) : visibleDocs.length === 0 ? (
            <div className="px-2 py-4 text-center text-xs text-muted-foreground">
              暂无文档，点击右上角「+」新建。
            </div>
          ) : lockedProjectId ? (
            <div className="flex flex-col gap-px">
              {visibleDocs.map((d) => (
                <TreeDocRow
                  key={d.uri}
                  doc={d}
                  selected={d.uri === selectedUri}
                  onSelect={handleSelectUri}
                />
              ))}
            </div>
          ) : (
            <>
              <TreeSection title="全局文档" count={globalDocs.length} defaultOpen>
                {globalDocs.map((d) => (
                  <TreeDocRow
                    key={d.uri}
                    doc={d}
                    selected={d.uri === selectedUri}
                    onSelect={handleSelectUri}
                  />
                ))}
              </TreeSection>

              <TreeSection title="项目文档" count={projectGroups.length} defaultOpen>
                {projectGroups.map(({ project, docs: pDocs }) => (
                  <TreeSection
                    key={project.id}
                    title={project.title}
                    count={pDocs.length}
                    defaultOpen
                    icon={<FolderKanban className="size-3 shrink-0 opacity-75" />}
                  >
                    {pDocs.map((d) => (
                      <TreeDocRow
                        key={d.uri}
                        doc={d}
                        selected={d.uri === selectedUri}
                        onSelect={handleSelectUri}
                      />
                    ))}
                  </TreeSection>
                ))}
              </TreeSection>

              {/* 去个人化关键点：无汇报模板且无历史汇报时不渲染「汇报档案」 */}
              {cadences.length > 0 || reports.length > 0 ? (
                <TreeSection title="汇报档案" count={reportDocs.length} defaultOpen={false}>
                  {reportDocs.map((d) => (
                    <TreeDocRow
                      key={d.uri}
                      doc={d}
                      selected={d.uri === selectedUri}
                      onSelect={handleSelectUri}
                    />
                  ))}
                </TreeSection>
              ) : null}

              {scratchDocs.length > 0 ? (
                <TreeSection title="草稿与外溢" count={scratchDocs.length} defaultOpen={false}>
                  {scratchDocs.map((d) => (
                    <TreeDocRow
                      key={d.uri}
                      doc={d}
                      selected={d.uri === selectedUri}
                      onSelect={handleSelectUri}
                    />
                  ))}
                </TreeSection>
              ) : null}
            </>
          )}
        </div>
      </ScrollArea>

      {activeRules.length > 0 ? (
        <div className="border-t border-sidebar-border px-2.5 py-2">
          <button
            type="button"
            onClick={() => {
              setRightOpen(true);
              setRightTab("rules");
            }}
            className="flex w-full cursor-pointer items-center justify-between text-xs text-muted-foreground hover:text-foreground"
          >
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck className="size-3.5" />
              <span>生效审阅口径</span>
            </span>
            <span className="font-mono tabular-nums">{activeRules.length}</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}
