// PiPa v3.3 Web 工作台主壳（基于 UIArc Pro 组件体系与语义令牌）
// 主视觉收敛：全局总管家（常驻）+ 今日待决（Now · 全站唯一强提醒数字徽标）+ 知识与汇报（Docs · 默认）
// 次级入口：任务台账（Tasks · 无红点）· 配置工作台（Studio）；支持 WS presence.context 与 concierge.state 实时协同
import type {
  AgentRole,
  ClientFrame,
  ConciergeStatus,
  LlmConfigSnapshot,
  NowSnapshot,
} from "@pipa/protocol";
import {
  BellDot,
  BookOpen,
  CheckSquare,
  KeyRound,
  SlidersHorizontal,
  Sparkles,
  Wifi,
  WifiOff,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Badge } from "./components/arc/badge/badge.tsx";
import { Button } from "./components/arc/button/button.tsx";
import { Dialog, DialogContent } from "./components/arc/dialog/dialog.tsx";
import { Kbd } from "./components/arc/kbd/kbd.tsx";
import { ArcProvider } from "./components/arc/lib/arc-provider.tsx";
import { ThemeSwitch, type Theme } from "./components/arc/theme-switch/theme-switch.tsx";
import {
  ConciergeDrawer,
  type ConciergeLiveState,
  type ConciergeRuntimeMeta,
  EMPTY_CONCIERGE_LIVE,
  reduceConciergeStream,
} from "./components/ConciergeDrawer.tsx";
import { ONBOARDING_STORAGE_KEY, OnboardingDialog } from "./components/OnboardingDialog.tsx";
import {
  connectDaemonWs,
  getStoredToken,
  RpcError,
  rpcCall,
  setStoredToken,
} from "./lib/rpc.ts";
import { DocsPage } from "./pages/DocsPage.tsx";
import { NowPage } from "./pages/NowPage.tsx";
import { StudioPage } from "./pages/StudioPage.tsx";
import { TasksPage } from "./pages/TasksPage.tsx";

type PageKey = "now" | "docs" | "tasks" | "studio";

const THEME_STORAGE_KEY = "pipa_v3_theme";

export function App() {
  // Document-First：知识与汇报（Docs）保持默认主视图（已批准 docs_keep_board_toggle）
  const [page, setPage] = useState<PageKey>("docs");
  const [selectedDocUri, setSelectedDocUri] = useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [taskProjectFilter, setTaskProjectFilter] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);

  const [snapshot, setSnapshot] = useState<NowSnapshot | null>(null);
  const [roles, setRoles] = useState<AgentRole[]>([]);
  const [loadingSnap, setLoadingSnap] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [documentVisible, setDocumentVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState === "visible",
  );

  // 全局总管家常驻抽屉、实时流与在场/沉默节制状态
  const [conciergeOpen, setConciergeOpen] = useState(false);
  const [conciergeProjectId, setConciergeProjectId] = useState("");
  const [conciergeDraft, setConciergeDraft] = useState("");
  const [conciergeLive, setConciergeLive] = useState<ConciergeLiveState>(EMPTY_CONCIERGE_LIVE);
  const [conciergeMeta, setConciergeMeta] = useState<ConciergeRuntimeMeta | null>(null);
  const [conciergeUnreadNotify, setConciergeUnreadNotify] = useState(false);

  // 主题状态（挂载后读取 localStorage，确保首帧无环境依赖）
  const [theme, setTheme] = useState<Theme>("light");

  // 访问令牌弹层与首次启动引导
  const [authNeeded, setAuthNeeded] = useState(false);
  const [tokenInput, setTokenInput] = useState("");
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const onboardingCheckedRef = useRef(false);

  const wsRef = useRef<{ send: (frame: ClientFrame) => void; close: () => void } | null>(null);
  const conciergeOpenRef = useRef(conciergeOpen);
  const lastPresencePayloadRef = useRef<string>("");

  useEffect(() => {
    conciergeOpenRef.current = conciergeOpen;
    if (conciergeOpen) {
      setConciergeUnreadNotify(false);
    }
  }, [conciergeOpen]);

  useEffect(() => {
    setTokenInput(getStoredToken());
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      const next: Theme =
        saved === "dark" || saved === "light"
          ? saved
          : window.matchMedia("(prefers-color-scheme: dark)").matches
            ? "dark"
            : "light";
      setTheme(next);
      document.documentElement.dataset.theme = next;
    } catch {
      // 忽略存储限制
    }
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibilityChange = () => {
      setDocumentVisible(document.visibilityState === "visible");
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  const handleThemeChange = (next: Theme) => {
    setTheme(next);
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // 忽略存储限制
    }
  };

  const refreshRoles = useCallback(async () => {
    try {
      const list = await rpcCall<AgentRole[]>("roles.list");
      setRoles(list);
    } catch {
      // 鉴权失败交由 refreshSnapshot 统一拉起令牌弹层
    }
  }, []);

  const refreshSnapshot = useCallback(async () => {
    setLoadingSnap(true);
    try {
      const [snap, roleList, cStatus] = await Promise.all([
        rpcCall<NowSnapshot>("now.snapshot"),
        rpcCall<AgentRole[]>("roles.list"),
        rpcCall<ConciergeStatus>("concierge.status").catch(() => null),
      ]);
      setSnapshot(snap);
      setRoles(roleList);
      if (cStatus?.presenceState) {
        setConciergeMeta((prev) => ({
          presenceState: cStatus.presenceState!,
          holdingUpdatesCount:
            cStatus.holdingUpdatesCount ??
            snap.backgroundSummary?.holdingUpdatesCount ??
            prev?.holdingUpdatesCount ??
            0,
          nextWakeHint: cStatus.nextWakeHint ?? prev?.nextWakeHint ?? null,
          lastSilentReason: prev?.lastSilentReason ?? null,
          lastSilentAt: prev?.lastSilentAt ?? null,
          lastSilentUserInitiated: prev?.lastSilentUserInitiated,
        }));
      }
      setAuthNeeded(false);
      setRefreshKey((k) => k + 1);
      if (!onboardingCheckedRef.current) {
        onboardingCheckedRef.current = true;
        try {
          const done = localStorage.getItem(ONBOARDING_STORAGE_KEY);
          if (!done) {
            const llm = await rpcCall<LlmConfigSnapshot>("llm.list");
            if (llm.providers.length === 0) setShowOnboarding(true);
          }
        } catch {
          // 忽略引导状态读取失败，不阻塞主界面
        }
      }
    } catch (err) {
      if (err instanceof RpcError && err.status === 401) {
        setAuthNeeded(true);
        setShowAuthModal(true);
      }
    } finally {
      setLoadingSnap(false);
    }
  }, []);

  useEffect(() => {
    void refreshSnapshot();
  }, [refreshSnapshot]);

  // 单一共享 WS 连接：订阅全局总管家流、沉默/在场状态与领域变更增量
  useEffect(() => {
    if (authNeeded) return;
    const conn = connectDaemonWs({
      onStatus: (connected) => {
        setWsConnected(connected);
        if (connected) {
          lastPresencePayloadRef.current = "";
          conn.send({
            type: "watch.focus",
            projectId: "concierge",
            focusId: "concierge",
          });
        }
      },
      onFrame: (frame) => {
        if (frame.type === "focus.stream") {
          setConciergeLive((prev) => reduceConciergeStream(prev, frame.chunk));
          return;
        }
        if (frame.type === "concierge.state") {
          setConciergeMeta({
            presenceState: frame.presenceState,
            holdingUpdatesCount: frame.holdingUpdatesCount,
            nextWakeHint: frame.nextWakeHint ?? null,
            lastSilentReason: frame.lastSilentReason ?? null,
            lastSilentAt: frame.lastSilentAt ?? null,
            lastSilentUserInitiated: frame.lastSilentUserInitiated,
          });
          setSnapshot((prev) =>
            prev?.backgroundSummary
              ? {
                  ...prev,
                  backgroundSummary: {
                    ...prev.backgroundSummary,
                    holdingUpdatesCount: frame.holdingUpdatesCount,
                  },
                }
              : prev,
          );
          return;
        }
        if (frame.type === "notification") {
          if (!conciergeOpenRef.current && frame.notification.urgency !== "silent") {
            setConciergeUnreadNotify(true);
          }
          void refreshSnapshot();
          return;
        }
        if (
          frame.type === "gate.created" ||
          frame.type === "gate.resolved" ||
          frame.type === "delta.bb"
        ) {
          void refreshSnapshot();
        }
      },
    });
    wsRef.current = conn;
    return () => {
      wsRef.current = null;
      conn.close();
    };
  }, [authNeeded, refreshSnapshot]);

  // 低频上报当前浏览视角与页面可见性（仅在状态变化时发送，不刷高频心跳）
  useEffect(() => {
    if (!wsConnected || !wsRef.current) return;
    const frame: ClientFrame = {
      type: "presence.context",
      activeView: page,
      activeUri: page === "docs" ? selectedDocUri : null,
      activeTaskId: page === "tasks" ? selectedTaskId : null,
      conciergeOpen,
      visible: documentVisible,
      deviceId: "pipa-web-spa",
    };
    const serialized = JSON.stringify(frame);
    if (serialized === lastPresencePayloadRef.current) return;
    lastPresencePayloadRef.current = serialized;
    wsRef.current.send(frame);
  }, [wsConnected, page, selectedDocUri, selectedTaskId, conciergeOpen, documentVisible]);

  // 全站唯一强提醒数字徽标：仅汇聚 Now 真正需要人工行动的待决条目
  const nowBadge =
    (snapshot?.pendingTasks?.length ?? 0) +
    (snapshot?.pendingReports.length ?? 0) +
    (snapshot?.gates.length ?? 0) +
    (snapshot?.proposedRules.length ?? 0) +
    (snapshot?.unknownReceipts.length ?? 0) +
    (snapshot?.auditAlerts.length ?? 0);

  const handleOpenDoc = (uri: string) => {
    setSelectedDocUri(uri);
    setPage("docs");
  };

  const handleOpenTask = (taskId: string) => {
    setSelectedTaskId(taskId);
    setPage("tasks");
  };

  const handleOpenProjectTasks = (projectId?: string) => {
    if (projectId !== undefined) {
      setTaskProjectFilter(projectId);
    }
    setPage("tasks");
  };

  const handleAskConcierge = (opts?: { projectId?: string; draft?: string }) => {
    setConciergeProjectId(opts?.projectId ?? "");
    setConciergeDraft(opts?.draft ?? "");
    setConciergeOpen(true);
  };

  const handleSaveToken = () => {
    setStoredToken(tokenInput);
    setShowAuthModal(false);
    setAuthNeeded(false);
    void refreshSnapshot();
  };

  const primaryNavItems: Array<{
    key: PageKey;
    label: string;
    shortLabel: string;
    icon: typeof BookOpen;
    badge?: number;
  }> = [
    { key: "now", label: "今日待决", shortLabel: "待决", icon: BellDot, badge: nowBadge },
    { key: "docs", label: "知识与汇报", shortLabel: "文档", icon: BookOpen },
  ];

  // 次级入口取消数字徽标，弱化存在感但不损闭环
  const secondaryNavItems: Array<{
    key: PageKey;
    label: string;
    shortLabel: string;
    icon: typeof BookOpen;
  }> = [
    { key: "tasks", label: "任务", shortLabel: "任务", icon: CheckSquare },
    { key: "studio", label: "工作台", shortLabel: "工作台", icon: SlidersHorizontal },
  ];

  const mobileNavItems: Array<{
    key: PageKey;
    shortLabel: string;
    icon: typeof BookOpen;
    badge?: number;
  }> = [
    ...primaryNavItems.map(({ key, shortLabel, icon, badge }) => ({ key, shortLabel, icon, badge })),
    ...secondaryNavItems.map(({ key, shortLabel, icon }) => ({ key, shortLabel, icon })),
  ];

  const conciergeBusy =
    conciergeLive.streamState === "running" || conciergeLive.streamState === "waiting_gate";

  return (
    <ArcProvider>
      <div className="min-h-screen bg-[var(--background)] text-[var(--foreground)]">
        {/* 顶部导航：主视觉收敛为 Now + Docs + 全局总管家，Tasks / Studio 退居分隔线右侧次级入口 */}
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--surface)]/95 px-4 backdrop-blur">
          <div className="flex min-w-0 items-center gap-4">
            <div className="flex shrink-0 items-center gap-2">
              <span className="flex h-7 w-7 items-center justify-center rounded-[var(--radius-control)] bg-[var(--accent)] text-[12px] font-medium text-[var(--accent-foreground)]">
                P3
              </span>
              <span className="text-[14px] font-medium text-[var(--foreground)]">PiPa</span>
            </div>

            <nav aria-label="主导航" className="hidden items-center gap-1 md:flex">
              {primaryNavItems.map((item) => {
                const Icon = item.icon;
                const active = page === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    aria-current={active ? "page" : undefined}
                    onClick={() => setPage(item.key)}
                    className={`inline-flex h-8 items-center gap-1.5 rounded-[var(--radius-control)] px-3 text-[13px] font-medium transition-colors ${
                      active
                        ? "bg-[var(--accent-subtle)] text-[var(--accent)]"
                        : "text-[var(--foreground)] hover:bg-[var(--surface-muted)]"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                    <span>{item.label}</span>
                    {item.badge !== undefined && item.badge > 0 && (
                      <Badge size="sm" tone="danger">
                        <span className="pipa-num">{item.badge}</span>
                      </Badge>
                    )}
                  </button>
                );
              })}

              <span
                className="mx-1.5 h-4 w-px bg-[var(--border)]"
                aria-hidden="true"
              />

              {secondaryNavItems.map((item) => {
                const Icon = item.icon;
                const active = page === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    aria-current={active ? "page" : undefined}
                    onClick={() => setPage(item.key)}
                    className={`inline-flex h-8 items-center gap-1.5 rounded-[var(--radius-control)] px-2.5 text-[13px] transition-colors ${
                      active
                        ? "bg-[var(--surface-muted)] font-medium text-[var(--foreground)]"
                        : "text-[var(--text-muted)] hover:bg-[var(--surface-muted)]/70 hover:text-[var(--text-secondary)]"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
          </div>

          {/* 右侧：全局总管家常驻呼出 + 连接状态 + 主题切换 + 令牌 */}
          <div className="flex shrink-0 items-center gap-2">
            <Button
              variant={conciergeOpen || conciergeBusy ? "primary" : "secondary"}
              size="sm"
              onClick={() => setConciergeOpen((v) => !v)}
              aria-label="打开全局总管家对话"
              className="relative"
            >
              <Sparkles className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              <span>总管家</span>
              {conciergeBusy && (
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
              )}
              {!conciergeBusy && conciergeUnreadNotify && (
                <span
                  className="h-1.5 w-1.5 rounded-full bg-[var(--warning)]"
                  title="有新的正式汇报"
                />
              )}
              <span className="hidden sm:inline-flex">
                <Kbd
                  keys="mod+j"
                  size="sm"
                  listen
                  onTrigger={() => setConciergeOpen((v) => !v)}
                />
              </span>
            </Button>

            <Badge
              size="sm"
              tone={wsConnected ? "success" : "neutral"}
              title={wsConnected ? "实时流已连接" : "重连中"}
              className="hidden sm:inline-flex"
            >
              {wsConnected ? (
                <Wifi className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <WifiOff className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
              )}
              <span className="hidden lg:inline">{wsConnected ? "已连接" : "重连中"}</span>
            </Badge>

            <ThemeSwitch
              theme={theme}
              onThemeChange={handleThemeChange}
              iconOnly
              label="切换亮暗主题"
            />

            <Button
              variant="ghost"
              size="sm"
              aria-label="配置访问令牌"
              onClick={() => setShowAuthModal(true)}
            >
              <KeyRound className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
            </Button>
          </div>
        </header>

        {/* 主内容视图 */}
        <div className="pb-16 md:pb-0">
          {page === "now" && (
            <NowPage
              snapshot={snapshot}
              roles={roles}
              loading={loadingSnap}
              onRefresh={refreshSnapshot}
              onOpenDoc={handleOpenDoc}
              onOpenTask={handleOpenTask}
              onOpenTasks={handleOpenProjectTasks}
              onAskConcierge={handleAskConcierge}
            />
          )}
          {page === "tasks" && (
            <TasksPage
              projects={snapshot?.projects ?? []}
              roles={roles}
              selectedTaskId={selectedTaskId}
              initialProjectFilter={taskProjectFilter}
              refreshKey={refreshKey}
              onSelectTask={setSelectedTaskId}
              onOpenDoc={handleOpenDoc}
              onDataChanged={() => void refreshSnapshot()}
            />
          )}
          {page === "docs" && (
            <DocsPage
              selectedUri={selectedDocUri}
              onSelectUri={setSelectedDocUri}
              onDataChanged={() => void refreshSnapshot()}
            />
          )}
          {page === "studio" && (
            <StudioPage
              roles={roles}
              onRolesChanged={refreshRoles}
              onOpenDoc={handleOpenDoc}
              onOpenProjectTasks={handleOpenProjectTasks}
              onAskConcierge={handleAskConcierge}
              onDataChanged={() => void refreshSnapshot()}
            />
          )}
        </div>

        {/* 移动端底部 4 视图导航：仅 Now 保留强提醒数字徽标，Tasks 去除红点 */}
        <nav
          aria-label="移动端主导航"
          className="fixed inset-x-0 bottom-0 z-30 flex h-14 border-t border-[var(--border)] bg-[var(--surface)] md:hidden"
        >
          {mobileNavItems.map((item) => {
            const Icon = item.icon;
            const active = page === item.key;
            return (
              <button
                key={item.key}
                type="button"
                aria-current={active ? "page" : undefined}
                onClick={() => setPage(item.key)}
                className={`relative flex flex-1 flex-col items-center justify-center gap-0.5 text-[11px] ${
                  active
                    ? "font-medium text-[var(--accent)]"
                    : "text-[var(--text-secondary)]"
                }`}
              >
                <Icon className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                <span>{item.shortLabel}</span>
                {item.badge !== undefined && item.badge > 0 && (
                  <span className="pipa-num absolute top-1.5 right-4 rounded-full bg-[var(--danger)] px-1 text-[9px] text-white">
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* 全局总管家常驻抽屉 */}
        <ConciergeDrawer
          open={conciergeOpen}
          onClose={() => setConciergeOpen(false)}
          projects={snapshot?.projects ?? []}
          initialProjectId={conciergeProjectId}
          initialDraft={conciergeDraft}
          live={conciergeLive}
          meta={conciergeMeta}
          onMetaSync={setConciergeMeta}
          onResetLive={() => setConciergeLive(EMPTY_CONCIERGE_LIVE)}
          onOpenDoc={handleOpenDoc}
          onOpenTasks={() => setPage("tasks")}
          onDataChanged={() => void refreshSnapshot()}
        />

        {/* 首次启动 3 步引导流 */}
        <OnboardingDialog
          open={showOnboarding}
          roles={roles}
          onClose={() => setShowOnboarding(false)}
          onModelSaved={() => void refreshSnapshot()}
          onCompleted={(opts) => {
            setShowOnboarding(false);
            if (opts?.openConcierge) {
              handleAskConcierge({ draft: opts.draft });
            }
          }}
        />

        {/* 访问令牌设置弹层（Arc Dialog） */}
        <Dialog open={showAuthModal} onOpenChange={setShowAuthModal}>
          <DialogContent
            title="访问令牌（PIPA_MASTER_SECRET）"
            description="如后端开启了主密钥鉴权，请填入 Bearer 令牌（仅存于本机浏览器 localStorage）。"
          >
            <div className="space-y-4">
              <input
                type="password"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder="留空表示无鉴权模式"
                className="pipa-field w-full"
              />
              <div className="flex justify-end gap-2">
                <Button variant="secondary" size="sm" onClick={() => setShowAuthModal(false)}>
                  取消
                </Button>
                <Button variant="primary" size="sm" onClick={handleSaveToken}>
                  保存并重连
                </Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>
      </div>
    </ArcProvider>
  );
}
