import type { PipaClientApi } from "../../client-api.ts";
import type { ExtensionContext, InlineExtension, Theme } from "../../host.ts";
import type { Notification, StateSnapshot } from "../../contract.ts";
import { SnapshotFeed } from "./snapshot-feed.ts";

/** 根据最新快照渲染挂载到原生 pi footer 的紧凑 pipa 状态摘要。 */
export function formatPipaStatus(snapshot: StateSnapshot, theme: Theme): string {
  const parts: string[] = [];
  const runningWorkers = snapshot.assignments.filter((a) => a.status === "running").length;
  const workerText = `Workers ${runningWorkers}/${snapshot.system.maxWorkers}`;
  parts.push(theme.fg(runningWorkers > 0 ? "accent" : "muted", workerText));
  const reviewCount = snapshot.tasks.filter((t) => t.status === "review").length;
  const activeCount = snapshot.tasks.filter((t) => !["done", "dropped"].includes(t.status)).length;
  if (reviewCount > 0) parts.push(theme.fg("accent", `待审 ${reviewCount}`));
  else if (activeCount > 0) parts.push(theme.fg("muted", `任务 ${activeCount}`));
  const pendingCount = snapshot.decisions.filter((d) => d.status === "pending").length;
  if (pendingCount > 0) parts.push(theme.bold(theme.fg("warning", `待决 ${pendingCount} · Alt+A`)));
  return `${theme.fg("dim", "pipa:")} ${parts.join(theme.fg("dim", " · "))}`;
}

/** 状态栏共用快照；通知仍单独透传，避免文件扫描影响即时告警。 */
export function pipaStatusExtension(client: PipaClientApi, snapshots = new SnapshotFeed(client), daemonPid?: number): InlineExtension {
  return {
    name: "pipa-status",
    hidden: true,
    factory: (pi) => {
      let unsubs: (() => void)[] = [];
      let activeCtx: ExtensionContext | undefined;
      const teardown = () => {
        for (const off of unsubs) off();
        unsubs = [];
        activeCtx = undefined;
      };
      const onNotification = (n: Notification) => {
        const ctx = activeCtx;
        if (!ctx?.hasUI) return;
        // 带 decisionId 的提问由作答面板承载，不重复刷通知。
        if (n.level === "ask" && n.decisionId) return;
        const msg = n.title && n.text ? `${n.title}：${n.text}` : (n.text || n.title);
        if (!msg) return;
        ctx.ui.notify(msg, n.level === "urgent" ? "error" : n.level === "ask" ? "warning" : "info");
      };
      pi.on("session_start", (_event, ctx) => {
        teardown();
        if (!ctx.hasUI) return;
        activeCtx = ctx;
        if (daemonPid) ctx.ui.setStatus("pipa-daemon", ctx.ui.theme.fg("dim", `daemon · PID ${daemonPid}`));
        unsubs.push(
          snapshots.subscribe(({ snapshot, error }) => {
            if (activeCtx !== ctx) return;
            const status = snapshot ? formatPipaStatus(snapshot, ctx.ui.theme) : "pipa: 正在加载状态…";
            ctx.ui.setStatus("pipa", error ? `${status} · ${ctx.ui.theme.fg("warning", error)}` : status);
          }),
          client.on("notification", onNotification),
        );
      });
      pi.on("session_shutdown", teardown);
    },
  };
}
