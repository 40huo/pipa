// 页面 2：知识与档案库（Docs，默认主视图）
// 左侧目录树（全局知识与口径 / 项目空间 / 按 report_cadences 动态分组周期汇报 + 中文混合检索）
// 中间大屏（TipTap 块编辑 + 划词锚定批注 + 报告锁版栏）
// 右侧审阅与溯源（划词批注线程 / task_runs 来源证据与锁版快照反查 / 不可变版本历史与逐行 Diff 回滚）
import type {
  BbEntry,
  BbEntrySummary,
  BbRevision,
  BbSearchHit,
  DocComment,
  DocDiffLine,
  Project,
  ReportCadence,
  ReportRecord,
  ReviewRule,
  TaskRun,
} from "@pipa/protocol";
import {
  AlertCircle,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  FilePlus2,
  FileText,
  FolderKanban,
  GitCompare,
  History,
  Lock,
  MessageSquare,
  PanelLeft,
  PanelRight,
  RotateCcw,
  Save,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { TipTapDocEditor } from "../components/TipTapDocEditor.tsx";
import { rpcCall } from "../lib/rpc.ts";

interface DocsPageProps {
  selectedUri: string | null;
  onSelectUri: (uri: string) => void;
  onDataChanged: () => void;
}

type RightTab = "comments" | "evidence" | "history";

export function DocsPage({ selectedUri, onSelectUri, onDataChanged }: DocsPageProps) {
  const [docs, setDocs] = useState<BbEntrySummary[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [cadences, setCadences] = useState<ReportCadence[]>([]);
  const [reports, setReports] = useState<ReportRecord[]>([]);
  const [activeRules, setActiveRules] = useState<ReviewRule[]>([]);

  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<BbSearchHit[] | null>(null);

  const [currentDoc, setCurrentDoc] = useState<BbEntry | null>(null);
  const [draftBody, setDraftBody] = useState("");
  const [saveMessage, setSaveMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [conflictInfo, setConflictInfo] = useState<{
    prevRev: number;
    latestRev: number;
    currentVersion?: string;
    updatedBy?: string;
  } | null>(null);

  const [rightTab, setRightTab] = useState<RightTab>("comments");
  const [comments, setComments] = useState<DocComment[]>([]);
  const [revisions, setRevisions] = useState<BbRevision[]>([]);
  const [diffLines, setDiffLines] = useState<{ fromRev: number; toRev: number; lines: DocDiffLine[] } | null>(null);
  const [docReport, setDocReport] = useState<ReportRecord | null>(null);
  const [evidenceRuns, setEvidenceRuns] = useState<TaskRun[]>([]);

  // 划词批注输入状态
  const [pendingAnchor, setPendingAnchor] = useState<{ quote: string; context: string } | null>(null);
  const [commentInput, setCommentInput] = useState("");
  const [promoteRuleTitle, setPromoteRuleTitle] = useState("");
  const [alsoProposeRule, setAlsoProposeRule] = useState(false);

  // 新建文档弹层
  const [showNewDoc, setShowNewDoc] = useState(false);
  const [newDocUri, setNewDocUri] = useState("bb://knowledge/note.md");
  const [newDocTitle, setNewDocTitle] = useState("");

  // 移动端左右抽屉显隐
  const [showLeftMobile, setShowLeftMobile] = useState(false);
  const [showRightMobile, setShowRightMobile] = useState(false);

  const loadTree = useCallback(async () => {
    const [docList, projList, cadList, repList, ruleList] = await Promise.all([
      rpcCall<BbEntrySummary[]>("bb.list", { limit: 300 }),
      rpcCall<Project[]>("projects.list"),
      rpcCall<ReportCadence[]>("cadences.list"),
      rpcCall<ReportRecord[]>("reports.list"),
      rpcCall<ReviewRule[]>("rules.list", { status: "active" }),
    ]);
    setDocs(docList);
    setProjects(projList);
    setCadences(cadList);
    setReports(repList);
    setActiveRules(ruleList);
    if (!selectedUri && docList.length > 0) {
      onSelectUri(docList[0]!.uri);
    }
  }, [selectedUri, onSelectUri]);

  const loadDocDetail = useCallback(async (uri: string) => {
    setDiffLines(null);
    setStatusNotice(null);
    setConflictInfo(null);
    const [readRes, commentList, revList, rep] = await Promise.all([
      rpcCall<{ entry: BbEntry; backlinks: string[] } | null>("bb.get", { uri }),
      rpcCall<DocComment[]>("docs.comments.list", { uri }),
      rpcCall<BbRevision[]>("docs.revisions", { uri }),
      rpcCall<ReportRecord | null>("reports.get", { docUri: uri }),
    ]);
    if (readRes) {
      setCurrentDoc(readRes.entry);
      setDraftBody(readRes.entry.body);
    } else {
      setCurrentDoc(null);
      setDraftBody("");
    }
    setComments(commentList);
    setRevisions(revList);
    setDocReport(rep);

    if (rep && rep.sourceRunIds.length > 0) {
      const allRuns = await rpcCall<TaskRun[]>("task_runs.list", { limit: 500 });
      const wanted = new Set(rep.sourceRunIds);
      setEvidenceRuns(allRuns.filter((r) => wanted.has(r.id)));
    } else if (readRes?.entry.projectId) {
      const projRuns = await rpcCall<TaskRun[]>("task_runs.list", {
        projectId: readRes.entry.projectId,
        limit: 50,
      });
      setEvidenceRuns(projRuns);
    } else {
      setEvidenceRuns([]);
    }
  }, []);

  useEffect(() => {
    void loadTree();
  }, [loadTree]);

  useEffect(() => {
    if (selectedUri) {
      void loadDocDetail(selectedUri);
    }
  }, [selectedUri, loadDocDetail]);

  // 中文全文 + 子串混合检索
  useEffect(() => {
    const q = searchQuery.trim();
    if (!q) {
      setSearchHits(null);
      return;
    }
    const timer = window.setTimeout(() => {
      void rpcCall<BbSearchHit[]>("bb.search", { query: q, limit: 20 })
        .then(setSearchHits)
        .catch(() => setSearchHits([]));
    }, 180);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  const dirty = Boolean(currentDoc && draftBody !== currentDoc.body);

  const handleSave = async () => {
    if (!currentDoc) return;
    setSaving(true);
    setStatusNotice(null);
    setConflictInfo(null);
    try {
      const res = await rpcCall<{
        ok: boolean;
        conflict?: boolean;
        latestRev?: number;
        currentVersion?: string;
        updatedBy?: string;
      }>(
        "bb.put",
        {
          uri: currentDoc.uri,
          title: currentDoc.title,
          body: draftBody,
          tags: currentDoc.tags,
          expectedRev: currentDoc.rev,
          ifVersion: currentDoc.versionToken,
          projectId: currentDoc.projectId,
          docKind: currentDoc.docKind,
          message: saveMessage.trim() || "文档编辑保存",
          updatedBy: "human",
        },
        { mutate: true },
      );
      if (!res.ok) {
        const latestRev = res.latestRev ?? currentDoc.rev;
        setConflictInfo({
          prevRev: currentDoc.rev,
          latestRev,
          currentVersion: res.currentVersion,
          updatedBy: res.updatedBy,
        });
        setStatusNotice(
          `保存冲突：远端已更新至 ${res.currentVersion ?? `v${latestRev}`}${res.updatedBy ? `（by ${res.updatedBy}）` : ""}，请刷新查看最新 Diff 后合并。`,
        );
        return;
      }
      setSaveMessage("");
      setStatusNotice("已保存并写入不可变 SHA-256 历史版本");
      await Promise.all([loadDocDetail(currentDoc.uri), loadTree()]);
      onDataChanged();
    } catch (err) {
      setStatusNotice(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleConflictRefreshAndDiff = async () => {
    if (!currentDoc || !conflictInfo) return;
    const { prevRev, latestRev } = conflictInfo;
    const uri = currentDoc.uri;
    await Promise.all([loadDocDetail(uri), loadTree()]);
    setRightTab("history");
    setShowRightMobile(true);
    const fromRev = Math.min(prevRev, latestRev);
    const toRev = Math.max(prevRev, latestRev);
    if (fromRev < toRev) {
      try {
        const diff = await rpcCall<{ fromRev: number; toRev: number; lines: DocDiffLine[] }>(
          "docs.diff",
          { uri, fromRev, toRev },
        );
        setDiffLines(diff);
      } catch {
        // Diff 拉取失败不阻断已刷新后的最新正文阅读
      }
    }
  };

  const handleCreateDoc = async () => {
    const uri = newDocUri.trim().startsWith("bb://")
      ? newDocUri.trim()
      : `bb://knowledge/${newDocUri.trim()}`;
    const title = newDocTitle.trim() || uri.split("/").pop()?.replace(/\.md$/, "") || "新文档";
    await rpcCall(
      "bb.put",
      {
        uri,
        title,
        body: `# ${title}\n\n在此开始编写…\n`,
        updatedBy: "human",
        message: "新建文档",
      },
      { mutate: true },
    );
    setShowNewDoc(false);
    setNewDocTitle("");
    await loadTree();
    onSelectUri(uri);
  };

  const handleAddComment = async () => {
    if (!currentDoc || !commentInput.trim()) return;
    const created = await rpcCall<DocComment>(
      "docs.comments.add",
      {
        uri: currentDoc.uri,
        docRev: currentDoc.rev,
        anchorQuote: pendingAnchor?.quote || currentDoc.title,
        anchorContext: pendingAnchor?.context || "",
        body: commentInput.trim(),
        author: "human",
      },
      { mutate: true },
    );

    if (alsoProposeRule) {
      await rpcCall(
        "rules.propose",
        {
          scope: currentDoc.projectId ? `project:${currentDoc.projectId}` : "global",
          title: promoteRuleTitle.trim() || `口径纠偏：${(pendingAnchor?.quote || "").slice(0, 20)}`,
          ruleText: commentInput.trim(),
          triggerPattern: pendingAnchor?.quote?.slice(0, 40) || promoteRuleTitle.trim(),
          evidenceCommentId: created.id,
          createdBy: "human",
        },
        { mutate: true },
      );
      setStatusNotice("已添加划词批注，并在「今日待决」生成长期口径提议卡");
    }

    setCommentInput("");
    setPendingAnchor(null);
    setAlsoProposeRule(false);
    setPromoteRuleTitle("");
    await loadDocDetail(currentDoc.uri);
    onDataChanged();
  };

  const handleReportAction = async (
    action: "audit" | "submitReview" | "requestRevision" | "approve",
  ) => {
    if (!docReport || !currentDoc) return;
    try {
      if (action === "audit") {
        await rpcCall("reports.audit", { reportId: docReport.id });
        setStatusNotice("0-Token 漏档与结构核对已完成");
      } else if (action === "submitReview") {
        await rpcCall("reports.submitReview", { reportId: docReport.id }, { mutate: true });
        setStatusNotice("已提交审阅并推送 IM 提醒");
      } else if (action === "requestRevision") {
        await rpcCall("reports.requestRevision", { reportId: docReport.id }, { mutate: true });
        setStatusNotice("已退回修订，保留划词批注供 Bot 逐条修改");
      } else if (action === "approve") {
        if (dirty) {
          setStatusNotice("请先保存当前正文修改后再确认锁版");
          return;
        }
        await rpcCall(
          "reports.approve",
          { reportId: docReport.id, expectedRev: currentDoc.rev },
          { mutate: true },
        );
        setStatusNotice(`已人工确认锁版 v${currentDoc.rev}（不可变定稿快照）`);
      }
      await Promise.all([loadDocDetail(currentDoc.uri), loadTree()]);
      onDataChanged();
    } catch (err) {
      setStatusNotice(`操作失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleInspectDiff = async (rev: BbRevision) => {
    if (!currentDoc) return;
    const fromRev = Math.min(rev.rev, currentDoc.rev);
    const toRev = Math.max(rev.rev, currentDoc.rev);
    if (fromRev === toRev && rev.rev > 1) {
      const diff = await rpcCall<{ fromRev: number; toRev: number; lines: DocDiffLine[] }>(
        "docs.diff",
        { uri: currentDoc.uri, fromRev: rev.rev - 1, toRev: rev.rev },
      );
      setDiffLines(diff);
      return;
    }
    const diff = await rpcCall<{ fromRev: number; toRev: number; lines: DocDiffLine[] }>(
      "docs.diff",
      { uri: currentDoc.uri, fromRev, toRev },
    );
    setDiffLines(diff);
  };

  const handleRestore = async (targetRev: number) => {
    if (!currentDoc) return;
    await rpcCall("docs.restore", { uri: currentDoc.uri, targetRev }, { mutate: true });
    setStatusNotice(`已生成新版本并恢复至 v${targetRev} 内容`);
    await loadDocDetail(currentDoc.uri);
  };

  // 目录树分组
  const treeGroups = useMemo(() => {
    const reportUriSet = new Set(reports.map((r) => r.docUri));
    const globalDocs = docs.filter(
      (d) => !d.projectId && !reportUriSet.has(d.uri) && d.docKind !== "report",
    );
    const projectBuckets = projects.map((p) => ({
      project: p,
      docs: docs.filter(
        (d) =>
          (d.projectId === p.id ||
            d.uri === p.charterUri ||
            d.uri.startsWith(`bb://projects/${p.slug}/`)) &&
          !reportUriSet.has(d.uri),
      ),
    }));
    const cadenceBuckets = cadences.map((c) => ({
      cadence: c,
      items: reports.filter((r) => r.cadenceId === c.id),
    }));
    return { globalDocs, projectBuckets, cadenceBuckets };
  }, [docs, projects, cadences, reports]);

  const openCommentCount = comments.filter((c) => c.status === "open" && !c.parentId).length;

  const LeftSidebarContent = (
    <div className="flex h-full flex-col bg-stone-50/80">
      <div className="border-b border-stone-200 p-3">
        <div className="flex items-center gap-1.5">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-stone-400" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="检索中文子串 / 标题 / 标签…"
              className="w-full rounded-lg border border-stone-200 bg-white py-1.5 pr-2.5 pl-8 text-xs text-stone-800 placeholder:text-stone-400 focus:border-amber-500 focus:outline-none"
            />
          </div>
          <button
            type="button"
            title="新建文档"
            onClick={() => setShowNewDoc(true)}
            className="rounded-lg border border-stone-200 bg-white p-1.5 text-stone-600 hover:bg-stone-100 hover:text-stone-900"
          >
            <FilePlus2 className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="flex-1 space-y-5 overflow-y-auto p-3 text-xs">
        {searchHits !== null ? (
          <div>
            <div className="mb-2 font-semibold text-stone-500">
              混合检索结果（{searchHits.length}）
            </div>
            {searchHits.length === 0 ? (
              <p className="text-stone-400">未找到匹配文档</p>
            ) : (
              <div className="space-y-1.5">
                {searchHits.map((hit) => (
                  <button
                    key={hit.uri}
                    type="button"
                    onClick={() => {
                      onSelectUri(hit.uri);
                      setShowLeftMobile(false);
                    }}
                    className={`w-full rounded-lg border p-2 text-left transition-colors ${
                      selectedUri === hit.uri
                        ? "border-amber-300 bg-amber-50"
                        : "border-stone-200 bg-white hover:bg-stone-50"
                    }`}
                  >
                    <div className="font-medium text-stone-900">{hit.title}</div>
                    <div className="mt-0.5 line-clamp-2 text-[11px] text-stone-500">
                      {hit.snippet}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <>
            {/* 1. 周期汇报（按已配置 report_cadences 动态分组） */}
            <div>
              <div className="mb-1.5 flex items-center gap-1.5 px-1 font-semibold tracking-wide text-stone-500 uppercase">
                <BookOpen className="h-3.5 w-3.5 text-amber-600" />
                周期汇报
              </div>
              <div className="space-y-2.5">
                {treeGroups.cadenceBuckets.map(({ cadence, items }) => (
                  <div key={cadence.id}>
                    <div className="flex items-center justify-between px-1.5 py-0.5 text-[11px] font-medium text-stone-500">
                      <span>{cadence.name}</span>
                      <span>{items.length}</span>
                    </div>
                    {items.length === 0 ? (
                      <div className="px-2 py-1 text-[11px] text-stone-400">暂无期数</div>
                    ) : (
                      <div className="mt-0.5 space-y-0.5">
                        {items.map((rep) => (
                          <button
                            key={rep.id}
                            type="button"
                            onClick={() => {
                              onSelectUri(rep.docUri);
                              setShowLeftMobile(false);
                            }}
                            className={`flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left transition-colors ${
                              selectedUri === rep.docUri
                                ? "bg-amber-100/80 font-medium text-amber-950"
                                : "text-stone-700 hover:bg-stone-200/60"
                            }`}
                          >
                            <span className="truncate">{rep.periodKey}</span>
                            <span
                              className={`ml-1 shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                rep.status === "approved"
                                  ? "bg-emerald-100 text-emerald-800"
                                  : rep.status === "in_review"
                                    ? "bg-amber-200/80 text-amber-900"
                                    : "bg-stone-200 text-stone-600"
                              }`}
                            >
                              {rep.status === "approved"
                                ? `锁版 v${rep.approvedRev}`
                                : rep.status === "in_review"
                                  ? "待审"
                                  : "草稿"}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>

            {/* 2. 项目空间 */}
            <div>
              <div className="mb-1.5 flex items-center gap-1.5 px-1 font-semibold tracking-wide text-stone-500 uppercase">
                <FolderKanban className="h-3.5 w-3.5 text-stone-600" />
                项目空间
              </div>
              <div className="space-y-2.5">
                {treeGroups.projectBuckets.map(({ project, docs: pDocs }) => (
                  <div key={project.id}>
                    <div className="flex items-center justify-between px-1.5 py-0.5 text-[11px] font-medium text-stone-600">
                      <span className="truncate">{project.title}</span>
                      <span className="font-mono text-[10px] text-stone-400">
                        v{project.goalRevision}
                      </span>
                    </div>
                    <div className="mt-0.5 space-y-0.5">
                      {pDocs.map((d) => (
                        <button
                          key={d.uri}
                          type="button"
                          title={
                            d.frontmatter?.description
                              ? `${d.frontmatter.name ? `${d.frontmatter.name} · ` : ""}${d.frontmatter.description}`
                              : d.title
                          }
                          onClick={() => {
                            onSelectUri(d.uri);
                            setShowLeftMobile(false);
                          }}
                          className={`flex w-full items-start gap-1.5 rounded-md px-2 py-1.5 text-left transition-colors ${
                            selectedUri === d.uri
                              ? "bg-amber-100/80 font-medium text-amber-950"
                              : "text-stone-700 hover:bg-stone-200/60"
                          }`}
                        >
                          <FileText className="mt-0.5 h-3.5 w-3.5 shrink-0 text-stone-400" />
                          <div className="min-w-0 flex-1">
                            <div className="truncate">{d.title}</div>
                            {d.frontmatter?.description && (
                              <div className="mt-0.5 truncate text-[10px] font-normal text-stone-400">
                                {d.frontmatter.description}
                              </div>
                            )}
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* 3. 全局知识与生效口径 */}
            <div>
              <div className="mb-1.5 flex items-center gap-1.5 px-1 font-semibold tracking-wide text-stone-500 uppercase">
                <Sparkles className="h-3.5 w-3.5 text-indigo-600" />
                全局知识与口径
              </div>
              <div className="space-y-0.5">
                {treeGroups.globalDocs.map((d) => (
                  <button
                    key={d.uri}
                    type="button"
                    title={
                      d.frontmatter?.description
                        ? `${d.frontmatter.name ? `${d.frontmatter.name} · ` : ""}${d.frontmatter.description}`
                        : d.title
                    }
                    onClick={() => {
                      onSelectUri(d.uri);
                      setShowLeftMobile(false);
                    }}
                    className={`flex w-full items-start gap-1.5 rounded-md px-2 py-1.5 text-left transition-colors ${
                      selectedUri === d.uri
                        ? "bg-amber-100/80 font-medium text-amber-950"
                        : "text-stone-700 hover:bg-stone-200/60"
                    }`}
                  >
                    <FileText className="mt-0.5 h-3.5 w-3.5 shrink-0 text-stone-400" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate">{d.title}</div>
                      {d.frontmatter?.description && (
                        <div className="mt-0.5 truncate text-[10px] font-normal text-stone-400">
                          {d.frontmatter.description}
                        </div>
                      )}
                    </div>
                  </button>
                ))}
              </div>
              {activeRules.length > 0 && (
                <div className="mt-2 rounded-lg border border-indigo-100 bg-indigo-50/50 p-2">
                  <div className="text-[11px] font-medium text-indigo-900">
                    生效长期口径（{activeRules.length}）
                  </div>
                  <ul className="mt-1 space-y-1 text-[11px] text-indigo-800/80">
                    {activeRules.slice(0, 4).map((r) => (
                      <li key={r.id} className="truncate">
                        • {r.title}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );

  const RightSidebarContent = (
    <div className="flex h-full flex-col bg-stone-50/70">
      <div className="flex border-b border-stone-200 bg-white text-xs font-medium">
        <button
          type="button"
          onClick={() => setRightTab("comments")}
          className={`flex flex-1 items-center justify-center gap-1 border-b-2 py-2.5 ${
            rightTab === "comments"
              ? "border-amber-600 text-amber-900"
              : "border-transparent text-stone-500 hover:text-stone-800"
          }`}
        >
          <MessageSquare className="h-3.5 w-3.5" />
          批注
          {openCommentCount > 0 && (
            <span className="rounded-full bg-amber-100 px-1.5 text-[10px] text-amber-800">
              {openCommentCount}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={() => setRightTab("evidence")}
          className={`flex flex-1 items-center justify-center gap-1 border-b-2 py-2.5 ${
            rightTab === "evidence"
              ? "border-amber-600 text-amber-900"
              : "border-transparent text-stone-500 hover:text-stone-800"
          }`}
        >
          <ShieldCheck className="h-3.5 w-3.5" />
          证据
        </button>
        <button
          type="button"
          onClick={() => setRightTab("history")}
          className={`flex flex-1 items-center justify-center gap-1 border-b-2 py-2.5 ${
            rightTab === "history"
              ? "border-amber-600 text-amber-900"
              : "border-transparent text-stone-500 hover:text-stone-800"
          }`}
        >
          <History className="h-3.5 w-3.5" />
          版本
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-3 text-xs">
        {rightTab === "comments" && (
          <div className="space-y-3">
            {/* 新增划词批注框 */}
            <div className="rounded-xl border border-stone-200 bg-white p-3">
              {pendingAnchor ? (
                <div className="mb-2 rounded-md border-l-2 border-amber-500 bg-amber-50 px-2 py-1 text-[11px] text-amber-950">
                  “{pendingAnchor.quote}”
                </div>
              ) : (
                <div className="mb-1.5 text-[11px] text-stone-400">
                  在正文划选文字可自动锚定原文，也可直接发表整篇批注
                </div>
              )}
              <textarea
                rows={2}
                value={commentInput}
                onChange={(e) => setCommentInput(e.target.value)}
                placeholder="输入审阅批注或口径纠偏意见…"
                className="w-full rounded-lg border border-stone-200 p-2 text-xs focus:border-amber-500 focus:outline-none"
              />
              <label className="mt-2 flex items-center gap-1.5 text-[11px] text-stone-600">
                <input
                  type="checkbox"
                  checked={alsoProposeRule}
                  onChange={(e) => setAlsoProposeRule(e.target.checked)}
                />
                同时生成长期口径规则提议卡
              </label>
              {alsoProposeRule && (
                <input
                  type="text"
                  value={promoteRuleTitle}
                  onChange={(e) => setPromoteRuleTitle(e.target.value)}
                  placeholder="规则标题（如：灰度期严禁写已上线）"
                  className="mt-1.5 w-full rounded border border-stone-200 px-2 py-1 text-[11px]"
                />
              )}
              <div className="mt-2 flex justify-end">
                <button
                  type="button"
                  disabled={!currentDoc || !commentInput.trim()}
                  onClick={() => void handleAddComment()}
                  className="inline-flex items-center gap-1 rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-stone-800 disabled:opacity-40"
                >
                  <Send className="h-3 w-3" />
                  发布批注
                </button>
              </div>
            </div>

            {/* 已有评论线程 */}
            {comments.length === 0 ? (
              <p className="py-6 text-center text-stone-400">暂无划词批注</p>
            ) : (
              comments.map((c) => (
                <div
                  key={c.id}
                  className={`rounded-xl border p-3 ${
                    c.status === "resolved"
                      ? "border-stone-200 bg-stone-100/60 opacity-70"
                      : "border-stone-200 bg-white"
                  }`}
                >
                  {c.anchorQuote && (
                    <div className="mb-1.5 rounded border-l-2 border-amber-400 bg-amber-50/70 px-2 py-1 text-[11px] text-stone-700">
                      “{c.anchorQuote}”
                    </div>
                  )}
                  <p className="whitespace-pre-wrap text-stone-800">{c.body}</p>
                  <div className="mt-2 flex items-center justify-between text-[11px] text-stone-400">
                    <span>
                      {c.author} · v{c.docRev}
                    </span>
                    {c.status === "open" ? (
                      <button
                        type="button"
                        onClick={() =>
                          void rpcCall("docs.comments.resolve", { id: c.id }, { mutate: true }).then(
                            () => currentDoc && loadDocDetail(currentDoc.uri),
                          )
                        }
                        className="inline-flex items-center gap-0.5 text-emerald-700 hover:underline"
                      >
                        <Check className="h-3 w-3" />
                        标记解决
                      </button>
                    ) : (
                      <span className="text-emerald-700">已解决</span>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {rightTab === "evidence" && (
          <div className="space-y-3">
            {/* 0-Token 漏档核对结果 */}
            {docReport?.auditResult && (
              <div
                className={`rounded-xl border p-3 ${
                  docReport.auditResult.clean
                    ? "border-emerald-200 bg-emerald-50/60"
                    : "border-amber-200 bg-amber-50/60"
                }`}
              >
                <div className="font-semibold text-stone-800">
                  0-Token 对账：
                  {docReport.auditResult.clean
                    ? "齐全无漏档"
                    : `发现 ${docReport.auditResult.gaps.length} 项提醒`}
                </div>
                <div className="mt-1 text-[11px] text-stone-600">
                  总执行 {docReport.auditResult.totalRunsInPeriod} 次 · 去重成果{" "}
                  {docReport.auditResult.uniqueTaskOutcomes} 项
                </div>
                {docReport.auditResult.gaps.length > 0 && (
                  <ul className="mt-1.5 space-y-1 text-[11px] text-amber-900">
                    {docReport.auditResult.gaps.map((g, idx) => (
                      <li key={idx}>• {g.message}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {/* 上级汇报引用的已锁版下级快照 */}
            {docReport && docReport.sourceReportRefs.length > 0 && (
              <div className="space-y-1.5">
                <div className="font-semibold text-stone-600">已消费的锁版下级定稿快照</div>
                {docReport.sourceReportRefs.map((ref) => (
                  <button
                    key={ref.reportId}
                    type="button"
                    onClick={() => onSelectUri(ref.docUri)}
                    className="flex w-full items-center justify-between rounded-lg border border-emerald-200 bg-white p-2.5 text-left hover:bg-emerald-50/40"
                  >
                    <div>
                      <div className="font-medium text-stone-900">{ref.periodKey}</div>
                      <div className="font-mono text-[10px] text-stone-500">
                        v{ref.approvedRev} · #{ref.approvedSha256.slice(0, 10)}
                      </div>
                    </div>
                    <ChevronRight className="h-4 w-4 text-stone-400" />
                  </button>
                ))}
              </div>
            )}

            {/* 关联 TaskRun 执行留档 */}
            <div className="space-y-1.5">
              <div className="font-semibold text-stone-600">
                溯源 TaskRun 执行留档（{evidenceRuns.length}）
              </div>
              {evidenceRuns.length === 0 ? (
                <p className="py-4 text-center text-stone-400">暂无关联执行留档</p>
              ) : (
                evidenceRuns.map((run) => (
                  <div key={run.id} className="rounded-lg border border-stone-200 bg-white p-2.5">
                    <div className="flex items-center justify-between">
                      <span className="font-mono text-[10px] text-stone-500">{run.id.slice(0, 12)}</span>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                          run.status === "done"
                            ? "bg-emerald-100 text-emerald-800"
                            : "bg-stone-200 text-stone-700"
                        }`}
                      >
                        {run.status}
                      </span>
                    </div>
                    <p className="mt-1 text-stone-800">{run.summary || run.requestText}</p>
                    <div className="mt-1 text-[10px] text-stone-400">
                      发生日：{new Date(run.outcomeAt).toISOString().slice(0, 10)} · task=
                      {run.taskId.slice(0, 8)}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {rightTab === "history" && (
          <div className="space-y-2.5">
            {diffLines && (
              <div className="rounded-xl border border-stone-200 bg-white p-2.5">
                <div className="mb-1.5 flex items-center justify-between font-medium text-stone-700">
                  <span>
                    Diff: v{diffLines.fromRev} → v{diffLines.toRev}
                  </span>
                  <button
                    type="button"
                    onClick={() => setDiffLines(null)}
                    className="text-[11px] text-stone-400 hover:text-stone-700"
                  >
                    关闭
                  </button>
                </div>
                <div className="max-h-56 overflow-auto rounded bg-stone-950 p-2 font-mono text-[11px]">
                  {diffLines.lines.map((l, idx) => (
                    <div
                      key={idx}
                      className={
                        l.kind === "added"
                          ? "bg-emerald-950/80 text-emerald-300"
                          : l.kind === "removed"
                            ? "bg-rose-950/80 text-rose-300"
                            : "text-stone-400"
                      }
                    >
                      {l.kind === "added" ? "+ " : l.kind === "removed" ? "- " : "  "}
                      {l.text}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {revisions.map((rev) => (
              <div
                key={rev.rev}
                className="rounded-xl border border-stone-200 bg-white p-2.5"
              >
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-stone-900">
                    v{rev.rev}
                    {docReport?.approvedRev === rev.rev && (
                      <span className="ml-1.5 rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] text-emerald-800">
                        锁版定稿
                      </span>
                    )}
                  </span>
                  <span className="font-mono text-[10px] text-stone-400">
                    #{(rev.contentHash || "").slice(0, 8)}
                  </span>
                </div>
                {rev.message && <p className="mt-1 text-stone-600">{rev.message}</p>}
                <div className="mt-1 flex items-center justify-between text-[10px] text-stone-400">
                  <span>
                    {rev.updatedBy} · {new Date(rev.createdAt).toLocaleString()}
                  </span>
                </div>
                <div className="mt-2 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleInspectDiff(rev)}
                    className="inline-flex items-center gap-1 rounded border border-stone-200 px-2 py-0.5 text-[11px] text-stone-700 hover:bg-stone-50"
                  >
                    <GitCompare className="h-3 w-3" />
                    对比 Diff
                  </button>
                  {currentDoc && rev.rev !== currentDoc.rev && (
                    <button
                      type="button"
                      onClick={() => void handleRestore(rev.rev)}
                      className="inline-flex items-center gap-1 rounded border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] text-amber-900 hover:bg-amber-100"
                    >
                      <RotateCcw className="h-3 w-3" />
                      恢复此版本
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div className="flex h-[calc(100vh-3.5rem)] overflow-hidden bg-white">
      {/* 桌面端左侧目录树 */}
      <aside className="hidden w-68 shrink-0 border-r border-stone-200 lg:block">
        {LeftSidebarContent}
      </aside>

      {/* 移动端左侧抽屉 */}
      {showLeftMobile && (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div className="w-72 bg-white shadow-xl">{LeftSidebarContent}</div>
          <button
            type="button"
            className="flex-1 bg-black/30"
            onClick={() => setShowLeftMobile(false)}
          />
        </div>
      )}

      {/* 中间大屏文档区 */}
      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* 文档顶栏 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 bg-white px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setShowLeftMobile(true)}
              className="rounded-md border border-stone-200 p-1.5 text-stone-600 lg:hidden"
            >
              <PanelLeft className="h-4 w-4" />
            </button>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="truncate text-sm font-semibold text-stone-900">
                  {currentDoc?.title ?? "请选择左侧文档"}
                </h2>
                {currentDoc && (
                  <span className="shrink-0 rounded bg-stone-100 px-1.5 py-0.5 font-mono text-[11px] text-stone-500">
                    {currentDoc.versionToken ?? `v${currentDoc.rev} · #${currentDoc.contentHash.slice(0, 8)}`}
                  </span>
                )}
              </div>
              {currentDoc && (
                <div className="truncate font-mono text-[11px] text-stone-400">
                  {currentDoc.uri}
                </div>
              )}
              {currentDoc && (currentDoc.frontmatter?.name || currentDoc.frontmatter?.description) && (
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-stone-500">
                  {currentDoc.frontmatter.name && (
                    <span className="rounded bg-stone-100 px-1.5 py-0.5 font-mono text-[10px] text-stone-600">
                      {currentDoc.frontmatter.name}
                    </span>
                  )}
                  {currentDoc.frontmatter.description && (
                    <span className="truncate" title={currentDoc.frontmatter.description}>
                      {currentDoc.frontmatter.description}
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            {currentDoc && (
              <>
                <input
                  type="text"
                  value={saveMessage}
                  onChange={(e) => setSaveMessage(e.target.value)}
                  placeholder="可选修订说明…"
                  className="hidden w-36 rounded-md border border-stone-200 px-2 py-1 text-xs sm:block"
                />
                <button
                  type="button"
                  disabled={!dirty || saving}
                  onClick={() => void handleSave()}
                  className="inline-flex items-center gap-1 rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-stone-800 disabled:opacity-40"
                >
                  <Save className="h-3.5 w-3.5" />
                  {saving ? "保存中…" : dirty ? "保存版本" : "已保存"}
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => setShowRightMobile(true)}
              className="rounded-md border border-stone-200 p-1.5 text-stone-600 xl:hidden"
            >
              <PanelRight className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* 周期汇报专属审阅锁版条 */}
        {docReport && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200 bg-amber-50/70 px-4 py-2 text-xs">
            <div className="flex items-center gap-2 text-amber-950">
              {docReport.status === "approved" ? (
                <>
                  <Lock className="h-4 w-4 text-emerald-700" />
                  <span className="font-medium text-emerald-900">
                    已人工锁版 v{docReport.approvedRev}（#{docReport.approvedSha256?.slice(0, 10)}）
                  </span>
                </>
              ) : (
                <>
                  <Clock className="h-4 w-4 text-amber-700" />
                  <span className="font-medium">
                    周期汇报 {docReport.periodKey} · 状态：
                    {docReport.status === "in_review" ? "待审阅锁版" : "草稿修订中"}
                  </span>
                </>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleReportAction("audit")}
                className="rounded-md border border-amber-300 bg-white px-2.5 py-1 text-xs font-medium text-amber-900 hover:bg-amber-100"
              >
                0-Token 查漏
              </button>
              {docReport.status === "draft" && (
                <button
                  type="button"
                  onClick={() => void handleReportAction("submitReview")}
                  className="rounded-md bg-amber-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-amber-700"
                >
                  提交审阅
                </button>
              )}
              {docReport.status === "in_review" && (
                <button
                  type="button"
                  onClick={() => void handleReportAction("requestRevision")}
                  className="rounded-md border border-stone-300 bg-white px-2.5 py-1 text-xs font-medium text-stone-700 hover:bg-stone-100"
                >
                  退回补证
                </button>
              )}
              {docReport.status !== "approved" && (
                <button
                  type="button"
                  onClick={() => void handleReportAction("approve")}
                  className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-700"
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  确认锁版
                </button>
              )}
            </div>
          </div>
        )}

        {statusNotice && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 bg-stone-50 px-4 py-1.5 text-xs text-stone-700">
            <div className="flex items-center gap-1.5">
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
              <span>{statusNotice}</span>
            </div>
            {conflictInfo && (
              <button
                type="button"
                onClick={() => void handleConflictRefreshAndDiff()}
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-amber-300 bg-white px-2.5 py-1 text-[11px] font-medium text-amber-900 hover:bg-amber-50"
              >
                <GitCompare className="h-3 w-3" />
                刷新并查看最新 Diff
              </button>
            )}
          </div>
        )}

        {/* TipTap 块编辑器滚动画布 */}
        <div className="flex-1 overflow-y-auto">
          {currentDoc ? (
            <TipTapDocEditor
              docKey={`${currentDoc.uri}@${currentDoc.rev}`}
              markdown={draftBody}
              onChangeMarkdown={setDraftBody}
              onSelectForComment={(quote, context) => {
                setPendingAnchor({ quote, context });
                setRightTab("comments");
                setShowRightMobile(true);
              }}
            />
          ) : (
            <div className="flex h-full items-center justify-center text-sm text-stone-400">
              从左侧选择一篇文档或新建笔记
            </div>
          )}
        </div>
      </main>

      {/* 桌面端右侧审阅/证据/版本栏 */}
      <aside className="hidden w-80 shrink-0 border-l border-stone-200 xl:block">
        {RightSidebarContent}
      </aside>

      {/* 移动端右侧抽屉 */}
      {showRightMobile && (
        <div className="fixed inset-0 z-40 flex justify-end xl:hidden">
          <button
            type="button"
            className="flex-1 bg-black/30"
            onClick={() => setShowRightMobile(false)}
          />
          <div className="w-80 bg-white shadow-xl">{RightSidebarContent}</div>
        </div>
      )}

      {/* 新建文档弹窗 */}
      {showNewDoc && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-xl">
            <h3 className="text-base font-semibold text-stone-900">新建 Markdown 文档</h3>
            <div className="mt-4 space-y-3 text-xs">
              <div>
                <label className="mb-1 block font-medium text-stone-600">文档 URI</label>
                <input
                  type="text"
                  value={newDocUri}
                  onChange={(e) => setNewDocUri(e.target.value)}
                  className="w-full rounded-lg border border-stone-200 px-3 py-2 font-mono text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block font-medium text-stone-600">标题</label>
                <input
                  type="text"
                  value={newDocTitle}
                  onChange={(e) => setNewDocTitle(e.target.value)}
                  placeholder="例如：Q1 架构评审纪要"
                  className="w-full rounded-lg border border-stone-200 px-3 py-2 text-xs"
                />
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowNewDoc(false)}
                className="rounded-lg border border-stone-200 px-3 py-1.5 text-xs text-stone-600"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleCreateDoc()}
                className="rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-medium text-white"
              >
                创建并打开
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
