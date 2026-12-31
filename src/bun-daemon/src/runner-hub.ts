import type { ServerWebSocket } from "bun";
import { constantTimeEqual, sha256Hex } from "@pipa/core";
import type { UnifiedDB } from "@pipa/platform";
import { RemoteNodeAdapter, type RuntimeRegistry } from "@pipa/runtime";

export interface RunnerWsData {
  kind: "runner";
  nodeId: string;
}

type Socket = ServerWebSocket<RunnerWsData>;
type Connection = {
  ws: Socket;
  deadline: ReturnType<typeof setTimeout>;
  capabilities?: string;
  adapter?: InstanceType<typeof RemoteNodeAdapter>;
};
interface NodeRow {
  id: string;
  name: string;
  status: string;
  capabilities_json: string;
  last_heartbeat_at: number | null;
  revoked_at: number | null;
}

function capabilities(input: unknown) {
  if (!input || typeof input !== "object") throw new Error("缺少节点能力");
  const read = (key: string, pattern: RegExp) => {
    const values = (input as Record<string, unknown>)[key] ?? [];
    if (
      !Array.isArray(values) ||
      values.length > 128 ||
      !values.every((v) => typeof v === "string" && pattern.test(v))
    )
      throw new Error("无效节点能力");
    return [...new Set<string>(values)];
  };
  return {
    runtimes: read("runtimes", /^acp:[\w-]{1,64}$/),
    workdirs: read("workdirs", /^[\w-]{1,64}$/),
    mcp: read("mcp", /^[\w-]{1,64}$/),
  };
}

export class RunnerHub {
  private readonly connections = new Map<string, Connection>();
  private readonly db: UnifiedDB;
  private readonly registry: RuntimeRegistry;
  private readonly now: () => number;
  private readonly wake: () => void;
  constructor(db: UnifiedDB, registry: RuntimeRegistry, now: () => number, wake: () => void) {
    this.db = db;
    this.registry = registry;
    this.now = now;
    this.wake = wake;
  }

  async resetPresence() {
    await this.db.run("UPDATE runner_nodes SET status='offline' WHERE status='online'");
  }
  async list(id?: string) {
    const rows = await this.db.query<NodeRow>(
      `SELECT id,name,status,capabilities_json,last_heartbeat_at,revoked_at FROM runner_nodes
       ${id === undefined ? "" : "WHERE id=?"} ORDER BY id`,
      id === undefined ? [] : [id],
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      status: r.status,
      capabilities: JSON.parse(r.capabilities_json),
      lastHeartbeatAt: r.last_heartbeat_at,
      revokedAt: r.revoked_at,
    }));
  }
  async register(id: string, name: string, tokenHash: string) {
    if (
      !/^[\w-]{1,64}$/.test(id) ||
      ["server", "any_online_node"].includes(id) ||
      !name.trim() ||
      name.length > 100 ||
      !/^[a-f0-9]{64}$/.test(tokenHash)
    )
      throw new Error("无效的节点名称、标识或令牌摘要");
    const result = await this.db.run(
      `INSERT OR IGNORE INTO runner_nodes(id,name,token_hash) VALUES (?,?,?)`,
      [id, name, tokenHash],
    );
    if (!result.changes) throw new Error("节点标识或令牌已登记");
    return (await this.list(id))[0];
  }

  async authenticate(req: Request) {
    const id = req.headers.get("x-pipa-node");
    const token = req.headers.get("authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    if (!id || !token || req.headers.has("origin") || new URL(req.url).search) return;
    const row = await this.db.first<{ token_hash: string }>(
      "SELECT token_hash FROM runner_nodes WHERE id=? AND revoked_at IS NULL",
      [id],
    );
    if (row && constantTimeEqual(row.token_hash, await sha256Hex(token))) return id;
  }

  async revoke(id: string) {
    await this.db.run(
      "UPDATE runner_nodes SET status='revoked',revoked_at=? WHERE id=? AND revoked_at IS NULL",
      [this.now(), id],
    );
    const conn = this.connections.get(id);
    if (conn) {
      this.disconnect(conn.ws);
      conn.ws.close(4003, "节点已撤销");
    }
    return (await this.list(id))[0] ?? null;
  }

  open(ws: Socket) {
    const id = ws.data.nodeId!;
    const prior = this.connections.get(id);
    if (prior) {
      this.disconnect(prior.ws);
      prior.ws.close(4003, "已有新连接");
    }
    const deadline = setTimeout(() => {
      this.disconnect(ws);
      ws.close(4001, "心跳超时");
    }, 45_000);
    deadline.unref();
    this.connections.set(id, { ws, deadline });
  }

  async message(ws: Socket, raw: string | Buffer) {
    const id = ws.data.nodeId!;
    const conn = this.connections.get(id);
    if (conn?.ws !== ws) return;
    try {
      const frame = JSON.parse(String(raw));
      if (frame.type !== "heartbeat") {
        await conn.adapter?.receive(frame);
        return;
      }
      const caps = capabilities(frame.capabilities);
      const encoded = JSON.stringify(caps);
      // 配置更新必须重连，避免注册表、持久化能力与已下发的任务使用不同白名单。
      if (conn.capabilities && conn.capabilities !== encoded) throw new Error("节点能力已变化");
      conn.capabilities = encoded;
      const saved = await this.db.run(
        `UPDATE runner_nodes SET status='online',last_heartbeat_at=?,capabilities_json=?
         WHERE id=? AND revoked_at IS NULL`,
        [this.now(), encoded, id],
      );
      if (!saved.changes || this.connections.get(id) !== conn) {
        ws.close(4003, "节点不可用");
        return;
      }
      conn.deadline.refresh();
      ws.send(JSON.stringify({ type: "ack" }));
      if (!conn.adapter) {
        conn.adapter = new RemoteNodeAdapter(
          id,
          caps.runtimes,
          (packet) => {
            if (ws.send(JSON.stringify(packet)) === 0) {
              this.disconnect(ws);
              ws.close(4001, "连接不可用");
            }
          },
          caps.workdirs,
        );
        this.registry.registerNode(conn.adapter);
        this.wake();
      }
    } catch {
      this.disconnect(ws);
      ws.close(4002, "节点协议错误");
    }
  }

  disconnect(ws: Socket) {
    const id = ws.data.nodeId!;
    const conn = this.connections.get(id);
    // 旧 socket 的迟到 close 不能覆盖刚重连的节点。
    if (conn?.ws !== ws) return;
    this.connections.delete(id);
    clearTimeout(conn.deadline);
    if (conn.adapter) {
      this.registry.removeNode(conn.adapter);
      void conn.adapter.close();
    }
    void this.db
      .run("UPDATE runner_nodes SET status='offline' WHERE id=? AND revoked_at IS NULL", [id])
      .catch(() => console.warn("节点离线状态写入失败"));
  }

  close() {
    for (const { ws } of this.connections.values()) {
      this.disconnect(ws);
      ws.close(1001, "服务关闭");
    }
  }
}
