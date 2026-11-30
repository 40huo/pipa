import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { Audit } from "../audit.ts";
import type { Bus } from "../bus.ts";
import type { Clock } from "../clock.ts";
import { connectorAuthorized, type Config } from "../config.ts";
import type { ConnectorDef } from "../connectors.ts";
import { runConnector } from "../connectors.ts";
import type { Kernel } from "../kernel.ts";
import { containsPath, scopedPath } from "../paths.ts";
import { ALL_TOOLS, type RoleSaveInput } from "../roles.ts";
import type { Scheduler } from "../scheduler.ts";
import type { Store } from "../state.ts";
import { TASKS_DIR, artifactDir, findNote, listNotes } from "../vault.ts";
import type { ConnectorView, StateSnapshot, SystemInfo, TaskDetail, TaskView } from "./contract.ts";

export interface ServerDeps {
  config: Config;
  clock: Clock;
  bus: Bus;
  store: Store;
  /** boot 之前内核还不存在，所以用 getter——闭包捕获的旧 undefined 不会自己更新。 */
  kernel: () => Kernel | undefined;
  scheduler: () => Scheduler | undefined;
  connectors: () => { list: ConnectorDef[]; error?: string };
  /** 首次设置：接收 vault 路径后由 main 落骨架、存配置、启动内核。失败时抛错。 */
  onSetup: (vault: string) => Promise<void>;
  /** 审计日志：页面上直接发起的动作在这里记；经内核的（改状态、派工、回答）由内核记。 */
  audit: Audit;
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

function piVersion(): string {
  try {
    const pkg = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "package.json");
    return String(JSON.parse(String(readFileSync(pkg))).version ?? "unknown");
  } catch {
    return "unknown";
  }
}

export function startServer(deps: ServerDeps): ReturnType<typeof Bun.serve> {
  const { config, clock, bus, store } = deps;
  // 每次请求都取当前值：内核是首次设置之后才创建的。
  const kernel = () => deps.kernel();
  const scheduler = () => deps.scheduler();
  const app = new Hono();

  const vault = () => config.vault!;

  const snapshot = async (): Promise<StateSnapshot> => {
    const s = store.get();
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
    }));
    const pendingFirst = (a: { status: string; createdAt: string }, b: { status: string; createdAt: string }) =>
      Number(b.status === "pending") - Number(a.status === "pending") || Date.parse(b.createdAt) - Date.parse(a.createdAt);
    const connectorsView: ConnectorView[] = deps.connectors().list.map((def) => ({
      id: def.id,
      run: def.run,
      if: def.if,
      health: connectorAuthorized(config, def.id, def.run) ? s.connectors[def.id] : { fails: 0, skipped: "未在本机授权" },
    }));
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
    if (origin && !expected.has(new URL(origin).host)) return c.text("forbidden origin", 403);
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
    return Response.json({ events: deps.audit.tail(limit) });
  }));

  app.post(
    "/api/setup",
    handler(async (c) => {
      const body = (await c.req.json()) as { vault?: string };
      if (!body.vault?.trim()) throw new Error("请填写 vault 目录");
      await deps.onSetup(body.vault.trim());
      deps.audit.add("human", "setup");
      return Response.json({ ok: true });
    }),
  );

  app.get("/api/tasks/:id", handler((c) => {
    const id = param(c, "id");
    const note = findNote(vault(), id);
    if (!note) throw new Error(`找不到任务 ${id}`);
    let root: string;
    try { root = scopedPath(vault(), artifactDir(vault(), id)); } catch { throw new Error("产物目录不可用"); }
    const detail: TaskDetail = {
      path: note.path,
      meta: note.meta,
      body: note.body,
      assignments: store.get().assignments.filter((a) => a.taskId === id).slice(-20).reverse(),
      artifacts: listFiles(root),
      running: !!kernel && store.get().assignments.some((a) => a.taskId === id && a.status === "running"),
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
    const body = (await c.req.json()) as { title?: string; instructions?: string; priority?: string; body?: string; dispatch?: boolean };
    if (!body.title?.trim()) throw new Error("请填写标题");
    const k = kernel();
    if (!k) throw new Error("内核还没有就绪");
    const note = await k.createTask({ title: body.title.trim(), instructions: body.instructions, priority: body.priority, body: body.body });
    if (body.dispatch) {
      await k.dispatch(String(note.meta.id), { instructions: body.instructions?.trim() || "请先读任务笔记，完成它。", fresh: true }, "human");
    }
    return Response.json({ id: note.meta.id });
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
    deps.audit.add("human", "router.model", { ref: body.ref.trim() });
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
    deps.audit.add("human", "schedule.toggle", { id: param(c, "id"), disabled: body.disabled === true });
    return Response.json({ ok: true });
  }));

  app.post("/api/connectors/:id/run", handler(async (c) => {
    const def = deps.connectors().list.find((x) => x.id === param(c, "id"));
    if (!def) throw new Error("没有这个来源");
    if (!connectorAuthorized(config, def.id, def.run)) throw new Error("这个来源未在本机授权");
    deps.audit.add("human", "connector.run", { id: def.id });
    const result = await runConnector(def, { vault: vault(), clock, state: store, bus, audit: deps.audit });
    return Response.json(result);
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
  const webDist = deps.webDist ?? join(dirname(fileURLToPath(import.meta.url)), "..", "..", "web-dist");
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
