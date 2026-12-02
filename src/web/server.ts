import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { Audit } from "../audit.ts";
import type { Bus } from "../bus.ts";
import type { Clock } from "../clock.ts";
import { connectorAuthorized, type Config, type NotifyChannelConfig } from "../config.ts";
import { type ConnectorDef, loadConnectors, normalizeConnectorDef, runConnector, saveConnectors } from "../connectors.ts";
import { piVersion } from "../host.ts";
import type { Kernel } from "../kernel.ts";
import { notifyChannelView, parseWebhookUrl, sendTestNotification } from "../notify.ts";
import { containsPath, findPackageRoot, scopedPath } from "../paths.ts";
import { isMetaTarget, listProposals, readMetaDoc, resolveProposal, saveMetaDoc } from "../proposals.ts";
import { ALL_TOOLS, type RoleSaveInput } from "../roles.ts";
import type { Scheduler } from "../scheduler.ts";
import type { Store } from "../state.ts";
import { TASKS_DIR, artifactDir, findNote, listNotes } from "../vault.ts";
import type { ConnectorView, ProposalsInfo, StateSnapshot, SystemInfo, TaskDetail, TaskView } from "./contract.ts";

export interface ServerDeps {
  config: Config;
  clock: Clock | (() => Clock);
  bus: Bus;
  store: Store | (() => Store);
  /** boot 之前内核还不存在，所以用 getter——闭包捕获的旧 undefined 不会自己更新。 */
  kernel: () => Kernel | undefined;
  scheduler: () => Scheduler | undefined;
  connectors: () => { list: ConnectorDef[]; error?: string };
  reloadConnectors?: () => void;
  saveConfig?: (patch: Partial<Config>) => Config;
  /** 测试可注入自定义 fetch，避免碰真实网络。 */
  fetchFn?: typeof fetch;
  /** 首次设置：接收 vault 路径后由 main 落骨架、存配置、启动内核。失败时抛错。 */
  onSetup: (vault: string) => Promise<void>;
  /** 审计日志：页面上直接发起的动作在这里记；经内核的（改状态、派工、回答）由内核记。 */
  audit: Audit | (() => Audit);
  /** 测试注入前端产物目录；省略时用仓库里的 web-dist。 */
  webDist?: string;
}


function listFiles(root: string, prefix = ""): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(join(root, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

export function startServer(deps: ServerDeps): ReturnType<typeof Bun.serve> {
  const { config, bus } = deps;
  // 每次请求都取当前值：首次 setup 后实例会切换到新 Vault 的 .pipa/ 目录。
  const getClock = () => (typeof deps.clock === "function" ? deps.clock() : deps.clock);
  const getStore = () => (typeof deps.store === "function" ? deps.store() : deps.store);
  const getAudit = () => (typeof deps.audit === "function" ? deps.audit() : deps.audit);
  const kernel = () => deps.kernel();
  const scheduler = () => deps.scheduler();
  const app = new Hono();

  const vault = () => config.vault!;

  const snapshot = async (): Promise<StateSnapshot> => {
    const s = getStore().get();
    const clock = getClock();
    if (!config.vault) {
      return {
        setup: true,
        timezone: config.timezone,
        now: clock.stamp(),
        today: clock.date(),
        tasks: [],
        decisions: [],
        assignments: [],
        schedules: [],
        connectors: [],
        system: { bun: Bun.version, pi: piVersion(), routerBusy: false, maxWorkers: config.maxWorkers, roles: [] },
      };
    }
    const today = clock.date();
    const tasks: TaskView[] = listNotes(join(vault(), TASKS_DIR)).map((n) => ({
      id: String(n.meta.id ?? n.name.replace(/\.md$/, "")),
      title: String(n.meta.title ?? n.name),
      status: String(n.meta.status ?? ""),
      priority: n.meta.priority ? String(n.meta.priority) : undefined,
      planned: n.meta.planned ? String(n.meta.planned) : undefined,
      role: n.meta.role ? String(n.meta.role) : undefined,
      source: n.meta.source ? String(n.meta.source) : undefined,
      sourceId: n.meta.source_id ? String(n.meta.source_id) : undefined,
      url: n.meta.source_url ? String(n.meta.source_url) : undefined,
      updated: n.meta.updated ? String(n.meta.updated) : undefined,
      created: n.meta.created ? String(n.meta.created) : undefined,
      ...(Array.isArray(n.meta.blocked_by) && n.meta.blocked_by.length ? { blockedBy: n.meta.blocked_by.filter((x): x is string => typeof x === "string") } : {}),
      ...(n.meta.allow_worker_done === true ? { allowWorkerDone: true } : {}),
    }));
    const pendingFirst = (a: { status: string; createdAt: string }, b: { status: string; createdAt: string }) =>
      Number(b.status === "pending") - Number(a.status === "pending") || Date.parse(b.createdAt) - Date.parse(a.createdAt);
    const connectorsView: ConnectorView[] = deps.connectors().list.map((def) => {
      const authorized = connectorAuthorized(config, def.id, def.run);
      return {
        id: def.id,
        run: def.run,
        ...(def.items ? { items: def.items } : {}),
        map: def.map,
        ...(def.if ? { if: def.if } : {}),
        ...(def.timeoutSeconds !== undefined ? { timeoutSeconds: def.timeoutSeconds } : {}),
        authorized,
        health: authorized ? s.connectors[def.id] : { fails: 0, skipped: "未在本机授权" },
      };
    });
    const active = s.assignments.filter((a) => a.status === "running" || a.status === "queued");
    const recent = s.assignments.filter((a) => a.status !== "running" && a.status !== "queued").slice(-20).reverse();
    const system: SystemInfo = {
      bun: Bun.version,
      pi: piVersion(),
      model: await kernel()?.modelLabel(),
      routerBusy: kernel()?.isRouterBusy() ?? false,
      maxWorkers: config.maxWorkers,
      roles: kernel()?.rolesList() ?? [],
      scheduleError: scheduler()?.errorText(),
      connectorError: deps.connectors().error,
    };
    return {
      setup: false,
      vault: vault(),
      timezone: config.timezone,
      now: clock.stamp(),
      today,
      tasks,
      decisions: [...s.decisions].sort(pendingFirst),
      assignments: [...active, ...recent],
      schedules: scheduler()?.info() ?? [],
      connectors: connectorsView,
      system,
    };
  };

  // 本地访问的防护：令牌 + Host/Origin 校验。只绑定回环地址这件事由 main 保证。
  app.use("/api/*", async (c, next) => {
    const host = c.req.header("host") ?? "";
    const origin = c.req.header("origin");
    const expected = new Set([`127.0.0.1:${config.port}`, `localhost:${config.port}`, "[::1]:" + config.port]);
    if (!expected.has(host)) return c.text("forbidden host", 403);
    if (origin) {
      let originHost: string;
      try {
        originHost = new URL(origin).host;
      } catch {
        return c.text("forbidden origin", 403);
      }
      if (!expected.has(originHost)) return c.text("forbidden origin", 403);
    }
    const urlToken = c.req.method === "GET" && c.req.path === "/api/events" ? c.req.query("token") : undefined;
    const token = c.req.header("authorization")?.replace(/^Bearer /, "") ?? urlToken ?? "";
    if (token !== config.token) return c.json({ error: "invalid token" }, 401);
    await next();
  });

  const param = (c: Context, name: string): string => String(c.req.param(name));

  /** 路由回调统一包一层：出错时如实把错误带回页面，而不是让进程挂掉。 */
  const handler = (fn: (c: Context) => Response | Promise<Response>) => async (c: Context): Promise<Response> => {
    try {
      return await fn(c);
    } catch (error) {
      return Response.json({ error: String((error as Error)?.message ?? error) }, { status: 400 });
    }
  };

  app.get("/api/state", handler(async () => Response.json(await snapshot())));

  // 审计日志的只读视图，给设置页看。一次最多 500 条。
  app.get("/api/audit", handler((c) => {
    const limit = Math.min(500, Math.max(1, Number(c.req.query("limit")) || 100));
    return Response.json({ events: getAudit().tail(limit) });
  }));

  app.post(
    "/api/setup",
    handler(async (c) => {
      const body = (await c.req.json()) as { vault?: string };
      if (!body.vault?.trim()) throw new Error("请填写 vault 目录");
      await deps.onSetup(body.vault.trim());
      getAudit().add("human", "setup");
      return Response.json({ ok: true });
    }),
  );

  app.get("/api/tasks/:id", handler((c) => {
    const id = param(c, "id");
    const note = findNote(vault(), id);
    if (!note) throw new Error(`找不到任务 ${id}`);
    let root: string;
    try { root = scopedPath(vault(), artifactDir(vault(), id)); } catch { throw new Error("产物目录不可用"); }
    const assignments = getStore().get().assignments;
    const detail: TaskDetail = {
      path: note.path,
      meta: note.meta,
      body: note.body,
      assignments: assignments.filter((a) => a.taskId === id).slice(-20).reverse(),
      artifacts: listFiles(root),
      running: !!kernel() && assignments.some((a) => a.taskId === id && a.status === "running"),
    };
    return Response.json(detail);
  }));

  app.get("/api/tasks/:id/transcript", handler((c) => Response.json({ items: kernel()?.taskTranscript(param(c, "id")) ?? [] })));

  app.get("/api/tasks/:id/artifacts/:path{.+}", handler((c) => {
    const id = param(c, "id");
    const root = artifactDir(vault(), id);
    const file = resolve(root, param(c, "path"));
    if (file === root || !containsPath(root, file)) throw new Error("路径越界");
    const safe = scopedPath(vault(), file);
    if (!existsSync(safe)) return c.json({ error: "产物不存在" }, 404);
    const stat = statSync(safe);
    if (!stat.isFile() || stat.nlink !== 1) return c.json({ error: "产物不是独立的普通文件" }, 404);
    const filename = encodeURIComponent(basename(file)).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16)}`);
    return new Response(Bun.file(safe), { headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename*=UTF-8''${filename}`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    } });
  }));

  app.post("/api/tasks", handler(async (c) => {
    const body = (await c.req.json()) as { title?: string; instructions?: string; priority?: string; body?: string; dispatch?: boolean; allowWorkerDone?: boolean };
    if (!body.title?.trim()) throw new Error("请填写标题");
    const k = kernel();
    if (!k) throw new Error("内核还没有就绪");
    const note = await k.createTask({ title: body.title.trim(), instructions: body.instructions, priority: body.priority, body: body.body, allowWorkerDone: body.allowWorkerDone === true });
    if (body.dispatch) {
      await k.dispatch(String(note.meta.id), { instructions: body.instructions?.trim() || "请先读任务笔记，完成它。", fresh: true }, "human");
    }
    return Response.json({ id: note.meta.id });
  }));

  app.post("/api/tasks/:id/options", handler(async (c) => {
    const body = (await c.req.json()) as { allowWorkerDone?: boolean };
    const k = kernel();
    if (!k) throw new Error("内核还没有就绪");
    if (typeof body.allowWorkerDone !== "boolean") throw new Error("请提供有效的任务选项");
    return Response.json(await k.setTask(param(c, "id"), { allow_worker_done: body.allowWorkerDone ? true : null }, "human"));
  }));

  app.post("/api/tasks/:id/status", handler(async (c) => {
    const body = (await c.req.json()) as { status?: string };
    if (!body.status) throw new Error("请给 status");
    return Response.json(await kernel()?.setTask(param(c, "id"), { status: body.status }, "human") ?? (() => { throw new Error("内核还没有就绪"); })());
  }));

  app.post("/api/tasks/:id/dispatch", handler(async (c) => {
    const body = (await c.req.json()) as { instructions?: string; role?: string; fresh?: boolean };
    const kd = kernel();
    if (!kd) throw new Error("内核还没有就绪");
    return Response.json(await kd.dispatch(param(c, "id"), { instructions: body.instructions?.trim() || "请先读任务笔记，继续完成它。", role: body.role, fresh: body.fresh }, "human"));
  }));

  app.post("/api/tasks/:id/abort", handler((c) => {
    const ka = kernel();
    if (!ka?.abortTask(param(c, "id"))) throw new Error("这个任务没有在跑的 Worker");
    return Response.json({ ok: true });
  }));

  app.post("/api/tasks/:id/message", handler(async (c) => {
    const body = (await c.req.json()) as { text?: string };
    if (!body.text?.trim()) throw new Error("请填写内容");
    const km = kernel();
    if (!km?.workerMessage(param(c, "id"), body.text.trim())) throw new Error("这个任务没有在跑的 Worker");
    return Response.json({ ok: true });
  }));

  app.post("/api/decisions/:id/answer", handler(async (c) => {
    const body = (await c.req.json()) as { answer?: unknown };
    const kr = kernel();
    if (!kr) throw new Error("内核还没有就绪");
    return Response.json(kr.answer(param(c, "id"), body.answer));
  }));

  app.get("/api/router", handler(async () => Response.json({
    busy: kernel()?.isRouterBusy() ?? false,
    model: await kernel()?.modelLabel(),
    commands: kernel()?.routerCommands() ?? [],
    contextUsage: kernel()?.routerContextUsage(),
    transcript: kernel()?.routerTranscript() ?? [],
  })));

  app.post("/api/router/abort", handler(() => {
    if (!kernel()?.abortRouter()) throw new Error("Router 当前没有在跑");
    return Response.json({ ok: true });
  }));

  app.post("/api/router/rotate", handler(async () => {
    const k = kernel();
    if (!k) throw new Error("内核还没有就绪");
    const rotated = await k.rotateRouter("人手动触发");
    if (!rotated) throw new Error("Router 当前正忙，请空闲后再轮换");
    return Response.json({ ok: true });
  }));

  app.get("/api/models", handler(async () => {
    const k = kernel();
    if (!k) throw new Error("内核还没有就绪");
    return Response.json(await k.listModels());
  }));

  app.get("/api/roles", handler(() => {
    const k = kernel();
    if (!k) throw new Error("内核还没有就绪");
    return Response.json({ roles: k.roleDetails(), skills: k.availableSkills(), tools: [...ALL_TOOLS] });
  }));

  app.put("/api/roles/:name", handler(async (c) => {
    const k = kernel();
    if (!k) throw new Error("内核还没有就绪");
    const body = (await c.req.json()) as Partial<RoleSaveInput>;
    const role = k.saveRole({ ...body, name: param(c, "name") });
    return Response.json({ role });
  }));

  app.delete("/api/roles/:name", handler((c) => {
    const k = kernel();
    if (!k) throw new Error("内核还没有就绪");
    k.deleteRole(param(c, "name"));
    return Response.json({ ok: true });
  }));

  app.post("/api/router/model", handler(async (c) => {
    const body = (await c.req.json()) as { ref?: string };
    if (!body.ref?.trim()) throw new Error("请给模型 ref（provider/model）");
    const krm = kernel();
    if (!krm) throw new Error("内核还没有就绪");
    getAudit().add("human", "router.model", { ref: body.ref.trim() });
    await krm.setRouterModel(body.ref.trim());
    return Response.json({ ok: true });
  }));

  app.post("/api/router/message", handler(async (c) => {
    const body = (await c.req.json()) as { text?: string; mode?: "steer" | "auto" };
    if (!body.text?.trim()) throw new Error("请填写内容");
    const krm = kernel();
    if (!krm) throw new Error("内核还没有就绪");
    krm.routerMessage(body.text.trim(), body.mode ?? "auto");
    return Response.json({ ok: true });
  }));

  app.post("/api/schedules/:id/run", handler((c) => {
    const sr = scheduler();
    if (!sr?.runNow(param(c, "id"))) throw new Error("没有这个日程");
    return Response.json({ ok: true });
  }));

  app.post("/api/schedules/:id/toggle", handler(async (c) => {
    const body = (await c.req.json()) as { disabled?: boolean };
    scheduler()?.setDisabled(param(c, "id"), body.disabled === true);
    getAudit().add("human", "schedule.toggle", { id: param(c, "id"), disabled: body.disabled === true });
    return Response.json({ ok: true });
  }));

  app.post("/api/connectors/:id/run", handler(async (c) => {
    const def = deps.connectors().list.find((x) => x.id === param(c, "id"));
    if (!def) throw new Error("没有这个来源");
    if (!connectorAuthorized(config, def.id, def.run)) throw new Error("这个来源未在本机授权");
    const audit = getAudit();
    audit.add("human", "connector.run", { id: def.id });
    const result = await runConnector(def, { vault: vault(), clock: getClock(), state: getStore(), bus, audit });
    return Response.json(result);
  }));

  const persistConfig = (patch: Partial<Config>) => {
    if (deps.saveConfig) return deps.saveConfig(patch);
    Object.assign(config, patch);
    return config;
  };

  app.put("/api/connectors/:id", handler(async (c) => {
    if (!config.vault) throw new Error("尚未指定 vault");
    const id = param(c, "id");
    const body = (await c.req.json()) as Partial<ConnectorDef> & { authorize?: boolean };
    const next = normalizeConnectorDef({
      id,
      run: String(body.run ?? ""),
      items: body.items,
      if: body.if,
      timeoutSeconds: body.timeoutSeconds,
      map: {
        id: String(body.map?.id ?? ""),
        title: String(body.map?.title ?? ""),
        url: body.map?.url,
        time: body.map?.time,
      },
    });
    const current = loadConnectors(vault()).connectors;
    const idx = current.findIndex((item) => item.id === id);
    const updated = idx >= 0 ? current.map((item, i) => (i === idx ? next : item)) : [...current, next];
    const file = saveConnectors(vault(), updated);
    const audit = getAudit();
    audit.noteSelfWrite(file);
    audit.add("human", "connector.save", { id });
    if (body.authorize === true) {
      const grants = { ...(config.trustedConnectors ?? {}), [next.id]: next.run };
      persistConfig({ trustedConnectors: grants });
      audit.add("human", "connector.authorize", { id: next.id, authorized: true });
    }
    deps.reloadConnectors?.();
    bus.emit("state", undefined);
    return Response.json({ ok: true, connector: next });
  }));

  app.delete("/api/connectors/:id", handler((c) => {
    if (!config.vault) throw new Error("尚未指定 vault");
    const id = param(c, "id");
    const current = loadConnectors(vault()).connectors;
    const updated = current.filter((item) => item.id !== id);
    if (updated.length === current.length) throw new Error(`找不到来源 ${id}`);
    const file = saveConnectors(vault(), updated);
    const audit = getAudit();
    audit.noteSelfWrite(file);
    audit.add("human", "connector.delete", { id });
    if (config.trustedConnectors && Object.hasOwn(config.trustedConnectors, id)) {
      const grants = { ...config.trustedConnectors };
      delete grants[id];
      persistConfig({ trustedConnectors: grants });
    }
    deps.reloadConnectors?.();
    bus.emit("state", undefined);
    return Response.json({ ok: true });
  }));

  app.post("/api/connectors/:id/authorize", handler(async (c) => {
    const id = param(c, "id");
    const def = deps.connectors().list.find((x) => x.id === id);
    if (!def) throw new Error("没有这个来源");
    const body = (await c.req.json()) as { authorized?: boolean };
    if (typeof body.authorized !== "boolean") throw new Error("请指定 authorized 布尔值");
    const grants = { ...(config.trustedConnectors ?? {}) };
    if (body.authorized) grants[def.id] = def.run;
    else delete grants[def.id];
    persistConfig({ trustedConnectors: grants });
    getAudit().add("human", "connector.authorize", { id: def.id, authorized: body.authorized });
    bus.emit("state", undefined);
    return Response.json({ ok: true, authorized: body.authorized });
  }));

  // ---------- 提案与规则/记忆（人经 Web 审阅并原子应用） ----------

  app.get("/api/proposals", handler(() => {
    if (!config.vault) throw new Error("尚未指定 vault");
    const info: ProposalsInfo = {
      proposals: listProposals(vault(), getClock()),
      runbook: readMetaDoc(vault(), "runbook"),
      memory: readMetaDoc(vault(), "memory"),
    };
    return Response.json(info);
  }));

  app.put("/api/meta/:target", handler(async (c) => {
    if (!config.vault) throw new Error("尚未指定 vault");
    const target = param(c, "target");
    if (!isMetaTarget(target)) throw new Error("只允许编辑 runbook 或 memory");
    const body = (await c.req.json()) as { content?: string };
    if (typeof body.content !== "string") throw new Error("请提供文档内容");
    const path = saveMetaDoc(vault(), target, body.content);
    const audit = getAudit();
    audit.noteSelfWrite(path);
    audit.add("human", "meta.save", { target, chars: body.content.length });
    return Response.json({ ok: true });
  }));

  app.post("/api/proposals/:name/resolve", handler(async (c) => {
    if (!config.vault) throw new Error("尚未指定 vault");
    const name = param(c, "name");
    const body = (await c.req.json()) as { action?: "apply" | "dismiss"; target?: string; content?: string };
    if (body.action !== "apply" && body.action !== "dismiss") throw new Error("action 只能是 apply 或 dismiss");
    const target = body.target && isMetaTarget(body.target) ? body.target : undefined;
    const result = resolveProposal(vault(), name, { action: body.action, target, content: body.content });
    const audit = getAudit();
    if (result.targetPath) audit.noteSelfWrite(result.targetPath);
    audit.add("human", body.action === "apply" ? "proposal.apply" : "proposal.dismiss", { name, ...(target ? { target } : {}) });
    return Response.json({ ok: true });
  }));

  // ---------- 任务归档 ----------

  app.post("/api/tasks/archive", handler(async (c) => {
    const k = kernel();
    if (!k) throw new Error("内核还没有就绪");
    const body = (await c.req.json().catch(() => ({}))) as { olderThanDays?: number };
    const days = typeof body.olderThanDays === "number" && Number.isFinite(body.olderThanDays) ? Math.max(0, Math.round(body.olderThanDays)) : 30;
    const archived = k.archiveTasks(days, "human");
    return Response.json({ archived, count: archived.length });
  }));

  // ---------- 推送通道配置（仅落 .pipa/local.json，不进 vault 同步目录与日志） ----------

  app.get("/api/config/notify", handler(() => Response.json(notifyChannelView(config.notify))));

  app.put("/api/config/notify", handler(async (c) => {
    const body = (await c.req.json()) as { enabled?: boolean; webhookUrl?: string | null; levels?: string[] };
    const prev = config.notify ?? { enabled: false };
    let webhookUrl = prev.webhookUrl;
    if (body.webhookUrl === null || body.webhookUrl === "") {
      webhookUrl = undefined;
    } else if (typeof body.webhookUrl === "string") {
      parseWebhookUrl(body.webhookUrl);
      webhookUrl = body.webhookUrl.trim();
    }
    const levels = Array.isArray(body.levels)
      ? body.levels.filter((lv): lv is "info" | "ask" | "urgent" => lv === "info" || lv === "ask" || lv === "urgent")
      : (prev.levels ?? ["ask", "urgent"]);
    const enabled = typeof body.enabled === "boolean" ? body.enabled : prev.enabled;
    if (enabled && !webhookUrl) throw new Error("启用推送前请先配置 Webhook 地址");
    const notify: NotifyChannelConfig = {
      enabled,
      ...(webhookUrl ? { webhookUrl } : {}),
      levels: levels.length ? levels : ["ask", "urgent"],
    };
    persistConfig({ notify });
    getAudit().add("human", "notify.config", { enabled: notify.enabled, levels: notify.levels });
    return Response.json(notifyChannelView(notify));
  }));

  app.post("/api/config/notify/test", handler(async () => {
    await sendTestNotification(config.notify, getClock(), deps.fetchFn);
    getAudit().add("human", "notify.test");
    return Response.json({ ok: true });
  }));

  // 一条 SSE 承载全部事件；EventSource 不能带请求头，令牌走查询参数。
  app.get("/api/events", (c) =>
    streamSSE(c, async (s) => {
      const off = bus.on((event) => {
        void s.writeSSE({ data: JSON.stringify(event) }).catch(() => off());
      });
      // 心跳要短于 idleTimeout：SSE 没有事件的窗口期靠它保活，否则连接会被掐掉。
      const beat = setInterval(() => void s.writeSSE({ data: ":" }).catch(() => {}), 15_000);
      s.onAbort(() => {
        off();
        clearInterval(beat);
      });
      await new Promise<void>(() => {});
    }),
  );

  // 静态资源：SPA 的产物在 web-dist（index 壳 + assets），全部由 Bun.file 按 MIME 提供。
  // 非 /api 的 GET 一律落到静态文件或 _shell.html（深链刷新不 404）；/api 路由在上面已注册。
  const webDist = deps.webDist ?? join(findPackageRoot(import.meta.url), "web-dist");
  const serveFile = (pathname: string): Response => {
    const clean = decodeURIComponent(pathname).replace(/\0/g, "")
    const file = resolve(webDist, `.${clean}`)
    if (file !== webDist && containsPath(webDist, file)) {
      try {
        const safe = scopedPath(webDist, file);
        if (existsSync(safe) && statSync(safe).isFile()) return new Response(Bun.file(safe))
      } catch { /* 非静态目标，走 SPA 回退。 */ }
    }
    return new Response(Bun.file(join(webDist, "_shell.html")))
  }
  app.get("*", (c) => serveFile(new URL(c.req.url).pathname))

  // idleTimeout 要长于 SSE 心跳（15s），否则空闲的长连接每 10 秒被默认值掐断后重连刷屏。
  return Bun.serve({ port: config.port, hostname: config.host, fetch: app.fetch, idleTimeout: 60 });
}
