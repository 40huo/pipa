import type { PipaClientApi } from "../../client-api.ts";
import type { StateSnapshot } from "../../contract.ts";

export interface SnapshotFeedState {
  snapshot?: StateSnapshot;
  error?: string;
  loading: boolean;
}

/** 仅缓存可重建的界面投影；最后一个订阅者退出时释放，不承担任务账本职责。 */
export class SnapshotFeed {
  private readonly client: PipaClientApi;
  private readonly listeners = new Set<(state: SnapshotFeedState) => void>();
  private state: SnapshotFeedState = { loading: false };
  private off?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private request?: Promise<void>;
  private generation = 0;
  private revision = 0;

  constructor(client: PipaClientApi) {
    this.client = client;
  }

  subscribe(listener: (state: SnapshotFeedState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    if (!this.off) {
      this.off = this.client.onAny((event) => {
        if (!["task", "tasks", "assignment", "decision", "schedules", "roles", "router", "state"].includes(event.type)) return;
        if (event.type === "state") {
          const data = event.data as { vaultChanged?: boolean; vault?: string } | undefined;
          // 已借 RPC 回执完成切换并拿到目标 Vault 快照时，迟到的同名 vaultChanged 广播不再重复扫描。
          if (data?.vaultChanged && data.vault && this.state.snapshot?.vault === data.vault) return;
        }
        this.revision++;
        if (this.request) return;
        if (this.timer) {
          if (event.type !== "decision") return;
          clearTimeout(this.timer);
        }
        // 提问需要及时呈现，其余目录/账本事件合并为一次文件扫描。
        this.timer = setTimeout(() => {
          this.timer = undefined;
          void this.refresh();
        }, event.type === "decision" ? 0 : 50);
        this.timer.unref();
      });
      void this.refresh();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size) return;
      this.generation++;
      this.off?.();
      this.off = undefined;
      if (this.timer) clearTimeout(this.timer);
      this.timer = undefined;
      this.request = undefined;
      this.state = { loading: false };
    };
  }

  /** 并发调用共用请求；请求期间发生变更时只串行补拉最新一轮，旧结果不发布。 */
  refresh(): Promise<void> {
    if (!this.listeners.size) return Promise.resolve();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.request) {
      this.revision++;
      return this.request;
    }
    const generation = this.generation;
    let settledRevision = this.revision;
    // 延至微任务执行，保证同步订阅的多个扩展也共用首轮请求。
    const request = Promise.resolve().then(async () => {
      if (generation !== this.generation) return;
      this.publish({ ...this.state, loading: true });
      while (generation === this.generation) {
        const revision = this.revision;
        try {
          const snapshot = await this.client.snapshot();
          if (generation !== this.generation) return;
          if (revision !== this.revision) continue;
          this.publish({ snapshot, loading: false });
        } catch (error) {
          if (generation !== this.generation) return;
          if (revision !== this.revision) continue;
          this.publish({ ...this.state, loading: false, error: `状态刷新失败：${error instanceof Error ? error.message : String(error)}` });
        }
        settledRevision = revision;
        if (revision !== this.revision) continue;
        return;
      }
    }).finally(() => {
      if (this.request !== request) return;
      this.request = undefined;
      // 发布回调或请求收尾微任务中也可能收到事件，不能让这次失效被吞掉。
      if (generation === this.generation && settledRevision !== this.revision) void this.refresh();
    });
    this.request = request;
    return request;
  }

  private publish(state: SnapshotFeedState): void {
    this.state = state;
    for (const listener of this.listeners) listener(state);
  }
}
