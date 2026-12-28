// PiPa v3 极简 3 页 Document-First Web 工作台主壳（Docs 默认主视图 / Now 今日待决 / Projects & Automation）
import type { NowSnapshot } from "@pipa/protocol";
import {
  BellDot,
  BookOpen,
  KeyRound,
  Layers,
  Wifi,
  WifiOff,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  connectDaemonWs,
  getStoredToken,
  RpcError,
  rpcCall,
  setStoredToken,
} from "./lib/rpc.ts";
import { DocsPage } from "./pages/DocsPage.tsx";
import { NowPage } from "./pages/NowPage.tsx";
import { ProjectsAutomationPage } from "./pages/ProjectsAutomationPage.tsx";

type PageKey = "docs" | "now" | "automation";

export function App() {
  // Document-First：知识与档案库（Docs）为默认主视图
  const [page, setPage] = useState<PageKey>("docs");
  const [selectedDocUri, setSelectedDocUri] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<NowSnapshot | null>(null);
  const [loadingSnap, setLoadingSnap] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);

  const [authNeeded, setAuthNeeded] = useState(false);
  const [tokenInput, setTokenInput] = useState(getStoredToken());
  const [showAuthModal, setShowAuthModal] = useState(false);

  const refreshSnapshot = useCallback(async () => {
    setLoadingSnap(true);
    try {
      const snap = await rpcCall<NowSnapshot>("now.snapshot");
      setSnapshot(snap);
      setAuthNeeded(false);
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

  useEffect(() => {
    if (authNeeded) return;
    const conn = connectDaemonWs({
      onStatus: setWsConnected,
      onFrame: (frame) => {
        if (
          frame.type === "gate.created" ||
          frame.type === "gate.resolved" ||
          frame.type === "delta.bb" ||
          frame.type === "notification"
        ) {
          void refreshSnapshot();
        }
      },
    });
    return () => conn.close();
  }, [authNeeded, refreshSnapshot]);

  const nowBadge =
    (snapshot?.pendingReports.length ?? 0) +
    (snapshot?.gates.length ?? 0) +
    (snapshot?.proposedRules.length ?? 0) +
    (snapshot?.unknownReceipts.length ?? 0);

  const handleOpenDoc = (uri: string) => {
    setSelectedDocUri(uri);
    setPage("docs");
  };

  const handleSaveToken = () => {
    setStoredToken(tokenInput);
    setShowAuthModal(false);
    setAuthNeeded(false);
    void refreshSnapshot();
  };

  return (
    <div className="min-h-screen bg-stone-50 text-stone-900">
      {/* 极简 3 页顶部导航栏 */}
      <header className="sticky top-0 z-30 flex h-14 items-center justify-between border-b border-stone-200 bg-white/95 px-4 backdrop-blur">
        <div className="flex items-center gap-5">
          <div className="flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-stone-900 text-xs font-bold text-amber-400">
              P3
            </span>
            <span className="text-sm font-semibold tracking-tight text-stone-900">PiPa v3</span>
          </div>

          <nav className="hidden items-center gap-1 sm:flex">
            <button
              type="button"
              onClick={() => setPage("docs")}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                page === "docs"
                  ? "bg-stone-900 text-white"
                  : "text-stone-600 hover:bg-stone-100 hover:text-stone-900"
              }`}
            >
              <BookOpen className="h-3.5 w-3.5" />
              知识与档案库
            </button>
            <button
              type="button"
              onClick={() => setPage("now")}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                page === "now"
                  ? "bg-stone-900 text-white"
                  : "text-stone-600 hover:bg-stone-100 hover:text-stone-900"
              }`}
            >
              <BellDot className="h-3.5 w-3.5" />
              今日待决
              {nowBadge > 0 && (
                <span className="rounded-full bg-rose-500 px-1.5 py-0.2 text-[10px] font-semibold text-white">
                  {nowBadge}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setPage("automation")}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                page === "automation"
                  ? "bg-stone-900 text-white"
                  : "text-stone-600 hover:bg-stone-100 hover:text-stone-900"
              }`}
            >
              <Layers className="h-3.5 w-3.5" />
              项目与自动化
            </button>
          </nav>
        </div>

        <div className="flex items-center gap-2">
          <span
            title={wsConnected ? "实时流已连接" : "离线或重连中"}
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] ${
              wsConnected
                ? "bg-emerald-50 text-emerald-700"
                : "bg-stone-100 text-stone-500"
            }`}
          >
            {wsConnected ? <Wifi className="h-3 w-3" /> : <WifiOff className="h-3 w-3" />}
            <span className="hidden md:inline">{wsConnected ? "已连接" : "重连中"}</span>
          </span>
          <button
            type="button"
            title="访问令牌设置"
            onClick={() => setShowAuthModal(true)}
            className="rounded-lg border border-stone-200 p-1.5 text-stone-600 hover:bg-stone-100"
          >
            <KeyRound className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {/* 主视图（移动端预留底部导航高度） */}
      <div className="pb-14 sm:pb-0">
        {page === "docs" && (
          <DocsPage
            selectedUri={selectedDocUri}
            onSelectUri={setSelectedDocUri}
            onDataChanged={() => void refreshSnapshot()}
          />
        )}
        {page === "now" && (
          <NowPage
            snapshot={snapshot}
            loading={loadingSnap}
            onRefresh={refreshSnapshot}
            onOpenDoc={handleOpenDoc}
          />
        )}
        {page === "automation" && (
          <ProjectsAutomationPage
            onOpenDoc={handleOpenDoc}
            onDataChanged={() => void refreshSnapshot()}
          />
        )}
      </div>

      {/* 移动端底部 3 页切换栏 */}
      <nav className="fixed inset-x-0 bottom-0 z-30 flex h-14 border-t border-stone-200 bg-white sm:hidden">
        <button
          type="button"
          onClick={() => setPage("docs")}
          className={`flex flex-1 flex-col items-center justify-center gap-0.5 text-[11px] ${
            page === "docs" ? "font-semibold text-stone-900" : "text-stone-500"
          }`}
        >
          <BookOpen className="h-4 w-4" />
          档案库
        </button>
        <button
          type="button"
          onClick={() => setPage("now")}
          className={`relative flex flex-1 flex-col items-center justify-center gap-0.5 text-[11px] ${
            page === "now" ? "font-semibold text-stone-900" : "text-stone-500"
          }`}
        >
          <BellDot className="h-4 w-4" />
          今日待决
          {nowBadge > 0 && (
            <span className="absolute top-1.5 right-6 rounded-full bg-rose-500 px-1 text-[9px] text-white">
              {nowBadge}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={() => setPage("automation")}
          className={`flex flex-1 flex-col items-center justify-center gap-0.5 text-[11px] ${
            page === "automation" ? "font-semibold text-stone-900" : "text-stone-500"
          }`}
        >
          <Layers className="h-4 w-4" />
          项目配置
        </button>
      </nav>

      {/* 访问令牌弹层 */}
      {showAuthModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-xl">
            <h3 className="text-sm font-semibold text-stone-900">访问令牌（PIPA_MASTER_SECRET）</h3>
            <p className="mt-1 text-xs text-stone-500">
              如 VPS 后端开启了鉴权，请在此填入 Bearer 令牌（仅存于本机浏览器 localStorage）。
            </p>
            <input
              type="password"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="留空表示无鉴权模式"
              className="mt-3 w-full rounded-lg border border-stone-200 px-3 py-2 text-xs"
            />
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowAuthModal(false)}
                className="rounded-lg border border-stone-200 px-3 py-1.5 text-xs text-stone-600"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleSaveToken}
                className="rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-medium text-white"
              >
                保存并重连
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
