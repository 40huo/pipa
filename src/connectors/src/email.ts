// Pipa Mail 解析与子地址路由（适配 Cloudflare Email Workers 与通用 Inbound Email Webhook，零 Node 依赖）

export interface ParsedEmail {
  from: string;
  to: string;
  subject: string;
  messageId: string;
  date?: string;
  text: string;
}

/** 从收件人地址解析目标项目 slug：支持 <slug>@agent.domain 或 inbox+<slug>@agent.domain */
export function resolveEmailProjectSlug(toAddress: string): string | null {
  const angleMatch = toAddress.match(/<([^>]+)>/);
  const email = (angleMatch?.[1] ?? toAddress).trim().toLowerCase();
  const atIdx = email.indexOf("@");
  if (atIdx <= 0) return null;
  const localPart = email.slice(0, atIdx);

  // 支持 plus addressing: inbox+tokyo-trip@domain -> tokyo-trip
  const plusIdx = localPart.indexOf("+");
  const candidate = plusIdx >= 0 ? localPart.slice(plusIdx + 1).trim() : localPart.trim();
  if (!candidate || candidate === "inbox" || candidate === "pipa" || candidate === "concierge") {
    return null;
  }
  return candidate;
}

function unfoldHeaders(headerBlock: string): Map<string, string> {
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, " ");
  const map = new Map<string, string>();
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (!map.has(key)) map.set(key, val);
  }
  return map;
}

function extractPlainBody(contentType: string, rawBody: string): string {
  const boundaryMatch = contentType.match(/boundary="?([^";\s]+)"?/i);
  if (!boundaryMatch) {
    return rawBody.trim();
  }
  const boundary = boundaryMatch[1]!;
  const parts = rawBody.split(`--${boundary}`);
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed || trimmed === "--") continue;
    const sep = trimmed.search(/\r?\n\r?\n/);
    if (sep < 0) continue;
    const subHeaders = unfoldHeaders(trimmed.slice(0, sep));
    const subCt = (subHeaders.get("content-type") ?? "text/plain").toLowerCase();
    const subBody = trimmed.slice(sep).trim();
    if (subCt.startsWith("text/plain")) {
      return subBody;
    }
    if (subCt.startsWith("multipart/")) {
      const nested = extractPlainBody(subCt, subBody);
      if (nested) return nested;
    }
  }
  return rawBody.trim();
}

/** 轻量 RFC 5322 原始邮件解析器，同时兼容 Cloudflare Email Workers 与单测 */
export function parseRawEmail(raw: string, fallbackMeta?: { from?: string; to?: string }): ParsedEmail {
  const sepMatch = raw.match(/\r?\n\r?\n/);
  const sepIdx = sepMatch?.index ?? -1;
  const headerBlock = sepIdx >= 0 ? raw.slice(0, sepIdx) : raw;
  const bodyBlock = sepIdx >= 0 ? raw.slice(sepIdx + sepMatch![0].length) : "";

  const headers = unfoldHeaders(headerBlock);
  const from = headers.get("from") ?? fallbackMeta?.from ?? "unknown@sender";
  const to = headers.get("to") ?? fallbackMeta?.to ?? "inbox@pipa.local";
  const subject = headers.get("subject") ?? "(无主题)";
  const messageId =
    headers.get("message-id")?.replace(/^<|>$/g, "") ??
    `${from}:${subject}:${bodyBlock.slice(0, 48)}`;
  const contentType = headers.get("content-type") ?? "text/plain";
  const text = extractPlainBody(contentType, bodyBlock);

  return {
    from,
    to,
    subject,
    messageId,
    date: headers.get("date"),
    text,
  };
}
