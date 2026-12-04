import type { PipaClientApi } from "../../client-api.ts";
import type { ExtensionContext, InlineExtension, Theme } from "../../host.ts";
import type { Notification, StateSnapshot } from "../../web/contract.ts";

/** 根据最新快照渲染挂载到原生 pi footer 的紧凑 pipa 状态摘要。 */
export function formatPipaStatus(snapshot: StateSnapshot, theme: Theme): string {
  const parts: string[] = [];
  const runningWorkers = snapshot.assignments.filter((a) => a.status === "running").length;
  const maxWorkers = snapshot.system.maxWorkers;
  const workerText = `Workers ${runningWorkers}/${maxWorkers}`;
  parts.push(runningWorkers > 0 ? theme.fg("accent", workerText) : theme.fg("muted", workerText));

  const reviewCount = snapshot.tasks.filter((t) => t.status === "review").length;
  const activeCount = snapshot.tasks.filter((t) => !["done", "dropped"].includes(t.status)).length;
  if (reviewCount > 0) {
    parts.push(theme.fg("accent", `待审 ${reviewCount}`));
  } else if (activeCount > 0) {
    parts.push(theme.fg("muted", `任务 ${activeCount}`));
  }

  const pendingCount = snapshot.decisions.filter((d) => d.status === "pending").length;
  if (pendingCount > 0) {
    parts.push(theme.bold(theme.fg("warning", `待决 ${pendingCount} · Alt+A`)));
  }

  return `${theme.fg("dim", "pipa:")} ${parts.join(theme.fg("dim", " · "))}`;
}

/**
 * pipa 状态栏与通知桥接扩展（仅依赖 PipaClientApi）：
 * - 在原生 pi footer 注册 `pipa` 状态条，实时显示 Worker 槽位、待审/活跃任务与待决提问数；
 * - 将内核总线上的通知（排除已由 pipa-ask 交互承载的 decision 类提问通知）转发至原生 ctx.ui.notify。
 */
export function pipaStatusExtension(client: PipaClientApi): InlineExtension {
  return {
    name: "pipa-status",
    hidden: true,
    factory: (pi) => {
      let unsubs: (() => void)[] = [];
      let timer: ReturnType<typeof setTimeout> | undefined;
      let activeCtx: ExtensionContext | undefined;

      const teardown = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        for (const off of unsubs) off();
        unsubs = [];
        activeCtx = undefined;
      };

      const refresh = async () => {
        const ctx = activeCtx;
        if (!ctx?.hasUI) return;
        try {
          const snap = await client.snapshot();
          if (activeCtx !== ctx) return;
          ctx.ui.setStatus("pipa", formatPipaStatus(snap, ctx.ui.theme));
        } catch {
          // 启动瞬间或退出竞态下快照暂不可用时静默等待下一次事件。
        }
      };

      const scheduleRefresh = () => {
        if (timer || !activeCtx?.hasUI) return;
        timer = setTimeout(() => {
          timer = undefined;
          void refresh();
        }, 50);
        timer.unref();
      };

      const onNotification = (n: Notification) => {
        const ctx = activeCtx;
        if (!ctx?.hasUI) return;
        // 带 decisionId 的 ask 通知会由 pipa-ask 扩展弹出提示条，这里不再重复刷 toast。
        if (n.level === "ask" && n.decisionId) return;
        const msg = n.title && n.text ? `${n.title}：${n.text}` : (n.text || n.title);
        if (!msg) return;
        const uiLevel = n.level === "urgent" ? "error" : n.level === "ask" ? "warning" : "info";
        ctx.ui.notify(msg, uiLevel);
      };

      pi.on("session_start", (_event, ctx) => {
        teardown();
        if (!ctx.hasUI) return;
        activeCtx = ctx;
        unsubs.push(
          client.on("assignment", scheduleRefresh),
          client.on("decision", scheduleRefresh),
          client.on("task", scheduleRefresh),
          client.on("tasks", scheduleRefresh),
          client.on("state", scheduleRefresh),
          client.on("notification", onNotification),
        );
        void refresh();
      });

      pi.on("session_shutdown", () => {
        teardown();
      });
    },
  };
}
