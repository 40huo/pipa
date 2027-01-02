// 全渠道统一收口服务：幂等去重 -> 写入统一黑板 bb://inbox/* -> 自动定位目标项目并唤醒主管
import type { DomainEvent } from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import { sha256Hex, type UnifiedBlackboard, type WorkspaceService } from "@pipa/core";
import { ulid } from "ulid";
import { parseRawEmail, resolveEmailProjectSlug } from "./email.ts";
import type { ExternalSignal } from "./webhooks.ts";

export interface IngressResult {
  deduplicated: boolean;
  eventId?: string;
  inboxUri?: string;
  targetProjectId: string;
  projectMatched?: boolean;
  unresolvedProjectSlug?: string | null;
}

export interface ExternalIngressOptions {
  db: UnifiedDB;
  bb: UnifiedBlackboard;
  workspace: WorkspaceService;
  now?: () => number;
  onDispatch: (
    projectId: string,
    event: DomainEvent,
    inboxUri: string,
    signal: ExternalSignal,
  ) => Promise<void>;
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

    // 定位目标项目：若显式指定了已存在的项目 slug 则直达，否则回退内置常青项目 personal-ops 并透传未命中标记
    let targetProjectId = "personal-ops";
    let projectMatched = false;
    let unresolvedProjectSlug: string | null = null;
    if (signal.projectSlug) {
      const proj =
        (await this.opts.workspace.getProjectBySlug(signal.projectSlug)) ??
        (await this.opts.workspace.getProject(signal.projectSlug));
      if (proj) {
        targetProjectId = proj.id;
        projectMatched = true;
      } else {
        unresolvedProjectSlug = signal.projectSlug;
      }
    }
    if (targetProjectId === "personal-ops") {
      await this.opts.workspace.ensureEvergreenProject();
    }

    const safeSource = signal.source.replace(/[^a-z0-9_-]/gi, "-");
    // 按 idempotencyKey 确定性派生 inboxUri：若中途写黑板或唤醒失败，重投会幂等续跑同一 URI 而不会重复建档或丢消息
    const keyDigest = (await sha256Hex(signal.idempotencyKey)).slice(0, 16);
    const inboxUri = `bb://inbox/${safeSource}-${keyDigest}.md`;

    // 仅当同一 idempotencyKey 已完整走完「写黑板 + 唤醒项目」并完成提交后，才判定为重复投递
    const existingEvent = await this.opts.db.first<{ id: string }>(
      `SELECT id FROM events WHERE idempotency_key = ?`,
      [signal.idempotencyKey],
    );
    if (existingEvent) {
      return {
        deduplicated: true,
        eventId: existingEvent.id,
        inboxUri,
        targetProjectId,
        projectMatched,
        unresolvedProjectSlug,
      };
    }

    const enrichedMeta: Record<string, unknown> = {
      ...(signal.rawMeta ?? {}),
      ...(signal.projectSlug ? { projectMatched } : {}),
      ...(unresolvedProjectSlug ? { unresolvedProjectSlug } : {}),
    };
    const dispatchSignal: ExternalSignal = {
      ...signal,
      rawMeta: enrichedMeta,
    };

    const payload = {
      source: signal.source,
      sender: signal.sender,
      title: signal.title,
      inboxUri,
      targetProjectId,
      projectMatched,
      ...(unresolvedProjectSlug ? { unresolvedProjectSlug } : {}),
      rawMeta: enrichedMeta,
    };

    // 1. 幂等写入黑板（若前次崩溃已写入 inboxUri 则跳过重复写）
    const existingDoc = await this.opts.bb.read(inboxUri);
    if (!existingDoc) {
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
    }

    // 2. 唤醒目标项目主管（下游 Focus 队列按 idempotencyKey 去重；若此处失败不落盘去重键，允许重投恢复）
    const event: DomainEvent = {
      id: eventId,
      type: "external.in",
      target: `project:${targetProjectId}`,
      idempotencyKey: signal.idempotencyKey,
      payload,
      createdAt: ts,
    };
    await this.opts.onDispatch(targetProjectId, event, inboxUri, dispatchSignal);

    // 3. 全部关键步骤完成后再落盘幂等提交记录
    await this.opts.db.run(
      `INSERT OR IGNORE INTO events (id, type, target, idempotency_key, payload, created_at)
       VALUES (?, 'external.in', ?, ?, ?, ?)`,
      [eventId, `project:${targetProjectId}`, signal.idempotencyKey, JSON.stringify(payload), ts],
    );

    return {
      deduplicated: false,
      eventId,
      inboxUri,
      targetProjectId,
      projectMatched,
      unresolvedProjectSlug,
    };
  }
}
