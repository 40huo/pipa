// 对话附件受控 HTTP 端点（不经 /rpc 传输 Base64）
// - POST /api/attachments：Bearer + Host/Origin 同源校验 + multipart/form-data + 10 MiB 单文件上限
// - GET /api/attachments/:id：Bearer 或 ?token= 鉴权 + nosniff + 仅白名单栅格图片支持 ?inline=1
// - DELETE /api/attachments/:id：仅允许删除未发送草稿，已绑定消息返回 409
import {
  ATTACHMENT_MAX_FILE_BYTES,
  buildContentDisposition,
  isInlineSafeImageMime,
  verifyBearerAuth,
} from "@pipa/core";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { BunDaemonAppOptions } from "./index.ts";
import type { PipaLocalOrchestrator } from "./orchestrator.ts";

const MULTIPART_BODY_LIMIT_BYTES = 12 * 1024 * 1024; // 10 MiB 原文件 + 可选 1.5 MiB 入模图 + multipart 封装余量

function checkSameOrigin(c: Context): Response | null {
  const url = new URL(c.req.url);
  const host = c.req.header("host");
  const origin = c.req.header("origin");
  if ((host && host !== url.host) || (origin && origin !== url.origin)) {
    return c.json({ ok: false, error: { code: "FORBIDDEN", message: "请求来源不符" } }, 403);
  }
  return null;
}

export function registerAttachmentRoutes(
  app: Hono,
  orch: PipaLocalOrchestrator,
  opts: BunDaemonAppOptions,
  authorized: (c: Context) => boolean,
): void {
  app.post(
    "/api/attachments",
    bodyLimit({
      maxSize: MULTIPART_BODY_LIMIT_BYTES,
      onError: (c) =>
        c.json(
          { ok: false, error: { code: "PAYLOAD_TOO_LARGE", message: "单个附件不能超过 10 MiB" } },
          413,
        ),
    }),
    async (c) => {
      if (!verifyBearerAuth(c.req.header("authorization"), opts.masterSecret)) {
        return c.json({ ok: false, error: { code: "UNAUTHORIZED", message: "无效鉴权令牌" } }, 401);
      }
      const originErr = checkSameOrigin(c);
      if (originErr) return originErr;
      if (orch.isDraining()) {
        return c.json(
          { ok: false, error: { code: "SERVICE_DRAINING", message: "服务正在优雅停机，已停止接收新上传" } },
          503,
        );
      }

      let form: FormData;
      try {
        form = await c.req.formData();
      } catch {
        return c.json(
          { ok: false, error: { code: "INVALID_MULTIPART", message: "请使用 multipart/form-data 上传附件" } },
          400,
        );
      }

      const fileEntry = form.get("file");
      if (!(fileEntry instanceof Blob)) {
        return c.json(
          { ok: false, error: { code: "INVALID_ATTACHMENT", message: "缺少待上传文件字段 file" } },
          400,
        );
      }
      if (fileEntry.size > ATTACHMENT_MAX_FILE_BYTES) {
        return c.json(
          { ok: false, error: { code: "PAYLOAD_TOO_LARGE", message: "单个附件不能超过 10 MiB" } },
          413,
        );
      }

      const rawThreadId = form.get("threadId");
      const rawProjectId = form.get("projectId");
      const projectId =
        typeof rawProjectId === "string" && rawProjectId.trim() ? rawProjectId.trim() : null;
      const threadId =
        typeof rawThreadId === "string" && rawThreadId.trim()
          ? rawThreadId.trim()
          : projectId
            ? `project:${projectId}`
            : "concierge";

      const modelImageEntry = form.get("modelImage");
      const modelImageBytes =
        modelImageEntry instanceof Blob && modelImageEntry.size > 0
          ? new Uint8Array(await modelImageEntry.arrayBuffer())
          : null;

      const bytes = new Uint8Array(await fileEntry.arrayBuffer());
      const filename =
        fileEntry instanceof File && fileEntry.name ? fileEntry.name : "attachment";

      try {
        const attachment = await orch.attachments.upload({
          bytes,
          filename,
          threadId,
          projectId,
          modelImageBytes,
        });
        return c.json({ ok: true, attachment }, 200);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = msg.split("：", 1)[0] ?? "UPLOAD_FAILED";
        if (code === "PAYLOAD_TOO_LARGE") {
          return c.json({ ok: false, error: { code, message: msg } }, 413);
        }
        if (code === "FORBIDDEN_ATTACHMENT_SCOPE") {
          return c.json({ ok: false, error: { code: "FORBIDDEN", message: msg } }, 403);
        }
        if (code === "NOT_FOUND") {
          return c.json({ ok: false, error: { code, message: msg } }, 404);
        }
        return c.json({ ok: false, error: { code, message: msg } }, 400);
      }
    },
  );

  app.get("/api/attachments/:id", async (c) => {
    if (!authorized(c)) {
      return c.json({ ok: false, error: { code: "UNAUTHORIZED", message: "无效鉴权令牌" } }, 401);
    }
    const id = c.req.param("id");
    const att = await orch.attachments.get(id);
    if (!att) {
      return c.json({ ok: false, error: { code: "NOT_FOUND", message: "附件不存在或已过期清理" } }, 404);
    }
    const bytes = await orch.attachments.readBlob(att);
    if (!bytes) {
      return c.json({ ok: false, error: { code: "NOT_FOUND", message: "附件存储内容缺失" } }, 404);
    }

    const allowInline = c.req.query("inline") === "1" && isInlineSafeImageMime(att.mimeType);
    const headers: Record<string, string> = {
      "content-type":
        att.kind === "text" && !att.mimeType.includes("charset=")
          ? `${att.mimeType}; charset=utf-8`
          : att.mimeType,
      "content-disposition": buildContentDisposition(att.filename, allowInline),
      "x-content-type-options": "nosniff",
      "cache-control": "private, max-age=3600",
      "content-length": String(bytes.byteLength),
    };
    if (!allowInline) {
      headers["content-security-policy"] = "sandbox";
    }
    return new Response(bytes as BodyInit, { status: 200, headers });
  });

  app.delete("/api/attachments/:id", async (c) => {
    if (!verifyBearerAuth(c.req.header("authorization"), opts.masterSecret)) {
      return c.json({ ok: false, error: { code: "UNAUTHORIZED", message: "无效鉴权令牌" } }, 401);
    }
    const originErr = checkSameOrigin(c);
    if (originErr) return originErr;
    if (orch.isDraining()) {
      return c.json(
        { ok: false, error: { code: "SERVICE_DRAINING", message: "服务正在优雅停机" } },
        503,
      );
    }
    const id = c.req.param("id");
    const res = await orch.attachments.deleteDraft(id);
    if (res.status === "not_found") {
      return c.json({ ok: false, error: { code: "NOT_FOUND", message: "附件不存在" } }, 404);
    }
    if (res.status === "bound") {
      return c.json(
        {
          ok: false,
          error: {
            code: "ATTACHMENT_BOUND",
            message: "已发送到历史消息的附件受不可变档案保护，不可删除",
          },
        },
        409,
      );
    }
    return c.json({ ok: true, deleted: true, id }, 200);
  });
}
