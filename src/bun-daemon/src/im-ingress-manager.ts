// 无公网 IM 入站通道生命周期管理器（统一协调 Telegram Long Polling 与飞书/钉钉 Stream 长连接）
import type { ImChannelProfile, ImIngressRuntimeStatus } from "@pipa/protocol";
import type { StoredImChannel } from "@pipa/core";
import {
  ExternalIngressService,
  ImStreamClient,
  TelegramPollingClient,
  type ImStreamTransportFactory,
} from "@pipa/connectors";
import type { PipaLocalOrchestrator } from "./orchestrator.ts";
import { executeImCardCallback } from "./im-card-actions.ts";

export interface ImIngressManagerOptions {
  fetchImpl?: typeof fetch;
  transport?: ImStreamTransportFactory;
  now?: () => number;
  pollTimeoutSec?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  pingIntervalMs?: number;
}

interface ManagedWorker {
  fingerprint: string;
  client: TelegramPollingClient | ImStreamClient;
}

function channelWorkerFingerprint(ch: StoredImChannel): string {
  return JSON.stringify({
    kind: ch.kind,
    ingressMode: ch.ingressMode ?? "webhook",
    endpointUrl: ch.endpointUrl,
    chatId: ch.chatId,
    appId: ch.appId ?? "",
    secretHint: ch.secretHint,
    hasSecret: ch.hasSecret,
    allowedSenderIds: ch.allowedSenderIds ?? [],
    enabled: ch.enabled,
  });
}

export class ImIngressManager {
  private readonly orch: PipaLocalOrchestrator;
  private readonly opts: ImIngressManagerOptions;
  private readonly workers = new Map<string, ManagedWorker>();
  private readonly statuses = new Map<string, ImIngressRuntimeStatus>();
  private readonly ingress: ExternalIngressService;
  private stopped = false;

  constructor(orch: PipaLocalOrchestrator, opts: ImIngressManagerOptions = {}) {
    this.orch = orch;
    this.opts = opts;
    this.ingress = new ExternalIngressService({
      db: orch.db,
      bb: orch.bb,
      workspace: orch.workspace,
      now: opts.now,
      onDispatch: async (projectId, event, inboxUri, signal) => {
        await orch.handleImInbound(projectId, event, inboxUri, signal);
      },
    });
  }

  /** 与 SQLite 中 im_channels 同步：按需启动、重建或停止 polling / stream 通道客户端 */
  async syncChannels(): Promise<void> {
    if (this.stopped) return;
    const all = await this.orch.imChannels.listStored(false);
    const activeIds = new Set<string>();

    for (const ch of all) {
      const mode = ch.ingressMode ?? "webhook";
      const shouldRun =
        ch.enabled &&
        ((mode === "polling" && ch.kind === "telegram") ||
          (mode === "stream" && (ch.kind === "feishu" || ch.kind === "dingtalk")));

      if (!shouldRun) {
        await this.stopWorker(ch.id);
        this.statuses.set(ch.id, {
          channelId: ch.id,
          kind: ch.kind,
          ingressMode: mode,
          state: ch.enabled ? (mode === "webhook" ? "webhook" : "idle") : "stopped",
          lastEventAt: null,
          lastError: null,
          reconnectAttempts: 0,
          cursor: ch.ingressCursor ?? null,
        });
        continue;
      }

      activeIds.add(ch.id);
      const fp = channelWorkerFingerprint(ch);
      const existing = this.workers.get(ch.id);
      if (existing && existing.fingerprint === fp) {
        continue;
      }

      if (existing) {
        await this.stopWorker(ch.id);
      }

      const client =
        mode === "polling"
          ? new TelegramPollingClient({
              channel: ch,
              fetchImpl: this.opts.fetchImpl,
              now: this.opts.now,
              pollTimeoutSec: this.opts.pollTimeoutSec,
              baseBackoffMs: this.opts.baseBackoffMs,
              maxBackoffMs: this.opts.maxBackoffMs,
              onSaveOffset: async (offset) => {
                await this.orch.imChannels.updateIngressCursor(ch.id, String(offset));
              },
              onMessage: async (signal) => {
                await this.ingress.ingestSignal(signal);
              },
              onCardCallback: async (cb, channel) => {
                return executeImCardCallback(this.orch, cb, {
                  channel,
                  fetchImpl: this.opts.fetchImpl,
                  now: this.opts.now,
                });
              },
              onStatusChange: (status) => {
                this.statuses.set(ch.id, status);
              },
            })
          : new ImStreamClient({
              channel: ch,
              fetchImpl: this.opts.fetchImpl,
              transport: this.opts.transport,
              now: this.opts.now,
              baseBackoffMs: this.opts.baseBackoffMs,
              maxBackoffMs: this.opts.maxBackoffMs,
              pingIntervalMs: this.opts.pingIntervalMs,
              onMessage: async (signal) => {
                await this.ingress.ingestSignal(signal);
              },
              onCardCallback: async (cb, channel) => {
                const res = await executeImCardCallback(this.orch, cb, {
                  channel,
                  fetchImpl: this.opts.fetchImpl,
                  now: this.opts.now,
                });
                return channel.kind === "feishu" ? res.feishuResponse : res.dingtalkResponse;
              },
              onStatusChange: (status) => {
                this.statuses.set(ch.id, status);
              },
            });

      this.workers.set(ch.id, { fingerprint: fp, client });
      this.statuses.set(ch.id, client.getStatus());
      client.start();
    }

    // 清理已删除通道的残留客户端与状态
    for (const id of [...this.workers.keys()]) {
      if (!activeIds.has(id)) {
        await this.stopWorker(id);
      }
    }
    const existingIds = new Set(all.map((c) => c.id));
    for (const id of [...this.statuses.keys()]) {
      if (!existingIds.has(id)) {
        this.statuses.delete(id);
      }
    }
  }

  private async stopWorker(channelId: string): Promise<void> {
    const existing = this.workers.get(channelId);
    if (!existing) return;
    this.workers.delete(channelId);
    await existing.client.stop();
  }

  getStatus(channel: Pick<ImChannelProfile, "id" | "kind" | "enabled" | "ingressMode" | "ingressCursor">): ImIngressRuntimeStatus {
    const live = this.workers.get(channel.id)?.client.getStatus() ?? this.statuses.get(channel.id);
    if (live) return live;
    const mode = channel.ingressMode ?? "webhook";
    return {
      channelId: channel.id,
      kind: channel.kind,
      ingressMode: mode,
      state: !channel.enabled ? "stopped" : mode === "webhook" ? "webhook" : "idle",
      lastEventAt: null,
      lastError: null,
      reconnectAttempts: 0,
      cursor: channel.ingressCursor ?? null,
    };
  }

  listStatuses(): ImIngressRuntimeStatus[] {
    return [...this.statuses.values()];
  }

  enrichProfiles(profiles: ImChannelProfile[]): ImChannelProfile[] {
    return profiles.map((p) => ({
      ...p,
      runtimeStatus: this.getStatus(p),
    }));
  }

  async stopAll(): Promise<void> {
    this.stopped = true;
    const list = [...this.workers.values()];
    this.workers.clear();
    await Promise.allSettled(list.map((w) => w.client.stop()));
  }
}
