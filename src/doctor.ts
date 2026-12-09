import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { Clock } from "./clock.ts";
import { defaultConfig, discoverVault, expandHome, PIPA_HOME, vaultRuntimeDir } from "./config.ts";
import { canonicalVaultPath, vaultIdOf } from "./daemon/lock.ts";
import { encodeFrame, parseServerFrame, parseServerProtocolVersion, PROTOCOL_VERSION } from "./daemon/protocol.ts";
import { piVersion } from "./host.ts";
import { findPackageRoot } from "./paths.ts";
import type { State } from "./state.ts";

export type DoctorLevel = "ok" | "warn" | "error";

export interface DoctorCheck {
  id: string;
  label: string;
  level: DoctorLevel;
  summary: string;
  details?: Record<string, unknown>;
}

export interface DoctorReport {
  checkedAt: string;
  ok: boolean;
  versions: {
    pipa: string;
    bun: string;
    pi: string;
    protocol: number;
  };
  globalHome: string;
  vault?: {
    path: string;
    source: string;
    exists: boolean;
    vaultId: string;
  };
  checks: DoctorCheck[];
}

export interface DoctorOptions {
  vaultArg?: string;
  envVault?: string;
  globalHome?: string;
  cwd?: string;
  /** 仅用于无网络/受限环境单测跳过真实 socket 探活。 */
  skipSocketProbe?: boolean;
}

function readPackageVersion(): string {
  try {
    const pkgPath = join(findPackageRoot(import.meta.url), "package.json");
    return String(JSON.parse(readFileSync(pkgPath, "utf8")).version ?? "0.0.0");
  } catch {
    return "0.0.0";
  }
}

function isPidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM 说明进程存活但属于其他用户；ESRCH 说明进程已退出。
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readJsonFile(path: string): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "JSON 根节点不是对象" };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function probeDaemonSocket(socketPath: string): Promise<
  | { reachable: true; compatible: true; serverVersion?: string; protocolVersion: number; setup?: boolean }
  | { reachable: true; compatible: false; serverProtocolVersion?: number; reason: string }
  | { reachable: false; reason: string }
> {
  return new Promise((resolveProbe) => {
    const socket = createConnection(socketPath);
    let buf = "";
    let done = false;
    const finish = (
      result:
        | { reachable: true; compatible: true; serverVersion?: string; protocolVersion: number; setup?: boolean }
        | { reachable: true; compatible: false; serverProtocolVersion?: number; reason: string }
        | { reachable: false; reason: string },
    ) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolveProbe(result);
    };

    const timer = setTimeout(() => {
      finish({ reachable: false, reason: "连接后台 socket 超时" });
    }, 1_500);

    socket.setEncoding("utf8");
    socket.once("connect", () => {
      socket.write(
        encodeFrame({
          type: "hello",
          id: "doctor-hello",
          protocolVersion: PROTOCOL_VERSION,
          client: { name: "pipa-doctor", version: readPackageVersion() },
        }),
      );
    });
    socket.on("data", (chunk: string) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const frame = parseServerFrame(line);
          if (frame.type === "hello_ok") {
            finish({
              reachable: true,
              compatible: true,
              serverVersion: frame.serverVersion,
              protocolVersion: frame.protocolVersion,
              setup: frame.setup,
            });
            return;
          }
          if (frame.type === "res" && !frame.ok) {
            finish({
              reachable: true,
              compatible: false,
              serverProtocolVersion: parseServerProtocolVersion(frame.error),
              reason: frame.error.message,
            });
            return;
          }
        } catch {
          finish({ reachable: true, compatible: false, reason: "后台返回了无法解析的协议帧" });
          return;
        }
      }
    });
    socket.once("error", (err: NodeJS.ErrnoException) => {
      finish({ reachable: false, reason: err.code ?? err.message });
    });
    socket.once("close", () => {
      finish({ reachable: false, reason: "连接在握手完成前关闭" });
    });
  });
}

function inspectLockFile(file: string): { exists: boolean; pid?: number; alive?: boolean; mode?: string; corrupt?: boolean } {
  if (!existsSync(file)) return { exists: false };
  const raw = readFileSync(file, "utf8").trim();
  if (!raw) return { exists: true };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const pid = typeof parsed.pid === "number" ? parsed.pid : undefined;
    return {
      exists: true,
      pid,
      alive: pid !== undefined ? isPidAlive(pid) : undefined,
      mode: typeof parsed.mode === "string" ? parsed.mode : undefined,
    };
  } catch {
    return { exists: true, corrupt: true };
  }
}

function inspectJsonlSession(file: string): { totalLines: number; corruptLines: number } {
  const raw = readFileSync(file, "utf8");
  let totalLines = 0;
  let corruptLines = 0;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    totalLines++;
    try {
      JSON.parse(trimmed);
    } catch {
      corruptLines++;
    }
  }
  return { totalLines, corruptLines };
}

/**
 * 严格只读体检：检查配置来源、权限边界、锁占用、后台连通性、孤儿 outbox、无主/逾期侍决与毒会话。
 * 不建目录、不改权限、不写任何文件、不读取笔记正文或密钥明文。
 */
export async function runDoctor(opts: DoctorOptions = {}): Promise<DoctorReport> {
  const globalHome = resolve(expandHome(opts.globalHome ?? PIPA_HOME));
  const clock = new Clock(defaultConfig().timezone);
  const versions = {
    pipa: readPackageVersion(),
    bun: Bun.version,
    pi: piVersion(),
    protocol: PROTOCOL_VERSION,
  };
  const checks: DoctorCheck[] = [];

  // 1. 运行时与依赖版本
  checks.push({
    id: "runtime",
    label: "运行时版本",
    level: "ok",
    summary: `pipa ${versions.pipa} · Bun ${versions.bun} · pi ${versions.pi} · 协议 v${versions.protocol}`,
    details: versions,
  });

  // 2. 运行目录与 daemon 状态
  const runDir = join(globalHome, "run");
  let daemonRunning = false;
  if (!existsSync(runDir)) {
    checks.push({
      id: "run_dir",
      label: "运行目录",
      level: "ok",
      summary: "运行目录尚未创建（尚未启动过后台服务）",
      details: { path: runDir, exists: false },
    });
  } else {
    const st = lstatSync(runDir);
    const mode = st.mode & 0o777;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      checks.push({
        id: "run_dir",
        label: "运行目录",
        level: "error",
        summary: "运行路径不是普通目录（禁止符号链接）",
        details: { path: runDir },
      });
    } else if (mode !== 0o700) {
      checks.push({
        id: "run_dir",
        label: "运行目录",
        level: "error",
        summary: `运行目录权限过宽（当前 ${mode.toString(8).padStart(4, "0")}，应为 0700）`,
        details: { path: runDir, mode: mode.toString(8).padStart(4, "0") },
      });
    } else {
      checks.push({
        id: "run_dir",
        label: "运行目录",
        level: "ok",
        summary: `权限正常（0700）`,
        details: { path: runDir, mode: "0700" },
      });
    }

    const daemonLock = inspectLockFile(join(runDir, "daemon.lock"));
    const daemonMetaPath = join(runDir, "daemon.json");
    if (existsSync(daemonMetaPath)) {
      const metaRes = readJsonFile(daemonMetaPath);
      if (!metaRes.ok) {
        checks.push({
          id: "daemon",
          label: "后台服务",
          level: "error",
          summary: `daemon.json 无法解析：${metaRes.error}`,
        });
      } else {
        const meta = metaRes.data;
        const pid = typeof meta.pid === "number" ? meta.pid : undefined;
        const alive = isPidAlive(pid);
        const sock = typeof meta.socketPath === "string" ? meta.socketPath : undefined;
        const metaProto = typeof meta.protocolVersion === "number" ? meta.protocolVersion : undefined;
        if (!sock || opts.skipSocketProbe) {
          daemonRunning = alive;
          checks.push({
            id: "daemon",
            label: "后台服务",
            level: alive ? "ok" : "warn",
            summary: alive ? `PID ${pid} 存活（未探测 socket）` : `残留 daemon.json（PID ${pid ?? "-"} 已退出）`,
            details: { pid, alive, protocolVersion: metaProto },
          });
        } else {
          const probe = await probeDaemonSocket(sock);
          if (probe.reachable && probe.compatible) {
            daemonRunning = true;
            checks.push({
              id: "daemon",
              label: "后台服务",
              level: "ok",
              summary: `运行中（PID ${pid ?? "-"} · 协议 v${probe.protocolVersion} · ${probe.setup ? "待选 Vault" : "已就绪"}）`,
              details: { pid, alive, protocolVersion: probe.protocolVersion, serverVersion: probe.serverVersion, setup: probe.setup },
            });
          } else if (probe.reachable && !probe.compatible) {
            daemonRunning = true;
            checks.push({
              id: "daemon",
              label: "后台服务",
              level: "error",
              summary: `协议不兼容（后台 v${probe.serverProtocolVersion ?? "?"}，当前 CLI v${PROTOCOL_VERSION}）：${probe.reason}`,
              details: { pid, serverProtocolVersion: probe.serverProtocolVersion, clientProtocolVersion: PROTOCOL_VERSION },
            });
          } else {
            checks.push({
              id: "daemon",
              label: "后台服务",
              level: "warn",
              summary: alive
                ? `PID ${pid} 存活但 socket 不可达（${probe.reason}）`
                : `残留 daemon.json（PID ${pid ?? "-"} 已退出，socket 不可达）`,
              details: { pid, alive, reason: probe.reason },
            });
          }
        }
      }
    } else if (daemonLock.exists && daemonLock.alive) {
      checks.push({
        id: "daemon",
        label: "后台服务",
        level: "warn",
        summary: `daemon.lock 被 PID ${daemonLock.pid} 持有，但缺少 daemon.json（可能正在启动）`,
        details: daemonLock,
      });
    } else {
      checks.push({
        id: "daemon",
        label: "后台服务",
        level: "ok",
        summary: "当前未运行后台 daemon",
      });
    }
  }

  // 3. Vault 寻址与配置
  const discovered = discoverVault({
    cliArg: opts.vaultArg,
    envVault: opts.envVault,
    globalHome,
    cwd: opts.cwd,
  });

  if (!discovered) {
    checks.push({
      id: "vault",
      label: "Vault 寻址",
      level: "warn",
      summary: "未发现默认 Vault（可传入路径或先运行 pipa init / 桌面端首次引导）",
    });
    return {
      checkedAt: clock.stamp(),
      ok: checks.every((c) => c.level !== "error"),
      versions,
      globalHome,
      checks,
    };
  }

  const vaultPath = canonicalVaultPath(discovered.vault);
  const vaultExists = existsSync(vaultPath);
  const vaultId = vaultIdOf(vaultPath);
  const vaultInfo = { path: vaultPath, source: discovered.source, exists: vaultExists, vaultId };

  if (!vaultExists) {
    checks.push({
      id: "vault",
      label: "Vault 寻址",
      level: "error",
      summary: `Vault 目录不存在（来源：${discovered.source}）：${vaultPath}`,
      details: vaultInfo,
    });
    return {
      checkedAt: clock.stamp(),
      ok: false,
      versions,
      globalHome,
      vault: vaultInfo,
      checks,
    };
  }

  checks.push({
    id: "vault",
    label: "Vault 寻址",
    level: "ok",
    summary: `来源 ${discovered.source} · ${vaultPath}`,
    details: vaultInfo,
  });

  // 4. Vault 锁状态
  const vaultLockPath = join(runDir, "locks", `${vaultId}.lock`);
  const vaultLock = inspectLockFile(vaultLockPath);
  if (vaultLock.exists) {
    if (vaultLock.corrupt) {
      checks.push({
        id: "vault_lock",
        label: "Vault 锁",
        level: "warn",
        summary: "锁文件内容损坏（下次正常启动时会由 flock 重新写入）",
      });
    } else if (vaultLock.alive) {
      checks.push({
        id: "vault_lock",
        label: "Vault 锁",
        level: "ok",
        summary: `正由 PID ${vaultLock.pid}（${vaultLock.mode ?? "unknown"}）持有`,
        details: vaultLock,
      });
    } else if (vaultLock.pid !== undefined) {
      checks.push({
        id: "vault_lock",
        label: "Vault 锁",
        level: "warn",
        summary: `锁文件记录的 PID ${vaultLock.pid} 已退出（属无害残留，flock 已释放）`,
        details: vaultLock,
      });
    }
  }

  // 5. Vault 双层配置与权限（绝不输出任何密钥/令牌）
  const runtimeDir = vaultRuntimeDir(vaultPath);
  const yamlPath = join(vaultPath, "90-Meta", "pipa.yaml");
  const localJsonPath = join(runtimeDir, "local.json");
  const configIssues: string[] = [];
  if (!existsSync(yamlPath)) {
    configIssues.push("缺少 90-Meta/pipa.yaml");
  } else {
    try {
      Bun.YAML.parse(readFileSync(yamlPath, "utf8"));
    } catch (error) {
      configIssues.push(`90-Meta/pipa.yaml 语法错误：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  let localPermWarn = false;
  if (existsSync(localJsonPath)) {
    const localRes = readJsonFile(localJsonPath);
    if (!localRes.ok) {
      configIssues.push(`.pipa/local.json 无法解析：${localRes.error}`);
    } else {
      const mode = lstatSync(localJsonPath).mode & 0o777;
      if ((mode & 0o077) !== 0) localPermWarn = true;
    }
  }
  if (configIssues.length > 0) {
    checks.push({
      id: "config",
      label: "Vault 配置",
      level: "error",
      summary: configIssues.join("；"),
    });
  } else if (localPermWarn) {
    checks.push({
      id: "config",
      label: "Vault 配置",
      level: "warn",
      summary: ".pipa/local.json 权限过宽（建议收紧至 0600）",
    });
  } else {
    checks.push({
      id: "config",
      label: "Vault 配置",
      level: "ok",
      summary: `90-Meta/pipa.yaml 与 .pipa/local.json 校验通过`,
    });
  }

  // 6. Outbox 投递队列检查（纯只读）
  const outboxDir = join(runtimeDir, "outbox");
  if (existsSync(outboxDir)) {
    const entries = readdirSync(outboxDir);
    const pending = entries.filter((n) => n.endsWith(".json") && !n.includes(".tmp-"));
    const corrupt = entries.filter((n) => n.endsWith(".corrupt"));
    const temp = entries.filter((n) => n.includes(".tmp-"));
    if (corrupt.length > 0) {
      checks.push({
        id: "outbox",
        label: "Worker Outbox",
        level: "error",
        summary: `发现 ${corrupt.length} 份损坏终态文件（.corrupt），未投递 ${pending.length} 份`,
        details: { pending: pending.length, corrupt: corrupt.length, temp: temp.length },
      });
    } else if (pending.length > 0 || temp.length > 0) {
      checks.push({
        id: "outbox",
        label: "Worker Outbox",
        level: "warn",
        summary: `有 ${pending.length} 份未确认 Worker 终态报告${temp.length ? `、${temp.length} 份残留临时文件` : ""}（启动后台后将自动补送）`,
        details: { pending: pending.length, corrupt: 0, temp: temp.length },
      });
    } else {
      checks.push({
        id: "outbox",
        label: "Worker Outbox",
        level: "ok",
        summary: "无积压或损坏终态报告",
        details: { pending: 0, corrupt: 0, temp: 0 },
      });
    }
  } else {
    checks.push({
      id: "outbox",
      label: "Worker Outbox",
      level: "ok",
      summary: "无积压终态报告",
      details: { pending: 0, corrupt: 0, temp: 0 },
    });
  }

  // 7. state.json（待决、活跃派工、毒会话检查）
  const statePath = join(runtimeDir, "state.json");
  if (!existsSync(statePath)) {
    checks.push({
      id: "state",
      label: "内核状态账本",
      level: "ok",
      summary: "尚无 state.json（首次启动 Vault 后自动生成）",
    });
  } else {
    const stateRes = readJsonFile(statePath);
    if (!stateRes.ok) {
      checks.push({
        id: "state",
        label: "内核状态账本",
        level: "error",
        summary: `state.json 无法解析：${stateRes.error}`,
      });
    } else {
      const state = stateRes.data as unknown as Partial<State>;
      const decisions = Array.isArray(state.decisions) ? state.decisions : [];
      const assignments = Array.isArray(state.assignments) ? state.assignments : [];
      const nowStamp = clock.stamp();
      const pendingDecisions = decisions.filter((d) => d.status === "pending");
      const overdueDecisions = pendingDecisions.filter((d) => typeof d.timeoutAt === "string" && d.timeoutAt <= nowStamp);
      const orphanDecisions = pendingDecisions.filter((d) => d.taskId && !existsSync(join(vaultPath, "50-Tasks", `${d.taskId}.md`)));
      const activeAssignments = assignments.filter((a) => a.status === "running" || a.status === "queued");

      const stateWarns: string[] = [];
      if (overdueDecisions.length > 0) stateWarns.push(`${overdueDecisions.length} 条待决已过截止时间`);
      if (orphanDecisions.length > 0) stateWarns.push(`${orphanDecisions.length} 条待决关联任务笔记已不存在`);
      if (activeAssignments.length > 0 && !daemonRunning) {
        stateWarns.push(`${activeAssignments.length} 条运行/排队派工记录（后台未运行，下次启动将自动对账）`);
      }

      checks.push({
        id: "state",
        label: "内核状态账本",
        level: stateWarns.length > 0 ? "warn" : "ok",
        summary: stateWarns.length > 0
          ? stateWarns.join("；")
          : `待决 ${pendingDecisions.length} 条 · 活跃派工 ${activeAssignments.length} 条`,
        details: {
          pendingDecisions: pendingDecisions.length,
          overdueDecisions: overdueDecisions.length,
          orphanDecisions: orphanDecisions.length,
          activeAssignments: activeAssignments.length,
        },
      });

      // 8. Router 会话完整性检查（毒会话检测）
      const sessionFile = state.router?.sessionFile;
      if (!sessionFile) {
        checks.push({
          id: "router_session",
          label: "Router 会话",
          level: "ok",
          summary: "尚未记录 Router 会话文件",
        });
      } else if (!existsSync(sessionFile)) {
        checks.push({
          id: "router_session",
          label: "Router 会话",
          level: "warn",
          summary: "state.json 记录的 Router 会话文件不存在（下次启动会自动新建会话）",
          details: { exists: false },
        });
      } else {
        const scan = inspectJsonlSession(sessionFile);
        if (scan.corruptLines > 0) {
          checks.push({
            id: "router_session",
            label: "Router 会话",
            level: "error",
            summary: `检测到 ${scan.corruptLines}/${scan.totalLines} 行损坏 JSONL（毒会话），建议轮换或归档该会话文件`,
            details: scan,
          });
        } else {
          checks.push({
            id: "router_session",
            label: "Router 会话",
            level: "ok",
            summary: `会话文件正常（${scan.totalLines} 条记录）`,
            details: scan,
          });
        }
      }
    }
  }

  return {
    checkedAt: clock.stamp(),
    ok: checks.every((c) => c.level !== "error"),
    versions,
    globalHome,
    vault: vaultInfo,
    checks,
  };
}

/** 将体检报告格式化为终端可读文本。 */
export function formatDoctorReport(report: DoctorReport): string {
  const icon = (level: DoctorLevel) => (level === "ok" ? "✓" : level === "warn" ? "!" : "✕");
  const lines = [
    `pipa doctor · ${report.checkedAt}`,
    "",
    ...report.checks.map((c) => `  ${icon(c.level)} [${c.label}] ${c.summary}`),
    "",
    report.ok ? "结论：未发现阻断性异常。" : "结论：存在需要处理的错误项（上方标记 ✕）。",
  ];
  return lines.join("\n");
}
