// 单机自托管 Bun HTTP + 全局 SSE + 远端 Runner WebSocket + Web SPA 统一入口（PiPa v3）
// - 仅绑回环地址，所有写 RPC 经过 clientMutationId 持久化幂等去重
// - 托管 web-dist/ 静态产物（真实路径 + 禁止符号链接逃逸校验）与 /api/export 数据主权导出
import { PIPA_DISPLAY_VERSION, PIPA_VERSION } from "@pipa/protocol";
import { parseAllowedHosts, sha256Hex, verifyBearerAuth } from "@pipa/core";
import {
  ExternalIngressService,
  normalizeDingtalkCardCallback,
  normalizeDingtalkEvent,
  normalizeFeishuCardCallback,
  normalizeFeishuEvent,
  normalizeGenericWebhook,
  normalizeTelegramCallbackQuery,
  normalizeTelegramUpdate,
  resolveEmailProjectSlug,
  verifyDingtalkTimestampSign,
  verifyFeishuSignature,
  verifyFeishuToken,
  verifyHmacSha256,
  verifyTelegramSecretToken,
} from "@pipa/connectors";
import { BunSandboxHost, FsBlobStore } from "@pipa/platform/bun";
import { parseAcpConfig } from "@pipa/runtime";
import type { Server, WebSocketHandler } from "bun";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { registerAttachmentRoutes } from "./attachments-http.ts";
import { buildExportBundle, buildExportTarGz } from "./export.ts";
import { acquireDataDirLock } from "./data-dir-lock.ts";
import { PipaLocalOrchestrator } from "./orchestrator.ts";
import type { RunnerWsData } from "./runner-hub.ts";
import { BunDaemonSseHub } from "./sse-hub.ts";
import { createRpcHandler } from "./rpc/router.ts";

export interface BunDaemonAppOptions {
  masterSecret?: string;
  feishuVerificationToken?: string;
  feishuEncryptKey?: string;
  dingtalkSecret?: string;
  telegramSecret?: string;
  webhookSecret?: string;
  emailWebhookSecret?: string;
  defaultModelLabel?: string;
  hasRealModel?: boolean;
  fetchImpl?: typeof fetch;
  /** 可选前端静态产物目录（默认项目根 web-dist） */
  staticDir?: string;
  /** 可选全局 SSE 事件中心（由 createBunDaemonServer 注入） */
  sseHub?: BunDaemonSseHub;
  /** 可选 SSE 心跳间隔（毫秒，默认 22s） */
  heartbeatIntervalMs?: number;
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

/** 校验静态文件真实路径，禁止目录穿越与符号链接逃逸 */
async function resolveSafeStaticFile(rootDir: string, reqPath: string): Promise<string | null> {
  const cleanRel = reqPath.replace(/^\/+/, "");
  if (cleanRel.includes("..") || cleanRel.includes("\0") || cleanRel.includes("\\")) {
    return null;
  }
  let realRoot: string;
  try {
    realRoot = await realpath(rootDir);
  } catch {
    return null;
  }
  const candidate = resolve(realRoot, cleanRel || "index.html");
  if (candidate !== realRoot && !candidate.startsWith(`${realRoot}/`)) {
    return null;
  }
  try {
    let current = realRoot;
    for (const segment of cleanRel.split("/").slice(0, -1)) {
      current = join(current, segment);
      if ((await lstat(current)).isSymbolicLink()) return null;
    }
    const st = await lstat(candidate);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const realTarget = await realpath(candidate);
    if (!realTarget.startsWith(`${realRoot}/`)) return null;
    return realTarget;
  } catch {
    return null;
  }
}

export function createBunDaemonApp(
  orch: PipaLocalOrchestrator,
  opts: BunDaemonAppOptions = {},
): Hono {
  const app = new Hono();

  // 下载和事件订阅都兼容 URL 令牌，RPC 仍只接受请求头。
  function authorized(c: Context) {
    const token = c.req.query("token");
    const header = c.req.header("authorization") ?? (token ? "Bearer " + token : null);
    return verifyBearerAuth(header, opts.masterSecret);
  }

  const ingress = new ExternalIngressService({
    db: orch.db,
    bb: orch.bb,
    workspace: orch.workspace,
    onDispatch: async (projectId, event, inboxUri, signal) => {
      await orch.handleImInbound(projectId, event, inboxUri, signal);
    },
  });

  app.get("/health", (c) =>
    c.json({ ok: !orch.isDraining(), runtime: "bun-daemon", version: PIPA_VERSION }),
  );

  // 生产级健康探针：汇总 DB / Scheduler / Outbox / 在线节点状态，停机排水态返回 503
  app.get("/healthz", async (c) => {
    const report = await orch.healthReport();
    return c.json(report, report.ok ? 200 : 503);
  });

  // 一键数据主权导出包（.tar.gz 含纯 Markdown 树 + JSON 账本，或 ?format=json）
  app.get("/api/export", async (c) => {
    if (!authorized(c)) {
      return c.json({ ok: false, error: { code: "UNAUTHORIZED", message: "无效鉴权令牌" } }, 401);
    }
    const format = c.req.query("format") ?? "tar.gz";
    const stamp = new Date().toISOString().slice(0, 10);
    if (format === "json") {
      const bundle = await buildExportBundle(orch);
      return new Response(JSON.stringify(bundle, null, 2), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "content-disposition": `attachment; filename="pipa-v3-export-${stamp}.json"`,
        },
      });
    }
    const archive = await buildExportTarGz(orch);
    return new Response(archive as BodyInit, {
      status: 200,
      headers: {
        "content-type": "application/gzip",
        "content-disposition": `attachment; filename="pipa-v3-export-${stamp}.tar.gz"`,
      },
    });
  });

  // 全局 SSE 实时事件流（替代浏览器 /ws 订阅制）
  app.get("/api/events", (c) => {
    if (!authorized(c)) {
      return c.json({ ok: false, error: { code: "UNAUTHORIZED", message: "无效鉴权令牌" } }, 401);
    }
    if (!opts.sseHub) {
      return c.json({ ok: false, error: { code: "SSE_UNAVAILABLE", message: "实时事件流未初始化" } }, 503);
    }
    const rawAfter = c.req.header("last-event-id") ?? c.req.query("afterTraceSeq") ?? "";
    const parsedAfter = rawAfter.trim() !== "" ? Number(rawAfter.trim()) : 0;
    const afterTraceSeq =
      Number.isFinite(parsedAfter) && parsedAfter > 0 ? Math.floor(parsedAfter) : 0;
    return opts.sseHub.createResponse({
      signal: c.req.raw.signal,
      afterTraceSeq,
    });
  });

  app.post("/api/inbox/ingest/:collectorId", bodyLimit({
    maxSize: 128 * 1024,
    onError: c => c.json({ ok: false, error: { code: "PAYLOAD_TOO_LARGE", message: "入站载荷超过 128 KiB" } }, 413),
  }), async c => {
    const url = new URL(c.req.url);
    const origin = c.req.header("origin");
    if ((c.req.header("host") ?? url.host) !== url.host || (origin && origin !== url.origin))
      return c.json({ ok: false, error: { code: "FORBIDDEN", message: "请求来源不符" } }, 403);
    if (orch.isDraining()) return c.json({ ok: false, error: { code: "SERVICE_DRAINING", message: "服务正在停机" } }, 503);
    const auth = c.req.header("authorization");
    const token = c.req.header("x-inbox-token") ?? (auth?.startsWith("Bearer ") ? auth.slice(7).trim() : "");
    const master = Boolean(opts.masterSecret && verifyBearerAuth(auth, opts.masterSecret));
    try {
      const input = await c.req.json();
      const result = orch.inbox.ingest(c.req.param("collectorId"), {
        title: input.title, bodyMd: input.bodyMd ?? input.body_md, dedupeKey: input.dedupeKey ?? input.dedupe_key,
        sourceRef: input.sourceRef ?? input.source_ref, externalUrl: input.externalUrl ?? input.external_url,
        suggestedPriority: input.suggestedPriority ?? input.suggested_priority, rawPayload: input.rawPayload ?? input.raw_payload,
      }, token ? await sha256Hex(token) : undefined, master);
      return c.json({ ok: true, result });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("UNAUTHORIZED"))
        return c.json({ ok: false, error: { code: "UNAUTHORIZED", message: err.message } }, 401);
      return c.json({ ok: false, error: { code: "INVALID_INGEST", message: "投递失败，请检查标题、去重键、链接与采集配置" } }, 400);
    }
  });

  app.post("/rpc", createRpcHandler(orch, opts));

  registerAttachmentRoutes(app, orch, opts, authorized);

  const handleFeishuHook = async (c: Context) => {
    const rawBody = await c.req.text();
    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return c.json({ ok: false, error: "INVALID_JSON" }, 400);
    }
    const cardCallback = normalizeFeishuCardCallback(payload);
    const tsHeader = c.req.header("x-lark-request-timestamp");
    const nonceHeader = c.req.header("x-lark-request-nonce");
    const sigHeader = c.req.header("x-lark-signature");

    if (opts.feishuEncryptKey) {
      const okSig = await verifyFeishuSignature(
        tsHeader,
        nonceHeader,
        rawBody,
        sigHeader,
        opts.feishuEncryptKey,
      );
      if (!okSig) return c.json({ ok: false, error: "INVALID_FEISHU_SIGNATURE" }, 401);
    }
    if (opts.feishuVerificationToken && !verifyFeishuToken(payload, opts.feishuVerificationToken)) {
      return c.json({ ok: false, error: "INVALID_FEISHU_TOKEN" }, 401);
    }

    // 交互审批卡片回调必须通过签名或 verification token 校验（优先使用守护进程配置，其次回退已启用飞书通道密钥）
    if (cardCallback) {
      if (!opts.feishuEncryptKey && !opts.feishuVerificationToken) {
        const secrets = (await orch.imChannels.listStored(true))
          .filter((ch) => ch.kind === "feishu" && ch.secret.trim().length > 0)
          .map((ch) => ch.secret.trim());
        let verified = false;
        for (const sec of secrets) {
          if (
            verifyFeishuToken(payload, sec) ||
            (await verifyFeishuSignature(tsHeader, nonceHeader, rawBody, sigHeader, sec))
          ) {
            verified = true;
            break;
          }
        }
        if (!verified) {
          return c.json({ ok: false, error: "INVALID_FEISHU_SIGNATURE" }, 401);
        }
      }
      const res = await orch.handleImCardCallback(cardCallback, { fetchImpl: opts.fetchImpl });
      return c.json(
        {
          ok: res.ok,
          code: res.code,
          alreadyHandled: res.alreadyHandled,
          message: res.message,
          ...res.feishuResponse,
        },
        res.status,
      );
    }

    const parsed = normalizeFeishuEvent(payload);
    if (parsed.challenge) return c.json({ challenge: parsed.challenge });
    if (!parsed.signal) return c.json({ ok: true, ignored: true });
    return c.json({ ok: true, ...(await ingress.ingestSignal(parsed.signal)) });
  };

  app.post("/hooks/feishu", handleFeishuHook);
  app.post("/hooks/feishu/card", handleFeishuHook);

  const handleDingtalkHook = async (c: Context) => {
    const tsHeader = c.req.header("timestamp");
    const signHeader = c.req.header("sign");
    let payload: unknown;
    try {
      payload = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "INVALID_JSON" }, 400);
    }
    const cardCallback = normalizeDingtalkCardCallback(payload);

    if (opts.dingtalkSecret) {
      const okSig = await verifyDingtalkTimestampSign(tsHeader, signHeader, opts.dingtalkSecret);
      if (!okSig) return c.json({ ok: false, error: "INVALID_DINGTALK_SIGNATURE" }, 401);
    }

    if (cardCallback) {
      if (!opts.dingtalkSecret) {
        const secrets = (await orch.imChannels.listStored(true))
          .filter((ch) => ch.kind === "dingtalk" && ch.secret.trim().length > 0)
          .map((ch) => ch.secret.trim());
        let verified = false;
        for (const sec of secrets) {
          if (await verifyDingtalkTimestampSign(tsHeader, signHeader, sec)) {
            verified = true;
            break;
          }
        }
        if (!verified) {
          return c.json({ ok: false, error: "INVALID_DINGTALK_SIGNATURE" }, 401);
        }
      }
      const res = await orch.handleImCardCallback(cardCallback, { fetchImpl: opts.fetchImpl });
      return c.json(
        {
          code: res.code,
          ...res.dingtalkResponse,
        },
        res.status,
      );
    }

    const signal = normalizeDingtalkEvent(payload);
    if (!signal) return c.json({ ok: true, ignored: true });
    return c.json({ ok: true, ...(await ingress.ingestSignal(signal)) });
  };

  app.post("/hooks/dingtalk", handleDingtalkHook);
  app.post("/hooks/dingtalk/card", handleDingtalkHook);

  app.post("/hooks/telegram", async (c) => {
    const secretHdr = c.req.header("x-telegram-bot-api-secret-token");
    if (opts.telegramSecret) {
      if (!verifyTelegramSecretToken(secretHdr, opts.telegramSecret)) {
        return c.json({ ok: false, error: "INVALID_TELEGRAM_SECRET" }, 401);
      }
    }
    let payload: unknown;
    try {
      payload = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "INVALID_JSON" }, 400);
    }

    const cardCallback = normalizeTelegramCallbackQuery(payload);
    if (cardCallback) {
      if (!opts.telegramSecret) {
        const secrets = (await orch.imChannels.listStored(true))
          .filter((ch) => ch.kind === "telegram" && ch.secret.trim().length > 0)
          .map((ch) => ch.secret.trim());
        const verified = secrets.some((sec) => verifyTelegramSecretToken(secretHdr, sec));
        if (!verified) {
          return c.json({ ok: false, error: "INVALID_TELEGRAM_SECRET" }, 401);
        }
      }
      const res = await orch.handleImCardCallback(cardCallback, { fetchImpl: opts.fetchImpl });
      return c.json(
        {
          ok: res.ok,
          code: res.code,
          alreadyHandled: res.alreadyHandled,
          message: res.message,
          telegramWriteback: res.telegramWriteback,
          data: res.data,
        },
        res.status,
      );
    }

    const signal = normalizeTelegramUpdate(payload);
    if (!signal) return c.json({ ok: true, ignored: true });
    return c.json({ ok: true, ...(await ingress.ingestSignal(signal)) });
  });

  app.post("/hooks/email", async (c) => {
    const rawBody = await c.req.text();
    const emailSecret = opts.emailWebhookSecret ?? opts.webhookSecret;
    if (emailSecret) {
      const sig = c.req.header("x-hub-signature-256") ?? c.req.header("x-pipa-signature");
      const okBearer = verifyBearerAuth(c.req.header("authorization"), emailSecret);
      const okHmac = await verifyHmacSha256(rawBody, sig, emailSecret);
      if (!okBearer && !okHmac) {
        return c.json({ ok: false, error: "INVALID_SIGNATURE" }, 401);
      }
    }
    const contentType = (c.req.header("content-type") ?? "").toLowerCase();
    const trimmed = rawBody.trim();
    if (!trimmed) {
      return c.json({ ok: false, error: "EMPTY_EMAIL" }, 400);
    }
    if (contentType.includes("application/json") || trimmed.startsWith("{")) {
      let payload: unknown;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        return c.json({ ok: false, error: "INVALID_JSON" }, 400);
      }
      if (!payload || typeof payload !== "object") {
        return c.json({ ok: false, error: "INVALID_JSON" }, 400);
      }
      const obj = payload as Record<string, unknown>;
      const from = typeof obj.from === "string" && obj.from.trim() ? obj.from.trim() : undefined;
      const to = typeof obj.to === "string" && obj.to.trim() ? obj.to.trim() : undefined;
      if (typeof obj.raw === "string") {
        if (!obj.raw.trim()) {
          return c.json({ ok: false, error: "EMPTY_EMAIL" }, 400);
        }
        return c.json({ ok: true, ...(await ingress.ingestRawEmail(obj.raw, { from, to })) });
      }
      const sender = from ?? "unknown@sender";
      const recipient = to ?? "inbox@pipa.local";
      const subject =
        typeof obj.subject === "string" && obj.subject.trim() ? obj.subject.trim() : "(无主题)";
      const text =
        typeof obj.text === "string" ? obj.text : typeof obj.body === "string" ? obj.body : "";
      const date = typeof obj.date === "string" && obj.date.trim() ? obj.date.trim() : undefined;
      const rawMsgId =
        typeof obj.messageId === "string" && obj.messageId.trim()
          ? obj.messageId.trim()
          : typeof obj.message_id === "string" && obj.message_id.trim()
            ? obj.message_id.trim()
            : `${sender}:${subject}:${text.slice(0, 48)}`;
      const messageId = rawMsgId.replace(/^<|>$/g, "");
      const projectSlug = resolveEmailProjectSlug(recipient);
      const markdown = [
        `# ${subject}`,
        "",
        `- **From**: ${sender}`,
        `- **To**: ${recipient}`,
        date ? `- **Date**: ${date}` : "",
        `- **Message-ID**: ${messageId}`,
        "",
        "---",
        "",
        text,
      ]
        .filter((line, idx, arr) => !(line === "" && arr[idx - 1] === ""))
        .join("\n");
      return c.json({
        ok: true,
        ...(await ingress.ingestSignal({
          source: "email",
          idempotencyKey: `email:${messageId}`,
          sender,
          title: subject,
          body: markdown,
          projectSlug,
          tags: ["inbox", "email", ...(projectSlug ? [`project:${projectSlug}`] : [])],
          rawMeta: { from: sender, to: recipient, messageId },
        })),
      });
    }
    return c.json({
      ok: true,
      ...(await ingress.ingestRawEmail(rawBody, {
        from: c.req.header("x-email-from") ?? undefined,
        to: c.req.header("x-email-to") ?? undefined,
      })),
    });
  });

  app.post("/hooks/:source", async (c) => {
    const source = c.req.param("source");
    const rawBody = await c.req.text();
    if (opts.webhookSecret) {
      const sig = c.req.header("x-hub-signature-256") ?? c.req.header("x-pipa-signature");
      if (!(await verifyHmacSha256(rawBody, sig, opts.webhookSecret))) {
        return c.json({ ok: false, error: "INVALID_SIGNATURE" }, 401);
      }
    }
    const signal = normalizeGenericWebhook({
      source,
      rawBody,
      deliveryId: c.req.header("x-github-delivery") ?? c.req.header("x-pipa-delivery"),
      eventHeader: c.req.header("x-github-event") ?? c.req.header("x-pipa-event"),
      projectSlug: c.req.query("project"),
    });
    return c.json({ ok: true, ...(await ingress.ingestSignal(signal)) });
  });

  // 托管 Web SPA 静态产物（web-dist/），带路径越界与符号链接安全校验
  const staticRoot = opts.staticDir ?? resolve(import.meta.dir, "../../../web-dist");
  app.get("*", async (c) => {
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(c.req.url).pathname);
    } catch {
      return c.notFound();
    }
    if (/^\/+(?:(?:api|hooks|rpc|ws)(?:\/|$)|health)/i.test(pathname) ||
        /(?:^|\/)\.|[\\\0]|%[a-f\d]{2}/i.test(pathname)) return c.notFound();
    const exact = await resolveSafeStaticFile(staticRoot, pathname);
    const asset = extname(pathname) || /^\/(?:assets|static|_build|_next)(?:\/|$)/.test(pathname);
    if (!exact && asset) return c.notFound();
    const filePath = exact ?? await resolveSafeStaticFile(staticRoot, "/index.html");
    if (!filePath) {
      return c.text(`PiPa ${PIPA_DISPLAY_VERSION} Web 工作台尚未构建，请运行 bun run build:web`, 404);
    }
    const mime = MIME_BY_EXT[extname(filePath).toLowerCase()] ?? "application/octet-stream";
    return new Response(Bun.file(filePath), {
      status: 200,
      headers: { "content-type": mime },
    });
  });

  return app;
}

/** 构造带全局 SSE (/api/events)、远端节点 (/ws/runner) 与静态 SPA 托管的完整 Bun.serve 处理器 */
export function createBunDaemonServer(
  orch: PipaLocalOrchestrator,
  opts: BunDaemonAppOptions = {},
): {
  app: Hono;
  hub: BunDaemonSseHub;
  fetch: (
    req: Request,
    server: Server<RunnerWsData>,
  ) => Promise<Response | undefined> | Response | undefined;
  websocket: WebSocketHandler<RunnerWsData>;
} {
  const hub = opts.sseHub ?? new BunDaemonSseHub(orch, { heartbeatIntervalMs: opts.heartbeatIntervalMs });

  orch.subscribeRealtime({
    onWorkflow: (frame) => hub.broadcastClient(frame),
    onBbWritten: (summary) => {
      hub.broadcastBbDelta(summary);
    },
    onGateCreated: (gate) => {
      hub.broadcastGateCreated(gate);
    },
    onGateResolved: (gate) => {
      hub.broadcastGateResolved(gate.id, gate.status);
    },
    onPush: (msg) => {
      hub.broadcastNotification(msg);
    },
    onConciergeState: (state) => {
      hub.broadcastConciergeState(state);
    },
    onContextUsage: (usage) => {
      hub.broadcastContextUsage(usage);
    },
  });

  const app = createBunDaemonApp(orch, { ...opts, sseHub: hub });

  const fetch = async (req: Request, server: Server<RunnerWsData>) => {
    const url = new URL(req.url);
    if (url.pathname === "/ws/runner") {
      const nodeId = opts.masterSecret && (await orch.nodes.authenticate(req));
      if (!nodeId) return new Response("无效节点凭证", { status: 401 });
      const data: RunnerWsData = { kind: "runner", nodeId };
      if (server.upgrade(req, { data })) return;
      return new Response("WebSocket Upgrade Required", { status: 426 });
    }
    return app.fetch(req);
  };

  const websocket: WebSocketHandler<RunnerWsData> = {
    open: (ws) => orch.nodes.open(ws),
    message: (ws, msg) => void orch.nodes.message(ws, msg),
    close: (ws) => orch.nodes.disconnect(ws),
  };

  return { app, hub, fetch, websocket };
}

export { BunDaemonSseHub, type SseHubOptions } from "./sse-hub.ts";
export type { RunnerWsData } from "./runner-hub.ts";
export { buildExportBundle, buildExportTarGz } from "./export.ts";
export { backupSqliteFile, backupSqliteOnline, type BackupResult } from "./backup.ts";

async function startDaemon() {
  const dataDir = process.env.PIPA_DATA_DIR || join(process.cwd(), ".pipa-v3-data");
  const port = Number(process.env.PIPA_PORT ?? 7421);
  const lock = acquireDataDirLock(dataDir, port);
  const piDir = join(dataDir, "pi");
  const sandboxDir = join(dataDir, "sandboxes");
  const blobsDir = join(dataDir, "blobs");
  await mkdir(piDir, { recursive: true });
  await mkdir(sandboxDir, { recursive: true });
  await mkdir(blobsDir, { recursive: true });

  const acpFile = process.env.PIPA_ACP_CONFIG;
  if (acpFile && !process.env.PIPA_MASTER_SECRET) throw new Error("启用 ACP 前请配置主密钥");
  const acp = acpFile
    ? await parseAcpConfig(Bun.YAML.parse(await Bun.file(acpFile).text()), process.env)
    : undefined;
  const runnerOfflineAlertMin = Number(process.env.PIPA_RUNNER_OFFLINE_ALERT_MIN);
  const orch = await PipaLocalOrchestrator.open({
    acp,
    dbPath: join(dataDir, "pipa.sqlite"),
    piDir,
    sandboxRoot: sandboxDir,
    controlDataDir: dataDir,
    blobs: new FsBlobStore(blobsDir),
    sandbox: new BunSandboxHost({
      workspaceRoot: sandboxDir,
      controlDataDir: dataDir,
      workdirAliases: acp?.workdirs,
    }),
    masterSecret: process.env.PIPA_MASTER_SECRET,
    watchOptions: {
      allowedHosts: parseAllowedHosts(process.env.PIPA_WATCH_ALLOWED_HOSTS),
    },
    runnerOfflineAlertMs:
      Number.isFinite(runnerOfflineAlertMin) && runnerOfflineAlertMin > 0
        ? runnerOfflineAlertMin * 60_000
        : undefined,
  });
  const srv = createBunDaemonServer(orch, {
    masterSecret: process.env.PIPA_MASTER_SECRET,
    feishuVerificationToken: process.env.PIPA_FEISHU_VERIFICATION_TOKEN,
    feishuEncryptKey: process.env.PIPA_FEISHU_ENCRYPT_KEY,
    dingtalkSecret: process.env.PIPA_DINGTALK_SECRET,
    telegramSecret: process.env.PIPA_TELEGRAM_SECRET,
    webhookSecret: process.env.PIPA_WEBHOOK_SECRET,
    emailWebhookSecret: process.env.PIPA_EMAIL_WEBHOOK_SECRET,
  });
  const timer = setInterval(() => {
    if (!orch.isDraining()) void orch.tickAlarms();
  }, 30_000);
  timer.unref?.();

  const host = process.env.PIPA_HOST || "127.0.0.1";
  const status = orch.getModelStatus();
  const server = Bun.serve<RunnerWsData>({
    hostname: host,
    port,
    // 全局 SSE 心跳为 22s，显式放宽 Bun 默认 10s idleTimeout 避免长连接被误断
    idleTimeout: 120,
    fetch: srv.fetch,
    websocket: srv.websocket,
  });
  lock.setPort(server.port ?? port);

  const drain = async (reload: boolean) => {
    orch.beginDrain();
    clearInterval(timer);
    srv.hub.close();
    const stopped = server.stop(reload);
    await orch.gracefulShutdown({ timeoutMs: Number(process.env.PIPA_SHUTDOWN_TIMEOUT_MS ?? 15_000) });
    if (reload) await stopped;
    lock.release();
  };
  const shutdown = async (sig: string) => {
    if (orch.isDraining()) return;
    console.log(`PiPa ${PIPA_DISPLAY_VERSION} received ${sig}, starting graceful shutdown...`);
    try {
      await drain(false);
      console.log(`PiPa ${PIPA_DISPLAY_VERSION} graceful shutdown completed.`);
      process.exit(0);
    } catch (err) {
      console.error(`PiPa ${PIPA_DISPLAY_VERSION} shutdown error:`, err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);

  console.log(
    `PiPa ${PIPA_DISPLAY_VERSION} daemon listening on http://${host}:${server.port ?? port} (healthz: /healthz, events: /api/events, runner: /ws/runner, export: /api/export, model: ${status.defaultModel})`,
  );
  return async () => {
    process.off("SIGTERM", shutdown);
    process.off("SIGINT", shutdown);
    await drain(true);
  };
}

if (import.meta.main) {
  try {
    if (process.execArgv.includes("--hot")) {
      // Bun 热重载保留进程、描述符和监听器。顺序排水旧实例，避免同进程重复调度或锁住自己。
      const hot = globalThis as { pipaHotCleanup?: ReturnType<typeof startDaemon> };
      const previous = hot.pipaHotCleanup;
      hot.pipaHotCleanup = previous ? previous.then(dispose => dispose()).then(startDaemon) : startDaemon();
      await hot.pipaHotCleanup;
    } else {
      await startDaemon();
    }
  } catch (err) {
    console.error("PiPa 启动失败", err instanceof Error ? err.message : "无法初始化守护进程");
    process.exit(1);
  }
}
