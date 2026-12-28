import type { AcpRuntimeAdapter } from "./adapters/acp/index.ts";
import type { RemoteNodeAdapter } from "./adapters/remote-node/index.ts";
import type { AgentRuntimeAdapter, CompiledRoleProfile } from "./spi.ts";

export class RuntimeRegistry {
  private readonly adapters = new Map<string, AgentRuntimeAdapter>();

  constructor(builtin?: AgentRuntimeAdapter) {
    if (builtin) this.register(builtin);
  }

  register(adapter: AgentRuntimeAdapter) {
    const { kind, id } = adapter;
    if (this.adapters.has(id)) throw new Error(`运行时重复注册：${id}`);
    if (!(
      (kind === "pi-durable" && id === kind) ||
      (kind === "acp" && /^acp:[\w-]+$/.test(id)) ||
      (kind === "remote-node" &&
        /^remote:[\w-]+$/.test(id) &&
        typeof (adapter as RemoteNodeAdapter).supports === "function")
    ))
      throw new Error("运行时标识与类型不匹配");
    this.adapters.set(id, adapter);
    return this;
  }

  registerAcp(adapter: AcpRuntimeAdapter) {
    return this.register(adapter);
  }
  registerNode(adapter: RemoteNodeAdapter) {
    return this.register(adapter);
  }

  get(id = "pi-durable"): AgentRuntimeAdapter {
    const adapter = this.adapters.get(id);
    if (!adapter) throw new Error(`未注册的运行时：${id}`);
    return adapter;
  }

  resolve(role: CompiledRoleProfile): AgentRuntimeAdapter {
    const { executionTarget, runtimeId } = role;
    if (executionTarget === "server") return this.get(runtimeId);
    // 绝不能把指定外部节点的执行回退到本机。
    for (const adapter of this.adapters.values()) {
      if (adapter.kind !== "remote-node") continue;
      if (executionTarget !== "any_online_node" && adapter.id !== `remote:${executionTarget.slice(5)}`)
        continue;
      if ((adapter as RemoteNodeAdapter).supports(runtimeId)) return adapter;
    }
    throw new Error("无匹配的远端执行节点");
  }

  async healthCheck() {
    return Promise.all(
      [...this.adapters.values()].map(async (a) => ({
        id: a.id,
        kind: a.kind,
        capabilities: a.capabilities,
        ...(await a.healthCheck().catch(() => ({ ok: false, detail: "运行时探测失败" }))),
      })),
    );
  }

  async close() {
    await Promise.all([...this.adapters.values()].map((a) => a.close()));
    this.adapters.clear();
  }
}
