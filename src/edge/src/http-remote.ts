// 基于 Pipa v2 JSON-RPC (/rpc) 的远程黑板客户端，供 pipa-edge 驱动真实 Obsidian Vault 双向同步
import type {
  BbEntry,
  BbEntrySummary,
  BbWriteInput,
  BbWriteResult,
  RpcRequest,
  RpcResponse,
} from "@pipa/protocol";
import type { VaultSyncRemote } from "./vault-sync-engine.ts";

export interface HttpVaultSyncRemoteOptions {
  /** 后端地址，如 http://127.0.0.1:7421 或 https://pipa.your-domain.workers.dev */
  endpoint: string;
  token?: string;
  fetchImpl?: typeof fetch;
}

export class HttpVaultSyncRemote implements VaultSyncRemote {
  private readonly endpoint: string;
  private readonly token?: string;
  private readonly fetchImpl: typeof fetch;
  private seq = 0;

  constructor(opts: HttpVaultSyncRemoteOptions) {
    this.endpoint = opts.endpoint.replace(/\/+$/, "");
    this.token = opts.token;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async rpc<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    this.seq += 1;
    const body: RpcRequest = {
      id: `edge-sync-${Date.now()}-${this.seq}`,
      method,
      params,
    };
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.token) headers.authorization = `Bearer ${this.token}`;

    const res = await this.fetchImpl(`${this.endpoint}/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`同步请求失败（HTTP ${res.status}）`);
    }
    const payload = (await res.json()) as RpcResponse;
    if (!payload.ok) {
      throw new Error(`同步 RPC 失败（${payload.error.code}）：${payload.error.message}`);
    }
    return payload.result as T;
  }

  async delta(
    sinceBbSeq: number,
    limit = 200,
  ): Promise<{ headBbSeq: number; entries: BbEntrySummary[] }> {
    return this.rpc("bb.delta", { sinceBbSeq, limit });
  }

  async get(uri: string): Promise<BbEntry | null> {
    const res = await this.rpc<{ entry: BbEntry; backlinks: string[] } | null>("bb.get", { uri });
    return res?.entry ?? null;
  }

  async put(input: BbWriteInput): Promise<BbWriteResult> {
    return this.rpc("bb.put", {
      uri: input.uri,
      body: input.body,
      title: input.title,
      tags: input.tags,
      expectedRev: input.expectedRev,
      humanAnnotation: input.humanAnnotation,
    });
  }
}
