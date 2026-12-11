// 全渠道统一收口服务：幂等去重 -> 写入统一黑板 bb://inbox/* -> 自动定位目标项目并唤醒主管
import type { DomainEvent } from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import type { UnifiedBlackboard, WorkspaceService } from "@pipa/core";
import { ulid } from "ulid";
import { parseRawEmail, resolveEmailProjectSlug } from "./email.ts";
import type { ExternalSignal } from "./webhooks.ts";

export interface IngressResult {
  deduplicated: boolean;
  eventId?: string;
  inboxUri?: string;
  targetProjectId: string;
}

export interface ExternalIngressOptions {
  db: UnifiedDB;
  bb: UnifiedBlackboard;
  workspace: WorkspaceService;
  now?: () => number;
  onDispatch: (projectId: string, event: DomainEvent, inboxUri: string) => Promise<void>;
}

export class ExternalIngressService {
  private readonly opts: ExternalIngressOptions;
  private readonly now: () => number;

  constructor(opts: ExternalIngressOptions) {
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
  }

  /** 接收原始邮件（Cloudflare Email Workers 或 Inbound Webhook） */
  async ingestRawEmail(raw: string, meta?: { from?: string; to?: string }): Promise<IngressResult> {
    const parsed = parseRawEmail(raw, meta);
    const projectSlug = resolveEmailProjectSlug(parsed.to);
    const markdown = [
      `# ${parsed.subject}`,
      "",
      `- **From**: ${parsed.from}`,
      `- **To**: ${parsed.to}`,
      parsed.date ? `- **Date**: ${parsed.date}` : "",
      `- **Message-ID**: ${parsed.messageId}`,
      "",
      "---",
      "",
      parsed.text,
    ]
      .filter((line, idx, arr) => !(line === "" && arr[idx - 1] === ""))
      .join("\n");

    return this.ingestSignal({
      source: "email",
      idempotencyKey: `email:${parsed.messageId}`,
      sender: parsed.from,
      title: parsed.subject,
      body: markdown,
      projectSlug,
      tags: ["inbox", "email", ...(projectSlug ? [`project:${projectSlug}`] : [])],
      rawMeta: { from: parsed.from, to: parsed.to, messageId: parsed.messageId },
    });
  }

  /** 统一入口：先按 idempotencyKey 原子去重，再落盘统一黑板并唤醒对应项目主管 */
  async ingestSignal(signal: ExternalSignal): Promise<IngressResult> {
    const ts = this.now();
    const eventId = ulid();

    // 定位目标项目：若显式指定了已存在的项目 slug 则直达，否则落入内置常青项目 personal-ops
    let targetProjectId = "personal-ops";
    if (signal.projectSlug) {
      const proj =
        (await this.opts.workspace.getProjectBySlug(signal.projectSlug)) ??
        (await this.opts.workspace.getProject(signal.projectSlug));
      if (proj) {
        targetProjectId = proj.id;
      }
    }
    if (targetProjectId === "personal-ops") {
      await this.opts.workspace.ensureEvergreenProject();
    }

    const safeSource = signal.source.replace(/[^a-z0-9_-]/gi, "-");
    const inboxUri = `bb://inbox/${safeSource}-${eventId.toLowerCase()}.md`;
    const payload = {
      source: signal.source,
      sender: signal.sender,
      title: signal.title,
      inboxUri,
      targetProjectId,
      rawMeta: signal.rawMeta ?? {},
    };

    // 先做全局事件表幂等占位，防止邮件/Webhook 重复投递生成多份黑板笔记
    const insertRes = await this.opts.db.run(
      `INSERT OR IGNORE INTO events (id, type, target, idempotency_key, payload, created_at)
       VALUES (?, 'external.in', ?, ?, ?, ?)`,
      [eventId, `project:${targetProjectId}`, signal.idempotencyKey, JSON.stringify(payload), ts],
    );

    if (insertRes.changes === 0) {
      return { deduplicated: true, targetProjectId };
    }

    await this.opts.bb.write(
      {
        uri: inboxUri,
        title: signal.title,
        body: signal.body,
        tags: signal.tags,
        updatedBy: `connector:${signal.source}`,
      },
      `connector:${signal.source}`,
    );

    const event: DomainEvent = {
      id: eventId,
      type: "external.in",
      target: `project:${targetProjectId}`,
      idempotencyKey: signal.idempotencyKey,
      payload,
      createdAt: ts,
    };
    await this.opts.onDispatch(targetProjectId, event, inboxUri);

    return {
      deduplicated: false,
      eventId,
      inboxUri,
      targetProjectId,
    };
  }
}
