// 通用知识库页（/docs 与 /projects/$projectId/docs 复用 · 100% UIArc Pro 语义令牌）
// - 彻底清除历史 stone-* / amber-* / bg-white 硬编码样式
// - 首次干净初始化（cadences 为空且无历史汇报）彻底隐藏「汇报档案」分组
// - 集成完整 TipTap + GFM 表格 + YAML Front Matter 无损往返编辑器
// - 右侧审阅面板：划词锚定批注 / 证据溯源 / 版本历史与逐行 Diff 回滚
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
  AlertTriangle,
  BookOpen,
  Check,
  FileText,
  FolderKanban,
  History,
  MessageSquare,
  PanelLeft,
  PanelRight,
  Plus,
  RotateCcw,
  Save,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { TipTapDocEditor } from "../components/TipTapDocEditor.tsx";
import { Alert } from "../components/arc/alert/alert.tsx";
import { Badge } from "../components/arc/badge/badge.tsx";
import { Button } from "../components/arc/button/button.tsx";
import { Checkbox } from "../components/arc/checkbox/checkbox.tsx";
import { ConfirmPopover } from "../components/arc/confirm-popover/confirm-popover.tsx";
import { CopyButton } from "../components/arc/copy-button/copy-button.tsx";
import { Dialog, DialogContent } from "../components/arc/dialog/dialog.tsx";
import { Drawer, DrawerContent } from "../components/arc/drawer/drawer.tsx";
import { EmptyState } from "../components/arc/empty-state/empty-state.tsx";
import { FormField } from "../components/arc/form-field/form-field.tsx";
import { InlineEdit } from "../components/arc/inline-edit/inline-edit.tsx";
import { Input } from "../components/arc/input/input.tsx";
import { SearchField } from "../components/arc/search-field/search-field.tsx";
import { Select } from "../components/arc/select/select.tsx";
import { Skeleton } from "../components/arc/skeleton/skeleton.tsx";
import { SplitButton } from "../components/arc/split-button/split-button.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/arc/tabs/tabs.tsx";
import { Textarea } from "../components/arc/textarea/textarea.tsx";
import { type TreeNode, TreeView } from "../components/arc/tree-view/tree-view.tsx";
import { formatDateTime } from "../lib/format.ts";
import { api, qk } from "../lib/query.ts";
import { rpcCall } from "../lib/rpc.ts";

export interface DocsPageProps {
  initialUri?: string;
  initialMode?: "edit" | "raw";
  initialPanel?: "comments" | "history" | "rules";
  /** 若传入则锁定为项目文档子视图 */
  lockedProjectId?: string;
}

export function DocsPage({
  initialUri,
  initialMode = "edit",
  initialPanel = "comments",
  lockedProjectId,
}: DocsPageProps) {
  const navigate = useNavigate();
  const qc = useQueryClient();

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
  const [saveNote, setSaveNote] = useState<string>("");
  const [saveNoteDialogOpen, setSaveNoteDialogOpen] = useState(false);

  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(false);
  const [rightTab, setRightTab] = useState<"comments" | "history" | "rules">(initialPanel);
  const [mobileTreeOpen, setMobileTreeOpen] = useState(false);

  // 新建文档弹层
  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newUri, setNewUri] = useState("");
  const [newKind, setNewKind] = useState<DocKind>(lockedProjectId ? "project_doc" : "global");
  const [newProjectId, setNewProjectId] = useState(lockedProjectId ?? "");
  const [createError, setCreateError] = useState<string | null>(null);

  // 批注草稿
  const [commentAnchor, setCommentAnchor] = useState("");
  const [commentContext, setCommentContext] = useState("");
  const [commentText, setCommentText] = useState("");
  const [proposeRuleOnComment, setProposeRuleOnComment] = useState(false);

  // Diff 对比
  const [diffTargetRev, setDiffTargetRev] = useState<number | null>(null);
  const [diffLines, setDiffLines] = useState<DocDiffLine[] | null>(null);

  // 树展开状态
  const [expandedIds, setExpandedIds] = useState<string[]>([
    "group:global",
    "group:projects",
    "group:reports",
  ]);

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

  // 未选文档时默认选中最新更新的一篇
  useEffect(() => {
    if (selectedUri || visibleDocs.length === 0) return;
    const latest = [...visibleDocs].sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (latest) setSelectedUri(latest.uri);
  }, [selectedUri, visibleDocs]);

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

  // 同步当前加载的文档正文到本地草稿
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
  }, [docQuery.data?.uri, docQuery.data?.rev]);

  const openComments: DocComment[] = (commentsQuery.data ?? []).filter((c) => c.status === "open");

  // 构建文档树（首次干净初始化时不渲染汇报档案！）
  const treeNodes = useMemo<TreeNode[]>(() => {
    const nodes: TreeNode[] = [];
    const docNode = (d: BbEntrySummary): TreeNode => ({
      id: d.uri,
      label: d.title || d.uri,
      icon:
        d.docKind === "charter" ? (
          <BookOpen className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
        ) : (
          <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
        ),
    });

    if (lockedProjectId) {
      return visibleDocs.map(docNode);
    }

    const globalDocs = visibleDocs.filter(
      (d) => d.projectId === null && d.docKind !== "report" && d.docKind !== "scratch",
    );
    nodes.push({
      id: "group:global",
      label: `全局文档 (${globalDocs.length})`,
      children: globalDocs.map(docNode),
    });

    const projectChildren: TreeNode[] = [];
    for (const proj of projects) {
      const pDocs = visibleDocs.filter((d) => d.projectId === proj.id && d.docKind !== "report");
      if (pDocs.length === 0 && search.trim()) continue;
      projectChildren.push({
        id: `proj:${proj.id}`,
        label: `${proj.title} (${pDocs.length})`,
        icon: <FolderKanban className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />,
        children: pDocs.map(docNode),
      });
    }
    nodes.push({
      id: "group:projects",
      label: `项目文档 (${projectChildren.length})`,
      children: projectChildren,
    });

    // 去个人化关键点：无汇报模板且无历史汇报时不渲染「汇报档案」
    if (cadences.length > 0 || reports.length > 0) {
      const reportDocs = visibleDocs.filter((d) => d.docKind === "report");
      nodes.push({
        id: "group:reports",
        label: `汇报档案 (${reportDocs.length})`,
        children: reportDocs.map(docNode),
      });
    }

    const scratchDocs = visibleDocs.filter((d) => d.docKind === "scratch");
    if (scratchDocs.length > 0) {
      nodes.push({
        id: "group:scratch",
        label: `草稿与外溢 (${scratchDocs.length})`,
        children: scratchDocs.map(docNode),
      });
    }

    return nodes;
  }, [visibleDocs, projects, cadences.length, reports.length, lockedProjectId, search]);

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
    },
  });

  const createDocMutation = useMutation({
    mutationFn: async () => {
      const slug = (newUri.trim() || newTitle.trim())
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
        .replace(/^-+|-+$/g, "") || `doc-${Date.now()}`;
      const targetProj = lockedProjectId || newProjectId;
      const uri = newUri.trim().startsWith("bb://")
        ? newUri.trim()
        : targetProj
          ? `bb://projects/${targetProj}/${slug}.md`
          : `bb://global/${slug}.md`;
      const initialBody = `# ${newTitle.trim() || slug}\n\n`;
      const res = await rpcCall<{ ok: true; entry: { uri: string } }>(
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
      return res;
    },
    onSuccess: (res) => {
      setCreateOpen(false);
      setNewTitle("");
      setNewUri("");
      setCreateError(null);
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

  const handleLoadDiff = async (rev: number) => {
    if (!selectedUri || !docQuery.data) return;
    setDiffTargetRev(rev);
    const lines = await rpcCall<DocDiffLine[]>("docs.diff", {
      uri: selectedUri,
      fromRev: rev,
      toRev: docQuery.data.rev,
    });
    setDiffLines(lines);
  };

  const renderTreeSidebar = () => (
    <div className="flex h-full flex-col bg-[var(--surface)]">
      <div className="flex items-center gap-1.5 border-b border-[var(--border-subtle)] p-2.5">
        <div className="min-w-0 flex-1">
          <SearchField
            label="搜索文档"
            value={search}
            onValueChange={setSearch}
            placeholder="搜索标题或标签…"
          />
        </div>
        <Button
          variant="secondary"
          size="sm"
          iconOnly
          onClick={() => setCreateOpen(true)}
          aria-label="新建文档"
        >
          <Plus className="h-4 w-4" />
        </Button>
      </div>

      <div className="flex-1 overflow-y-auto p-2 pipa-scroll-thin">
        {docsQuery.isLoading ? (
          <div className="p-2">
            <Skeleton lines={6} />
          </div>
        ) : treeNodes.length === 0 ? (
          <div className="p-4 text-center text-xs text-[var(--text-muted)]">
            暂无文档，点击右上角「+」新建。
          </div>
        ) : (
          <TreeView
            aria-label="知识库文档树"
            nodes={treeNodes}
            expandedIds={expandedIds}
            onExpandedChange={setExpandedIds}
            onSelect={(node) => handleSelectUri(node.id)}
          />
        )}
      </div>

      {activeRules.length > 0 ? (
        <div className="border-t border-[var(--border-subtle)] px-3 py-2">
          <button
            type="button"
            onClick={() => {
              setRightOpen(true);
              setRightTab("rules");
            }}
            className="flex w-full cursor-pointer items-center justify-between text-xs text-[var(--text-secondary)] hover:text-[var(--foreground)]"
          >
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              <span>生效审阅口径</span>
            </span>
            <span className="pipa-num">{activeRules.length}</span>
          </button>
        </div>
      ) : null}
    </div>
  );

  const renderRightPanel = () => (
    <div className="flex h-full flex-col bg-[var(--surface)]">
      <Tabs
        value={rightTab}
        onValueChange={(v) => setRightTab(v as "comments" | "history" | "rules")}
        className="flex h-full flex-col"
      >
        <div className="shrink-0 border-b border-[var(--border-subtle)] px-3 pt-2">
          <TabsList>
            <TabsTrigger value="comments">批注 ({openComments.length})</TabsTrigger>
            <TabsTrigger value="history">版本历史</TabsTrigger>
            <TabsTrigger value="rules">口径</TabsTrigger>
          </TabsList>
        </div>

        <div className="flex-1 overflow-y-auto p-3 pipa-scroll-thin">
          <TabsContent value="comments" className="m-0 space-y-3">
            <div className="space-y-2 rounded-xl border border-[var(--border)] bg-[var(--surface-muted)]/50 p-3">
              {commentAnchor ? (
                <div className="border-l-2 border-[var(--accent)] pl-2 text-xs text-[var(--text-secondary)]">
                  “{commentAnchor}”
                </div>
              ) : null}
              <Textarea
                label="新增批注"
                value={commentText}
                onChange={(e) => setCommentText(e.target.value)}
                rows={2}
                placeholder="输入修改意见或审阅反馈…"
              />
              <div className="flex items-center justify-between gap-2">
                <Checkbox
                  label="沉淀为口径规则"
                  checked={proposeRuleOnComment}
                  onCheckedChange={(c) => setProposeRuleOnComment(Boolean(c))}
                />
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!commentText.trim()}
                  loading={addCommentMutation.isPending}
                  onClick={() => addCommentMutation.mutate()}
                >
                  发送批注
                </Button>
              </div>
            </div>

            {openComments.length === 0 ? (
              <p className="py-4 text-center text-xs text-[var(--text-muted)]">
                暂无未解决批注。在编辑器中划选文本即可锚定批注。
              </p>
            ) : (
              <div className="space-y-2.5">
                {openComments.map((c) => (
                  <div
                    key={c.id}
                    className="space-y-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 text-xs"
                  >
                    <div className="border-l-2 border-[var(--accent)] pl-2 text-[var(--text-secondary)]">
                      {c.anchorQuote}
                    </div>
                    <p className="text-sm text-[var(--foreground)]">{c.body}</p>
                    <div className="flex items-center justify-between text-[var(--text-muted)]">
                      <span className="pipa-num">
                        v{c.docRev} · {formatDateTime(c.createdAt)}
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => resolveCommentMutation.mutate(c.id)}
                      >
                        <Check className="h-3.5 w-3.5" />
                        <span>已解决</span>
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </TabsContent>

          <TabsContent value="history" className="m-0 space-y-3">
            {revisionsQuery.isLoading ? (
              <Skeleton lines={4} />
            ) : (revisionsQuery.data ?? []).length === 0 ? (
              <p className="py-4 text-center text-xs text-[var(--text-muted)]">暂无历史版本</p>
            ) : (
              <div className="space-y-2">
                {(revisionsQuery.data ?? []).map((rev) => (
                  <div
                    key={rev.rev}
                    className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 text-xs space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="pipa-mono font-medium text-[var(--foreground)]">
                        v{rev.rev} · #{rev.contentHash.slice(0, 8)}
                      </span>
                      <span className="text-[var(--text-muted)]">{rev.updatedBy}</span>
                    </div>
                    <div className="text-[var(--text-secondary)]">
                      {rev.message || "文档更新"}
                    </div>
                    <div className="flex items-center justify-between pt-1">
                      <span className="pipa-num text-[var(--text-muted)]">
                        {formatDateTime(rev.createdAt)}
                      </span>
                      <div className="flex items-center gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => void handleLoadDiff(rev.rev)}
                        >
                          对比
                        </Button>
                        {docQuery.data && rev.rev !== docQuery.data.rev ? (
                          <ConfirmPopover
                            title={`恢复到版本 v${rev.rev}？`}
                            description="将生成一个新的修订版本，历史版本不会被删除。"
                            confirmLabel="恢复版本"
                            onConfirm={async () => {
                              await rpcCall(
                                "docs.restore",
                                { uri: selectedUri, targetRev: rev.rev },
                                { mutate: true },
                              );
                              await qc.invalidateQueries({ queryKey: qk.docDetail(selectedUri) });
                              await qc.invalidateQueries({ queryKey: qk.docRevisions(selectedUri) });
                            }}
                          >
                            <Button variant="ghost" size="sm">
                              <RotateCcw className="h-3 w-3" />
                              <span>回滚</span>
                            </Button>
                          </ConfirmPopover>
                        ) : null}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {diffLines && diffTargetRev !== null ? (
              <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
                <div className="flex items-center justify-between text-xs font-medium">
                  <span className="pipa-mono">
                    v{diffTargetRev} → v{docQuery.data?.rev}
                  </span>
                  <Button variant="ghost" size="sm" onClick={() => setDiffLines(null)}>
                    关闭
                  </Button>
                </div>
                <div className="max-h-72 overflow-auto rounded-lg border border-[var(--border)] bg-[var(--surface-muted)] p-2 pipa-mono text-xs">
                  {diffLines.map((line, i) => (
                    <div
                      key={i}
                      className={`whitespace-pre-wrap px-1.5 py-0.5 ${
                        line.kind === "added"
                          ? "pipa-diff-added"
                          : line.kind === "removed"
                            ? "pipa-diff-removed"
                            : "text-[var(--text-secondary)]"
                      }`}
                    >
                      {line.kind === "added" ? "+ " : line.kind === "removed" ? "- " : "  "}
                      {line.text}
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </TabsContent>

          <TabsContent value="rules" className="m-0 space-y-2.5">
            {activeRules.length === 0 ? (
              <p className="py-4 text-center text-xs text-[var(--text-muted)]">
                暂无生效中的审阅口径规则。
              </p>
            ) : (
              activeRules.map((rule) => (
                <div
                  key={rule.id}
                  className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 space-y-1 text-xs"
                >
                  <div className="font-medium text-[var(--foreground)]">{rule.title}</div>
                  <div className="text-[var(--text-secondary)]">{rule.ruleText}</div>
                </div>
              ))
            )}
          </TabsContent>
        </div>
      </Tabs>
    </div>
  );

  const entry = docQuery.data;

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden">
      {/* 左侧文档树 */}
      {leftOpen ? (
        <aside className="hidden w-[256px] shrink-0 border-r border-[var(--border)] md:block">
          {renderTreeSidebar()}
        </aside>
      ) : null}

      {/* 中间编辑画布 */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--background)]">
        {/* 文档顶栏（52px） */}
        <div className="flex h-[52px] shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface)] px-3 sm:px-4">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              className="hidden md:inline-flex"
              onClick={() => setLeftOpen((v) => !v)}
              aria-label={leftOpen ? "收起文档树" : "展开文档树"}
            >
              <PanelLeft className="h-4 w-4" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              className="md:hidden"
              onClick={() => setMobileTreeOpen(true)}
              aria-label="打开文档树"
            >
              <PanelLeft className="h-4 w-4" />
            </Button>

            {entry ? (
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <div className="min-w-0 max-w-[260px]">
                  <InlineEdit
                    value={entry.title || entry.uri}
                    label="文档标题"
                    onSave={async (next) => {
                      const trimmed = next.trim();
                      if (!trimmed) throw new Error("标题不能为空");
                      await renameMutation.mutateAsync(trimmed);
                    }}
                  />
                </div>
                <Badge size="sm" tone="neutral">
                  <span className="pipa-mono">
                    {entry.versionToken ?? `v${entry.rev}`}
                  </span>
                </Badge>
                {dirty ? (
                  <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--warning)]" title="有未保存修改" />
                ) : null}
                <div className="hidden lg:inline-flex">
                  <CopyButton value={entry.uri} label="复制 URI" />
                </div>
              </div>
            ) : (
              <span className="text-sm font-medium text-[var(--foreground)]">知识库</span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setRightOpen((v) => !v);
                setRightTab("comments");
              }}
            >
              <MessageSquare className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">
                批注{openComments.length > 0 ? ` (${openComments.length})` : ""}
              </span>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              onClick={() => setRightOpen((v) => !v)}
              aria-label={rightOpen ? "关闭审阅面板" : "打开审阅面板"}
            >
              <PanelRight className="h-4 w-4" />
            </Button>
            {entry ? (
              <SplitButton
                label={saveMutation.isPending ? "保存中…" : "保存"}
                icon={<Save className="h-3.5 w-3.5" />}
                variant="primary"
                disabled={!dirty || saveMutation.isPending}
                onClick={() => saveMutation.mutate(undefined)}
                actions={[
                  {
                    label: "带提交说明保存",
                    disabled: !dirty,
                    onSelect: () => setSaveNoteDialogOpen(true),
                  },
                  {
                    label: "查看版本历史",
                    icon: <History className="h-3.5 w-3.5" />,
                    onSelect: () => {
                      setRightOpen(true);
                      setRightTab("history");
                    },
                  },
                ]}
              />
            ) : null}
          </div>
        </div>

        {/* 编辑滚动区 */}
        <div className="flex-1 overflow-y-auto px-4 py-5 sm:px-8 pipa-scroll-thin">
          <div className="mx-auto max-w-[860px] space-y-3">
            {conflict ? (
              <Alert tone="warning" title="检测到版本冲突（OCC）">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>
                      远端已被 {conflict.updatedBy} 更新至 v{conflict.latestRev}，本地草稿已保留。
                    </span>
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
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
                </div>
              </Alert>
            ) : null}

            {saveError ? (
              <Alert tone="danger" title="保存失败">
                {saveError}
              </Alert>
            ) : null}

            {!selectedUri ? (
              <EmptyState
                icon={<BookOpen className="h-5 w-5" />}
                title="知识库为空"
                description="创建你的第一篇通用 Markdown 文档，支持 YAML Front Matter、GFM 表格与人工锁定段落。"
                action={
                  <Button variant="primary" onClick={() => setCreateOpen(true)}>
                    <Plus className="h-4 w-4" />
                    <span>新建文档</span>
                  </Button>
                }
              />
            ) : docQuery.isLoading ? (
              <div className="space-y-4">
                <Skeleton lines={2} />
                <Skeleton lines={6} />
              </div>
            ) : !entry ? (
              <Alert tone="warning" title="未找到文档">
                {selectedUri}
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

      {/* 右侧审阅与历史面板 */}
      {rightOpen ? (
        <aside className="hidden w-[300px] shrink-0 border-l border-[var(--border)] xl:block">
          {renderRightPanel()}
        </aside>
      ) : null}

      {/* 窄屏右抽屉 */}
      <Drawer open={rightOpen && typeof window !== "undefined" && window.innerWidth < 1280} onOpenChange={(o) => !o && setRightOpen(false)}>
        <DrawerContent title="审阅与历史" side="right" className="p-0">
          {renderRightPanel()}
        </DrawerContent>
      </Drawer>

      {/* 移动端文档树抽屉 */}
      <Drawer open={mobileTreeOpen} onOpenChange={setMobileTreeOpen}>
        <DrawerContent title="文档树" side="left" className="p-0">
          {renderTreeSidebar()}
        </DrawerContent>
      </Drawer>

      {/* 新建文档弹窗 */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent title="新建文档" description="文档支持完整 GFM 表格、YAML Front Matter 与版本历史。">
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              createDocMutation.mutate();
            }}
          >
            {createError ? (
              <Alert tone="danger" title="创建失败">
                {createError}
              </Alert>
            ) : null}
            <FormField label="文档标题" required>
              <Input
                label=""
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="例如：架构决策记录"
                autoFocus
              />
            </FormField>
            <FormField label="自定义 URI" optional hint="留空将根据标题自动生成 bb:// 路径">
              <Input
                label=""
                value={newUri}
                onChange={(e) => setNewUri(e.target.value)}
                placeholder="bb://global/adr-001.md"
                className="pipa-mono"
              />
            </FormField>
            {!lockedProjectId ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <FormField label="归属项目" optional>
                  <Select
                    label=""
                    aria-label="归属项目"
                    value={newProjectId || "__global__"}
                    onValueChange={(v) => setNewProjectId(v === "__global__" ? "" : v)}
                    options={[
                      { value: "__global__", label: "全局文档" },
                      ...projects.map((p) => ({ value: p.id, label: p.title })),
                    ]}
                  />
                </FormField>
                <FormField label="文档类型">
                  <Select
                    label=""
                    aria-label="文档类型"
                    value={newKind}
                    onValueChange={(v) => setNewKind(v as DocKind)}
                    options={[
                      { value: "global", label: "通用文档" },
                      { value: "project_doc", label: "项目文档" },
                      { value: "template", label: "模板" },
                    ]}
                  />
                </FormField>
              </div>
            ) : null}
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="secondary" onClick={() => setCreateOpen(false)}>
                取消
              </Button>
              <Button type="submit" variant="primary" loading={createDocMutation.isPending}>
                创建文档
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* 带提交说明保存 */}
      <Dialog open={saveNoteDialogOpen} onOpenChange={setSaveNoteDialogOpen}>
        <DialogContent title="带提交说明保存">
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              saveMutation.mutate(saveNote.trim() || undefined);
            }}
          >
            <FormField label="提交说明" optional>
              <Input
                label=""
                value={saveNote}
                onChange={(e) => setSaveNote(e.target.value)}
                placeholder="例如：补充 API 表格与回滚说明"
                autoFocus
              />
            </FormField>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="secondary"
                onClick={() => setSaveNoteDialogOpen(false)}
              >
                取消
              </Button>
              <Button type="submit" variant="primary" loading={saveMutation.isPending}>
                保存
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
