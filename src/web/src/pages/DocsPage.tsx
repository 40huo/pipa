// 通用知识库页（Coss UI · 216px 紧凑文档树 + TipTap GFM + YAML Front Matter + Git 行内 Diff）
// 包含 P0 修复 #1（api.docGet 解包 .entry）与 P0 修复 #2（api.docDiff 解包 .lines）
import type {
  BbEntrySummary,
  DocComment,
  DocDiffLine,
  DocKind,
  Project,
  ReportCadence,
  ReportRecord,
  ReviewRule,
} from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  AlertCircle,
  AlertTriangle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  FolderKanban,
  History,
  MessageSquare,
  PanelLeft,
  PanelRight,
  Plus,
  RotateCcw,
  Save,
  Search,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useMediaQuery } from "@/hooks/use-media-query.ts";
import { cn } from "@/lib/utils.ts";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Checkbox } from "@/components/ui/checkbox.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog.tsx";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty.tsx";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field.tsx";
import { Input } from "@/components/ui/input.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group.tsx";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuTrigger,
} from "@/components/ui/menu.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Sheet, SheetPopup } from "@/components/ui/sheet.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { toastManager } from "@/components/ui/toast.tsx";
import { CopyButton } from "../components/CopyButton.tsx";
import { InlineTitleEdit } from "../components/InlineTitleEdit.tsx";
import { TipTapDocEditor } from "../components/TipTapDocEditor.tsx";
import { formatDateTime } from "../lib/format.ts";
import { api, qk } from "../lib/query.ts";
import { rpcCall } from "../lib/rpc.ts";

interface DocsPageProps {
  initialUri?: string;
  initialMode?: "edit" | "raw";
  initialPanel?: "comments" | "history" | "rules";
  lockedProjectId?: string;
}

const DOC_KIND_ITEMS: Array<{ value: DocKind; label: string }> = [
  { value: "global", label: "通用文档" },
  { value: "project_doc", label: "项目文档" },
  { value: "template", label: "模板" },
];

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

export function DocsPage({
  initialUri,
  initialMode = "edit",
  initialPanel = "comments",
  lockedProjectId,
}: DocsPageProps) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const isXlDesktop = useMediaQuery("(min-width: 1280px)");

  const [selectedUri, setSelectedUri] = useState<string>(initialUri ?? "");
  const [search, setSearch] = useState("");
  const [editorMode, setEditorMode] = useState<"edit" | "raw">(initialMode);
  const [draftBody, setDraftBody] = useState("");
  const [loadedRev, setLoadedRev] = useState<number>(0);
  const [loadedVersionToken, setLoadedVersionToken] = useState<string | undefined>(undefined);
  const [dirty, setDirty] = useState(false);
  const [conflict, setConflict] = useState<{
    latestRev: number;
    latestBody: string;
    updatedBy: string;
  } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveNote, setSaveNote] = useState("");
  const [saveNoteDialogOpen, setSaveNoteDialogOpen] = useState(false);

  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(false);
  const [rightTab, setRightTab] = useState<"comments" | "history" | "rules">(initialPanel);
  const [mobileTreeOpen, setMobileTreeOpen] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newUri, setNewUri] = useState("");
  const [newKind, setNewKind] = useState<DocKind>(lockedProjectId ? "project_doc" : "global");
  const [newProjectId, setNewProjectId] = useState(lockedProjectId ?? "__global__");
  const [createError, setCreateError] = useState<string | null>(null);

  const [commentAnchor, setCommentAnchor] = useState("");
  const [commentContext, setCommentContext] = useState("");
  const [commentText, setCommentText] = useState("");
  const [proposeRuleOnComment, setProposeRuleOnComment] = useState(false);

  const [diffTargetRev, setDiffTargetRev] = useState<number | null>(null);
  const [diffLines, setDiffLines] = useState<DocDiffLine[] | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);

  useEffect(() => {
    if (initialUri) setSelectedUri(initialUri);
  }, [initialUri]);

  const docsQuery = useQuery({ queryKey: qk.docsList(), queryFn: api.docsList });
  const projectsQuery = useQuery({ queryKey: qk.projects(), queryFn: api.projects });
  const cadencesQuery = useQuery({ queryKey: qk.cadences(), queryFn: api.cadences });
  const reportsQuery = useQuery({ queryKey: qk.reports(), queryFn: api.reports });
  const rulesQuery = useQuery({ queryKey: qk.rules(), queryFn: api.rules });

  const allDocs: BbEntrySummary[] = docsQuery.data ?? [];
  const projects: Project[] = projectsQuery.data ?? [];
  const cadences: ReportCadence[] = cadencesQuery.data ?? [];
  const reports: ReportRecord[] = reportsQuery.data ?? [];
  const activeRules: ReviewRule[] = (rulesQuery.data ?? []).filter((r) => r.status === "active");

  const projectItems = useMemo(
    () => [
      { value: "__global__", label: "全局文档" },
      ...projects.map((p) => ({ value: p.id, label: p.title })),
    ],
    [projects],
  );

  const visibleDocs = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allDocs
      .filter((d) => (lockedProjectId ? d.projectId === lockedProjectId : true))
      .filter(
        (d) =>
          !q ||
          d.title.toLowerCase().includes(q) ||
          d.uri.toLowerCase().includes(q) ||
          d.tags.some((tag) => tag.toLowerCase().includes(q)),
      );
  }, [allDocs, lockedProjectId, search]);

  useEffect(() => {
    if (selectedUri || visibleDocs.length === 0) return;
    const latest = [...visibleDocs].sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (latest) setSelectedUri(latest.uri);
  }, [selectedUri, visibleDocs]);

  // P0 修复 #1：api.docGet 已统一解包 bb.get 的 `{ entry }`
  const docQuery = useQuery({
    queryKey: qk.docDetail(selectedUri),
    queryFn: () => api.docGet(selectedUri),
    enabled: Boolean(selectedUri),
  });
  const commentsQuery = useQuery({
    queryKey: qk.docComments(selectedUri),
    queryFn: () => api.docComments(selectedUri),
    enabled: Boolean(selectedUri),
  });
  const revisionsQuery = useQuery({
    queryKey: qk.docRevisions(selectedUri),
    queryFn: () => api.docRevisions(selectedUri),
    enabled: Boolean(selectedUri) && rightOpen && rightTab === "history",
  });

  useEffect(() => {
    const entry = docQuery.data;
    if (!entry) return;
    setDraftBody(entry.body);
    setLoadedRev(entry.rev);
    setLoadedVersionToken(entry.versionToken);
    setDirty(false);
    setConflict(null);
    setSaveError(null);
    setDiffLines(null);
    setDiffTargetRev(null);
    setDiffError(null);
  }, [docQuery.data?.uri, docQuery.data?.rev]);

  const openComments: DocComment[] = (commentsQuery.data ?? []).filter((c) => c.status === "open");

  const globalDocs = useMemo(
    () =>
      visibleDocs.filter(
        (d) => d.projectId === null && d.docKind !== "report" && d.docKind !== "scratch",
      ),
    [visibleDocs],
  );
  const projectGroups = useMemo(
    () =>
      projects
        .map((proj) => ({
          project: proj,
          docs: visibleDocs.filter((d) => d.projectId === proj.id && d.docKind !== "report"),
        }))
        .filter((g) => g.docs.length > 0 || !search.trim()),
    [projects, visibleDocs, search],
  );
  const reportDocs = useMemo(
    () => visibleDocs.filter((d) => d.docKind === "report"),
    [visibleDocs],
  );
  const scratchDocs = useMemo(
    () => visibleDocs.filter((d) => d.docKind === "scratch"),
    [visibleDocs],
  );

  const handleSelectUri = (uri: string) => {
    if (!uri.startsWith("bb://")) return;
    setSelectedUri(uri);
    setMobileTreeOpen(false);
    if (!lockedProjectId) {
      void navigate({ to: "/docs", search: { uri } });
    }
  };

  const saveMutation = useMutation({
    mutationFn: async (message?: string) => {
      if (!selectedUri || !docQuery.data) return;
      return rpcCall<
        | { ok: true; entry: { rev: number; versionToken?: string } }
        | { ok: false; conflict: true; latestRev: number; latestBody: string; updatedBy: string }
      >(
        "bb.put",
        {
          uri: selectedUri,
          body: draftBody,
          expectedRev: loadedRev,
          ...(loadedVersionToken ? { ifVersion: loadedVersionToken } : {}),
          message: message || undefined,
          updatedBy: "human",
        },
        { mutate: true },
      );
    },
    onSuccess: (res) => {
      if (!res) return;
      if (!res.ok && res.conflict) {
        setConflict({
          latestRev: res.latestRev,
          latestBody: res.latestBody,
          updatedBy: res.updatedBy,
        });
        return;
      }
      setConflict(null);
      setSaveError(null);
      setDirty(false);
      setSaveNote("");
      setSaveNoteDialogOpen(false);
      toastManager.add({ title: "文档已保存", type: "success" });
      void qc.invalidateQueries({ queryKey: qk.docDetail(selectedUri) });
      void qc.invalidateQueries({ queryKey: qk.docsList() });
      void qc.invalidateQueries({ queryKey: qk.docRevisions(selectedUri) });
    },
    onError: (err) => setSaveError(err instanceof Error ? err.message : String(err)),
  });

  const renameMutation = useMutation({
    mutationFn: async (nextTitle: string) => {
      if (!selectedUri || !docQuery.data) return;
      await rpcCall(
        "bb.put",
        {
          uri: selectedUri,
          body: draftBody,
          title: nextTitle,
          expectedRev: loadedRev,
          ...(loadedVersionToken ? { ifVersion: loadedVersionToken } : {}),
          updatedBy: "human",
        },
        { mutate: true },
      );
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.docDetail(selectedUri) });
      void qc.invalidateQueries({ queryKey: qk.docsList() });
      toastManager.add({ title: "标题已更新", type: "success" });
    },
  });

  const createDocMutation = useMutation({
    mutationFn: async () => {
      const slug =
        (newUri.trim() || newTitle.trim())
          .toLowerCase()
          .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
          .replace(/^-+|-+$/g, "") || `doc-${Date.now()}`;
      const targetProj = lockedProjectId || (newProjectId === "__global__" ? "" : newProjectId);
      const uri = newUri.trim().startsWith("bb://")
        ? newUri.trim()
        : targetProj
          ? `bb://projects/${targetProj}/${slug}.md`
          : `bb://global/${slug}.md`;
      const initialBody = `# ${newTitle.trim() || slug}\n\n`;
      return rpcCall<{ ok: true; entry: { uri: string } }>(
        "bb.put",
        {
          uri,
          title: newTitle.trim() || slug,
          body: initialBody,
          ifVersion: "new",
          docKind: targetProj ? "project_doc" : newKind,
          projectId: targetProj || undefined,
          updatedBy: "human",
        },
        { mutate: true },
      );
    },
    onSuccess: (res) => {
      setCreateOpen(false);
      setNewTitle("");
      setNewUri("");
      setCreateError(null);
      toastManager.add({ title: "文档已创建", type: "success" });
      void qc.invalidateQueries({ queryKey: qk.docsList() });
      if (res?.ok && res.entry.uri) {
        handleSelectUri(res.entry.uri);
      }
    },
    onError: (err) => setCreateError(err instanceof Error ? err.message : String(err)),
  });

  const addCommentMutation = useMutation({
    mutationFn: async () => {
      if (!selectedUri || !commentText.trim()) return;
      const added = await rpcCall<DocComment>(
        "docs.comments.add",
        {
          uri: selectedUri,
          docRev: loadedRev,
          anchorQuote: commentAnchor || "全文批注",
          anchorContext: commentContext || "",
          body: commentText.trim(),
          author: "human",
        },
        { mutate: true },
      );
      if (proposeRuleOnComment) {
        await rpcCall(
          "rules.propose",
          {
            scope: docQuery.data?.projectId ? `project:${docQuery.data.projectId}` : "global",
            title: commentAnchor.slice(0, 32) || "审阅口径",
            ruleText: commentText.trim(),
            evidenceCommentId: added.id,
            createdBy: "human",
          },
          { mutate: true },
        );
      }
    },
    onSuccess: () => {
      setCommentAnchor("");
      setCommentContext("");
      setCommentText("");
      setProposeRuleOnComment(false);
      toastManager.add({ title: "批注已添加", type: "success" });
      void qc.invalidateQueries({ queryKey: qk.docComments(selectedUri) });
      void qc.invalidateQueries({ queryKey: qk.rules() });
    },
  });

  const resolveCommentMutation = useMutation({
    mutationFn: (id: string) =>
      rpcCall("docs.comments.resolve", { id, resolvedBy: "human" }, { mutate: true }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.docComments(selectedUri) });
    },
  });

  // P0 修复 #2：api.docDiff 正确解包 `{ uri, fromRev, toRev, lines }` -> `lines`
  const handleLoadDiff = async (rev: number) => {
    if (!selectedUri || !docQuery.data) return;
    setDiffTargetRev(rev);
    setDiffError(null);
    setDiffLoading(true);
    try {
      const lines = await api.docDiff(selectedUri, rev, docQuery.data.rev);
      setDiffLines(lines);
    } catch (err) {
      setDiffError(err instanceof Error ? err.message : String(err));
      setDiffLines(null);
    } finally {
      setDiffLoading(false);
    }
  };

  const renderTreeSidebar = () => (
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

  const renderRightPanel = () => (
    <Tabs
      value={rightTab}
      onValueChange={(v) => setRightTab(v as "comments" | "history" | "rules")}
      className="flex h-full min-h-0 flex-col gap-0 bg-sidebar"
    >
      <div className="flex h-11 shrink-0 items-center border-b border-sidebar-border px-3">
        <TabsList variant="underline">
          <TabsTab value="comments" size="sm">
            批注 ({openComments.length})
          </TabsTab>
          <TabsTab value="history" size="sm">
            版本历史
          </TabsTab>
          <TabsTab value="rules" size="sm">
            口径
          </TabsTab>
        </TabsList>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="p-3">
          <TabsPanel value="comments" className="m-0 flex flex-col gap-3">
            <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-2.5">
              {commentAnchor ? (
                <div className="border-l-2 border-info pl-2 text-xs text-muted-foreground">
                  “{commentAnchor}”
                </div>
              ) : null}
              <Textarea
                aria-label="新增批注"
                value={commentText}
                onChange={(e) => setCommentText(e.target.value)}
                rows={2}
                placeholder="输入修改意见或审阅反馈…"
              />
              <div className="flex items-center justify-between gap-2">
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                  <Checkbox
                    checked={proposeRuleOnComment}
                    onCheckedChange={(c) => setProposeRuleOnComment(Boolean(c))}
                  />
                  <span>沉淀为口径</span>
                </label>
                <Button
                  size="xs"
                  disabled={!commentText.trim()}
                  loading={addCommentMutation.isPending}
                  onClick={() => addCommentMutation.mutate()}
                >
                  发送批注
                </Button>
              </div>
            </div>

            {openComments.length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">
                暂无未解决批注。在编辑器中划选文本即可锚定批注。
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {openComments.map((c) => (
                  <div
                    key={c.id}
                    className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-2.5 text-xs"
                  >
                    <div className="border-l-2 border-info pl-2 text-muted-foreground">
                      {c.anchorQuote}
                    </div>
                    <p className="text-sm text-foreground">{c.body}</p>
                    <div className="flex items-center justify-between text-muted-foreground">
                      <span className="font-mono text-[11px] tabular-nums">
                        v{c.docRev} · {formatDateTime(c.createdAt)}
                      </span>
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => resolveCommentMutation.mutate(c.id)}
                      >
                        <Check />
                        <span>已解决</span>
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </TabsPanel>

          <TabsPanel value="history" className="m-0 flex flex-col gap-2.5">
            {revisionsQuery.isLoading ? (
              <div className="flex flex-col gap-2">
                <Skeleton className="h-14 w-full" />
                <Skeleton className="h-14 w-full" />
              </div>
            ) : (revisionsQuery.data ?? []).length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">暂无历史版本</p>
            ) : (
              <div className="flex flex-col gap-2">
                {(revisionsQuery.data ?? []).map((rev) => (
                  <div
                    key={rev.rev}
                    className="flex flex-col gap-1 rounded-lg border border-border bg-card p-2.5 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-medium text-foreground">
                        v{rev.rev} · #{rev.contentHash.slice(0, 8)}
                      </span>
                      <span className="text-[11px] text-muted-foreground">{rev.updatedBy}</span>
                    </div>
                    <div className="text-muted-foreground">{rev.message || "文档更新"}</div>
                    <div className="flex items-center justify-between pt-1">
                      <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                        {formatDateTime(rev.createdAt)}
                      </span>
                      <div className="flex items-center gap-1">
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={() => void handleLoadDiff(rev.rev)}
                        >
                          对比
                        </Button>
                        {docQuery.data && rev.rev !== docQuery.data.rev ? (
                          <AlertDialog>
                            <AlertDialogTrigger render={<Button variant="ghost" size="xs" />}>
                              <RotateCcw />
                              <span>回滚</span>
                            </AlertDialogTrigger>
                            <AlertDialogPopup>
                              <AlertDialogHeader>
                                <AlertDialogTitle>恢复到版本 v{rev.rev}？</AlertDialogTitle>
                                <AlertDialogDescription>
                                  将生成一个新的修订版本，历史版本不会被删除。
                                </AlertDialogDescription>
                              </AlertDialogHeader>
                              <AlertDialogFooter>
                                <AlertDialogClose render={<Button variant="outline" />}>
                                  取消
                                </AlertDialogClose>
                                <AlertDialogClose
                                  render={
                                    <Button
                                      onClick={async () => {
                                        await rpcCall(
                                          "docs.restore",
                                          { uri: selectedUri, targetRev: rev.rev },
                                          { mutate: true },
                                        );
                                        toastManager.add({
                                          title: `已恢复到 v${rev.rev}`,
                                          type: "success",
                                        });
                                        await qc.invalidateQueries({
                                          queryKey: qk.docDetail(selectedUri),
                                        });
                                        await qc.invalidateQueries({
                                          queryKey: qk.docRevisions(selectedUri),
                                        });
                                      }}
                                    />
                                  }
                                >
                                  确认恢复
                                </AlertDialogClose>
                              </AlertDialogFooter>
                            </AlertDialogPopup>
                          </AlertDialog>
                        ) : null}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {diffLoading ? <Skeleton className="h-24 w-full" /> : null}

            {diffError ? (
              <Alert variant="error">
                <AlertCircle />
                <AlertTitle>版本对比失败</AlertTitle>
                <AlertDescription>{diffError}</AlertDescription>
              </Alert>
            ) : null}

            {diffLines && diffTargetRev !== null ? (() => {
              const addedCount = diffLines.filter((l) => l.kind === "added").length;
              const removedCount = diffLines.filter((l) => l.kind === "removed").length;
              // 只展示变更行及其上下 2 行上下文，避免未变动的头部 Front Matter 淹没实际变更
              const visibleIndices = new Set<number>();
              diffLines.forEach((line, idx) => {
                if (line.kind === "added" || line.kind === "removed") {
                  for (let k = Math.max(0, idx - 2); k <= Math.min(diffLines.length - 1, idx + 2); k++) {
                    visibleIndices.add(k);
                  }
                }
              });
              const rowsToShow =
                visibleIndices.size > 0
                  ? diffLines.map((line, i) => ({ line, i })).filter(({ i }) => visibleIndices.has(i))
                  : diffLines.slice(0, 40).map((line, i) => ({ line, i }));
              return (
                <div className="flex flex-col gap-2 border-t border-border pt-3">
                  <div className="flex items-center justify-between gap-2 text-xs font-medium">
                    <div className="flex items-center gap-1.5 font-mono tabular-nums">
                      <span>
                        v{diffTargetRev} → v{docQuery.data?.rev}
                      </span>
                      <span className="text-success-foreground">+{addedCount}</span>
                      <span className="text-destructive-foreground">-{removedCount}</span>
                    </div>
                    <Button variant="ghost" size="xs" onClick={() => setDiffLines(null)}>
                      关闭
                    </Button>
                  </div>
                  <div className="pipa-scroll-thin max-h-80 overflow-auto rounded-lg border border-border bg-code font-mono text-[11.5px]">
                    {rowsToShow.map(({ line, i }, pos) => {
                      const prevIdx = pos > 0 ? rowsToShow[pos - 1]!.i : i - 1;
                      const showGap = pos > 0 && i - prevIdx > 1;
                      return (
                        <div key={i}>
                          {showGap ? (
                            <div className="border-y border-border bg-muted/60 px-2 py-0.5 text-[10.5px] text-muted-foreground">
                              ⋯ 省略 {i - prevIdx - 1} 行未变更上下文 ⋯
                            </div>
                          ) : null}
                          <div
                            className={cn(
                              "grid grid-cols-[28px_16px_minmax(0,1fr)] whitespace-pre-wrap px-2 py-0.5 leading-5",
                              line.kind === "added" && "pipa-diff-added",
                              line.kind === "removed" && "pipa-diff-removed",
                              line.kind !== "added" &&
                                line.kind !== "removed" &&
                                "text-muted-foreground",
                            )}
                          >
                            <span className="select-none tabular-nums opacity-60">{i + 1}</span>
                            <span
                              className={cn(
                                "select-none font-semibold",
                                line.kind === "added" && "text-success-foreground",
                                line.kind === "removed" && "text-destructive-foreground",
                              )}
                            >
                              {line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "}
                            </span>
                            <span className="break-all">{line.text}</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })() : null}
          </TabsPanel>

          <TabsPanel value="rules" className="m-0 flex flex-col gap-2">
            {activeRules.length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">
                暂无生效中的审阅口径规则。
              </p>
            ) : (
              activeRules.map((rule) => (
                <div
                  key={rule.id}
                  className="flex flex-col gap-1 rounded-lg border border-border bg-card p-2.5 text-xs"
                >
                  <div className="font-medium text-foreground">{rule.title}</div>
                  <div className="text-muted-foreground">{rule.ruleText}</div>
                </div>
              ))
            )}
          </TabsPanel>
        </div>
      </ScrollArea>
    </Tabs>
  );

  const entry = docQuery.data;

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden">
      {/* 左侧紧凑文档树：216px */}
      {leftOpen ? (
        <aside className="hidden w-[216px] shrink-0 border-r border-border md:block">
          {renderTreeSidebar()}
        </aside>
      ) : null}

      {/* 中间编辑画布 */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {/* 顶栏 44px 齐平 */}
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border bg-background px-3 sm:px-4">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <Button
              variant="ghost"
              size="icon-xs"
              className="hidden md:inline-flex"
              aria-label={leftOpen ? "收起文档树" : "展开文档树"}
              onClick={() => setLeftOpen((v) => !v)}
            >
              <PanelLeft />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              className="md:hidden"
              aria-label="打开文档树"
              onClick={() => setMobileTreeOpen(true)}
            >
              <PanelLeft />
            </Button>

            {entry ? (
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <InlineTitleEdit
                  value={entry.title || entry.uri}
                  ariaLabel="文档标题"
                  className="max-w-[220px] text-[13.5px]"
                  onSave={(next) => renameMutation.mutate(next)}
                />
                <Badge size="sm" variant="outline" className="hidden font-mono sm:inline-flex">
                  {entry.versionToken ?? `v${entry.rev}`}
                </Badge>
                <span className="hidden min-w-0 truncate font-mono text-[11px] text-muted-foreground lg:inline">
                  {entry.uri}
                </span>
                {dirty ? (
                  <span
                    className="size-1.5 shrink-0 rounded-full bg-warning"
                    title="有未保存修改"
                  />
                ) : null}
                <div className="hidden lg:inline-flex">
                  <CopyButton value={entry.uri} label="复制 URI" />
                </div>
              </div>
            ) : (
              <span className="text-[13.5px] font-medium text-foreground">知识库</span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              variant={rightOpen && rightTab === "comments" ? "secondary" : "ghost"}
              size="xs"
              onClick={() => {
                if (rightOpen && rightTab === "comments") {
                  setRightOpen(false);
                } else {
                  setRightOpen(true);
                  setRightTab("comments");
                }
              }}
            >
              <MessageSquare />
              <span className="hidden sm:inline">
                批注{openComments.length > 0 ? ` (${openComments.length})` : ""}
              </span>
            </Button>
            <Button
              variant={rightOpen && rightTab === "history" ? "secondary" : "ghost"}
              size="xs"
              onClick={() => {
                if (rightOpen && rightTab === "history") {
                  setRightOpen(false);
                } else {
                  setRightOpen(true);
                  setRightTab("history");
                }
              }}
            >
              <History />
              <span className="hidden sm:inline">历史</span>
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={rightOpen ? "关闭审阅面板" : "打开审阅面板"}
              onClick={() => setRightOpen((v) => !v)}
            >
              <PanelRight />
            </Button>
            {entry ? (
              <div className="flex items-center gap-1">
                <Button
                  size="sm"
                  disabled={!dirty || saveMutation.isPending}
                  loading={saveMutation.isPending}
                  onClick={() => saveMutation.mutate(undefined)}
                >
                  <Save />
                  <span>保存</span>
                </Button>
                <Menu>
                  <MenuTrigger
                    render={<Button variant="outline" size="icon-sm" aria-label="更多保存选项" />}
                  >
                    <ChevronDown />
                  </MenuTrigger>
                  <MenuPopup align="end">
                    <MenuItem disabled={!dirty} onClick={() => setSaveNoteDialogOpen(true)}>
                      带提交说明保存
                    </MenuItem>
                    <MenuItem
                      onClick={() => {
                        setRightOpen(true);
                        setRightTab("history");
                      }}
                    >
                      <History />
                      <span>查看版本历史</span>
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              </div>
            ) : null}
          </div>
        </div>

        {/* 编辑滚动区 */}
        <div className="pipa-scroll-thin flex-1 overflow-y-auto px-4 py-5 sm:px-6">
          <div className="mx-auto flex max-w-3xl flex-col gap-3">
            {conflict ? (
              <Alert variant="warning">
                <AlertTriangle />
                <AlertTitle>检测到版本冲突（OCC）</AlertTitle>
                <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    远端已被 {conflict.updatedBy} 更新至 v{conflict.latestRev}，本地草稿已保留。
                  </span>
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => {
                      setDraftBody(conflict.latestBody);
                      setLoadedRev(conflict.latestRev);
                      setConflict(null);
                      setDirty(false);
                      void qc.invalidateQueries({ queryKey: qk.docDetail(selectedUri) });
                    }}
                  >
                    载入远端最新
                  </Button>
                </AlertDescription>
              </Alert>
            ) : null}

            {saveError ? (
              <Alert variant="error">
                <AlertCircle />
                <AlertTitle>保存失败</AlertTitle>
                <AlertDescription>{saveError}</AlertDescription>
              </Alert>
            ) : null}

            {!selectedUri ? (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <BookOpen />
                  </EmptyMedia>
                  <EmptyTitle>知识库为空</EmptyTitle>
                  <EmptyDescription>
                    创建你的第一篇通用 Markdown 文档，支持 YAML Front Matter、GFM 表格与人工锁定段落。
                  </EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <Button onClick={() => setCreateOpen(true)}>
                    <Plus />
                    <span>新建文档</span>
                  </Button>
                </EmptyContent>
              </Empty>
            ) : docQuery.isLoading ? (
              <div className="flex flex-col gap-3">
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-64 w-full" />
              </div>
            ) : !entry ? (
              <Alert variant="warning">
                <AlertTriangle />
                <AlertTitle>未找到文档</AlertTitle>
                <AlertDescription className="font-mono text-xs">{selectedUri}</AlertDescription>
              </Alert>
            ) : (
              <TipTapDocEditor
                docKey={entry.uri}
                markdown={draftBody}
                mode={editorMode}
                onModeChange={setEditorMode}
                onChange={(next) => {
                  setDraftBody(next);
                  setDirty(next !== entry.body);
                }}
                onRequestComment={(quote, ctx) => {
                  setCommentAnchor(quote);
                  setCommentContext(ctx);
                  setRightOpen(true);
                  setRightTab("comments");
                }}
              />
            )}
          </div>
        </div>
      </div>

      {/* 右侧审阅面板（宽屏侧栏，窄屏 Sheet） */}
      {rightOpen && isXlDesktop ? (
        <aside className="w-[320px] shrink-0 border-l border-border">
          {renderRightPanel()}
        </aside>
      ) : null}

      <Sheet open={rightOpen && !isXlDesktop} onOpenChange={(o) => !o && setRightOpen(false)}>
        <SheetPopup side="right" className="w-[320px] max-w-[92vw] p-0">
          {renderRightPanel()}
        </SheetPopup>
      </Sheet>

      <Sheet open={mobileTreeOpen} onOpenChange={setMobileTreeOpen}>
        <SheetPopup side="left" showCloseButton={false} className="w-[248px] max-w-[82vw] p-0">
          {renderTreeSidebar()}
        </SheetPopup>
      </Sheet>

      {/* 新建文档弹窗 */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogPopup className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>新建文档</DialogTitle>
            <DialogDescription>
              支持完整 GFM 表格、YAML Front Matter 与版本历史。
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <form
              id="create-doc-form"
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                createDocMutation.mutate();
              }}
            >
              {createError ? (
                <Alert variant="error">
                  <AlertCircle />
                  <AlertTitle>创建失败</AlertTitle>
                  <AlertDescription>{createError}</AlertDescription>
                </Alert>
              ) : null}
              <Field>
                <FieldLabel>文档标题 *</FieldLabel>
                <Input
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="例如：架构决策记录"
                  autoFocus
                />
              </Field>
              <Field>
                <FieldLabel>自定义 URI</FieldLabel>
                <Input
                  value={newUri}
                  onChange={(e) => setNewUri(e.target.value)}
                  placeholder="bb://global/adr-001.md"
                  className="font-mono"
                />
                <FieldDescription>留空将根据标题自动生成 bb:// 路径。</FieldDescription>
              </Field>
              {!lockedProjectId ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field>
                    <FieldLabel>归属项目</FieldLabel>
                    <Select
                      items={projectItems}
                      value={newProjectId}
                      onValueChange={(v) => {
                        if (v) setNewProjectId(v);
                      }}
                    >
                      <SelectTrigger aria-label="归属项目">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectPopup>
                        {projectItems.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </Field>
                  <Field>
                    <FieldLabel>文档类型</FieldLabel>
                    <Select
                      items={DOC_KIND_ITEMS}
                      value={newKind}
                      onValueChange={(v) => {
                        if (v) setNewKind(v as DocKind);
                      }}
                    >
                      <SelectTrigger aria-label="文档类型">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectPopup>
                        {DOC_KIND_ITEMS.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </Field>
                </div>
              ) : null}
            </form>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>取消</DialogClose>
            <Button type="submit" form="create-doc-form" loading={createDocMutation.isPending}>
              创建文档
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      {/* 带提交说明保存 */}
      <Dialog open={saveNoteDialogOpen} onOpenChange={setSaveNoteDialogOpen}>
        <DialogPopup className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>带提交说明保存</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <form
              id="save-note-form"
              className="flex flex-col gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                saveMutation.mutate(saveNote.trim() || undefined);
              }}
            >
              <Field>
                <FieldLabel>提交说明</FieldLabel>
                <Input
                  value={saveNote}
                  onChange={(e) => setSaveNote(e.target.value)}
                  placeholder="例如：补充 API 表格与回滚说明"
                  autoFocus
                />
              </Field>
            </form>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>取消</DialogClose>
            <Button type="submit" form="save-note-form" loading={saveMutation.isPending}>
              保存
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
