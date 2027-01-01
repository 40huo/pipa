import { errorMessage } from "@/lib/utils.ts";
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
import { useEffect, useMemo, useState } from "react";
import { useMediaQuery } from "@/hooks/use-media-query.ts";
import { toastManager } from "@/components/ui/toast.tsx";
import { api, qk } from "../../lib/query.ts";
import { rpcCall } from "../../lib/rpc.ts";

export interface DocsPageProps {
  initialUri?: string;
  initialMode?: "edit" | "raw";
  initialPanel?: "comments" | "history" | "rules";
  lockedProjectId?: string;
}

export function useDocs({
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
    onError: (err) => setSaveError(errorMessage(err)),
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
    onError: (err) => setCreateError(errorMessage(err)),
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

  const handleLoadDiff = async (rev: number) => {
    if (!selectedUri || !docQuery.data) return;
    setDiffTargetRev(rev);
    setDiffError(null);
    setDiffLoading(true);
    try {
      const lines = await api.docDiff(selectedUri, rev, docQuery.data.rev);
      setDiffLines(lines);
    } catch (err) {
      setDiffError(errorMessage(err));
      setDiffLines(null);
    } finally {
      setDiffLoading(false);
    }
  };

  const entry = docQuery.data;

  return {
    qc, isXlDesktop, selectedUri, editorMode, setEditorMode, draftBody, setDraftBody, setLoadedRev,
    dirty, setDirty, conflict, setConflict, saveError, setSaveNoteDialogOpen, leftOpen, setLeftOpen,
    rightOpen, setRightOpen, rightTab, setRightTab, mobileTreeOpen, setMobileTreeOpen,
    setCreateOpen, setCommentAnchor, setCommentContext, docQuery, openComments, saveMutation,
    renameMutation, entry,
    tree: {
      lockedProjectId, selectedUri, search, setSearch, setRightOpen, setRightTab, setCreateOpen,
      docsQuery, cadences, reports, activeRules, visibleDocs, globalDocs, projectGroups, reportDocs,
      scratchDocs, handleSelectUri,
    },
    review: {
      qc, selectedUri, rightTab, setRightTab, commentAnchor, commentText, setCommentText,
      proposeRuleOnComment, setProposeRuleOnComment, diffTargetRev, diffLines, setDiffLines,
      diffError, diffLoading, activeRules, docQuery, revisionsQuery, openComments,
      addCommentMutation, resolveCommentMutation, handleLoadDiff,
    },
    dialogs: {
      lockedProjectId, saveNote, setSaveNote, saveNoteDialogOpen, setSaveNoteDialogOpen, createOpen,
      setCreateOpen, newTitle, setNewTitle, newUri, setNewUri, newKind, setNewKind, newProjectId,
      setNewProjectId, createError, projectItems, saveMutation, createDocMutation,
    },
  };
}
