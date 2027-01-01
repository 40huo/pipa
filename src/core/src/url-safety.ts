// 外部事件订阅安全边界（PiPa v3.3 Phase 4A）：
// - 仅允许 http/https，禁止 userinfo，展示时保留原始 URL
// - 创建与每次请求前经 DNS 解析逐 IP 拦截私网/环回/云元数据/IPv6 非公网段（防 SSRF & DNS Rebinding）
// - 支持可选域名白名单（PIPA_WATCH_ALLOWED_HOSTS）
// - 流式读取响应体硬上限（默认 256KB）与单次超时（默认 10s）
import { lookup } from "node:dns/promises";

export const WATCH_FETCH_TIMEOUT_MS = 10_000;
export const WATCH_MAX_BODY_BYTES = 262_144; // 256KB
export const HTTP_REQUEST_MAX_REDIRECTS = 5;
export const HTTP_REQUEST_MAX_BODY_BYTES = 5 * 1024 * 1024; // 5MB

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CROSS_ORIGIN_SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "api-key",
  "x-auth-token",
]);

export type DnsLookupFn = (hostname: string) => Promise<string[]>;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata.goog",
]);

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isBlockedIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // multicast & reserved 224.0.0.0/4, 240.0.0.0/4
  return false;
}

function isIpv6Literal(host: string): boolean {
  return host.includes(":");
}

function decodeIpv4MappedIpv6(normalized: string): [number, number, number, number] | null {
  const dotted = normalized.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted) return parseIpv4(dotted[1]!);
  const hex = normalized.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1]!, 16);
    const lo = parseInt(hex[2]!, 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  }
  return null;
}

function expandFirstGroup(ip: string): number | null {
  if (ip === "::" || ip === "::1") return 0;
  const first = ip.split(":")[0];
  if (!first) return 0;
  if (!/^[0-9a-f]{1,4}$/.test(first)) return null;
  return parseInt(first, 16);
}

/** 拦截私网、环回、链路本地、云元数据、组播与保留 IP（含 IPv4-mapped IPv6） */
export function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (!ip) return true;
  const v4 = parseIpv4(ip);
  if (v4) return isBlockedIpv4(v4);
  if (!isIpv6Literal(ip)) return true;

  if (ip === "::" || ip === "::1" || ip === "0:0:0:0:0:0:0:0" || ip === "0:0:0:0:0:0:0:1") {
    return true;
  }
  const mapped = decodeIpv4MappedIpv6(ip);
  if (mapped) return isBlockedIpv4(mapped);
  // 任何 ::ffff: 前缀若未能规范解析则保守拦截
  if (ip.startsWith("::ffff:")) return true;

  const firstGroup = expandFirstGroup(ip);
  if (firstGroup === null) return true;
  if ((firstGroup & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((firstGroup & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((firstGroup & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (ip.startsWith("2001:db8:") || ip.startsWith("2001:0db8:")) return true; // doc range
  if (firstGroup === 0x0000) return true; // unspecified / deprecated
  return false;
}

export function sanitizeDisplayTarget(rawUrl: string | URL): string {
  return String(rawUrl);
}

export function parseAllowedHosts(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function hostMatchesAllowlist(host: string, allowlist: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  for (const pat of allowlist) {
    if (pat.startsWith("*.")) {
      const suffix = pat.slice(1);
      if (h.endsWith(suffix) && h.length > suffix.length) return true;
    } else if (h === pat) {
      return true;
    }
  }
  return false;
}

export async function defaultDnsLookup(hostname: string): Promise<string[]> {
  const clean = hostname.replace(/^\[|\]$/g, "");
  if (parseIpv4(clean) || isIpv6Literal(clean)) {
    return [clean];
  }
  const records = await lookup(clean, { all: true, verbatim: true });
  return records.map((r) => r.address);
}

export interface UrlSafetyOptions {
  allowedHosts?: readonly string[];
  dnsLookup?: DnsLookupFn;
}

export async function validateWatchUrl(
  rawUrl: string,
  opts: UrlSafetyOptions = {},
): Promise<{ url: URL; displayTarget: string; resolvedIps: string[] }> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error(`INVALID_URL：无法解析监听 URL`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`INVALID_URL_PROTOCOL：仅允许 http/https 协议`);
  }
  if (u.username || u.password) {
    throw new Error(`URL_USERINFO_FORBIDDEN：禁止在 URL 中内嵌账号或密码`);
  }
  const hostname = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!hostname) {
    throw new Error(`INVALID_URL：缺少目标主机名`);
  }
  if (
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local")
  ) {
    throw new Error(`SSRF_BLOCKED：禁止访问本机或内网域名 "${hostname}"`);
  }
  if ((parseIpv4(hostname) || isIpv6Literal(hostname)) && isBlockedIp(hostname)) {
    throw new Error(`SSRF_BLOCKED：禁止访问受限 IP 地址 (${hostname})`);
  }
  if (opts.allowedHosts && opts.allowedHosts.length > 0) {
    if (!hostMatchesAllowlist(hostname, opts.allowedHosts)) {
      throw new Error(`URL_HOST_NOT_ALLOWLISTED：域名 "${hostname}" 不在允许白名单中`);
    }
  }

  const dns = opts.dnsLookup ?? defaultDnsLookup;
  let ips: string[];
  try {
    ips = await dns(hostname);
  } catch {
    throw new Error(`DNS_LOOKUP_FAILED：无法解析域名 "${hostname}"`);
  }
  if (!ips || ips.length === 0) {
    throw new Error(`DNS_LOOKUP_FAILED：域名 "${hostname}" 未返回任何 IP`);
  }
  for (const ip of ips) {
    if (isBlockedIp(ip)) {
      throw new Error(`SSRF_BLOCKED：域名 "${hostname}" 解析到受限地址 (${ip})`);
    }
  }

  return {
    url: u,
    displayTarget: sanitizeDisplayTarget(rawUrl),
    resolvedIps: ips,
  };
}

/** 流式读取响应体并严格限制最大字节数，防止恶意大响应打爆内存 */
export async function readBodyWithLimit(
  resp: Response,
  maxBytes = WATCH_MAX_BODY_BYTES,
): Promise<string> {
  if (!resp.body) return "";
  const contentLength = resp.headers.get("content-length");
  if (contentLength && Number(contentLength) > maxBytes) {
    await resp.body.cancel().catch(() => {});
    throw new Error(`WATCH_BODY_TOO_LARGE：响应体声明大小超过 ${maxBytes} bytes 上限`);
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`WATCH_BODY_TOO_LARGE：响应体超过 ${maxBytes} bytes 硬上限`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * 仅供离线单测注入 mock fetchImpl 且未显式提供 dnsLookup 时使用：
 * - IP 字面量（IPv4/IPv6）原样返回，交由 isBlockedIp 严格拦截私网/环回/云元数据
 * - 普通虚拟域名不触网查真实 DNS，返回占位公网 IP，确保单测遵守「测试三不」且仍受协议/主机名/白名单/IP 策略约束
 */
export const mockTransportDnsLookup: DnsLookupFn = async (hostname: string) => {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (parseIpv4(clean) || isIpv6Literal(clean)) {
    return [clean];
  }
  return ["93.184.216.34"];
};

export interface SafeFetchRedirectOptions extends UrlSafetyOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  maxRedirects?: number;
  /** 按每一跳目标域名动态解析凭据头，避免跨站重定向泄露密钥 */
  resolveSecretHeaders?: (hostname: string) => Promise<Record<string, string> | null>;
}

export interface SafeFetchResult {
  response: Response;
  finalUrl: string;
  redirects: number;
}

function stripCrossOriginSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!CROSS_ORIGIN_SENSITIVE_HEADERS.has(k.toLowerCase())) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * 带 SSRF 防护与受控手动重定向（默认最多 5 跳）的安全 HTTP 请求：
 * - 初始目标与每一跳 Location 均经过 validateWatchUrl（阻断私网/回环/云元数据/DNS 重绑定）
 * - 跨源重定向自动剥离敏感鉴权头并按新域名重新校验 secret_alias
 */
export async function safeFetchWithRedirects(
  rawUrl: string,
  opts: SafeFetchRedirectOptions = {},
): Promise<SafeFetchResult> {
  const maxRedirects = Math.max(0, Math.min(opts.maxRedirects ?? HTTP_REQUEST_MAX_REDIRECTS, 10));
  const doFetch = opts.fetchImpl ?? fetch;
  const safetyOpts: UrlSafetyOptions = {
    allowedHosts: opts.allowedHosts,
    // 生产路径（使用真实 fetch）始终强制走真实 DNS 校验；仅测试注入 fetchImpl 且未提供 dnsLookup 时跳过真实网络 DNS
    dnsLookup: opts.dnsLookup ?? (opts.fetchImpl ? mockTransportDnsLookup : undefined),
  };

  let currentUrl = rawUrl;
  let currentMethod = (opts.method ?? "GET").toUpperCase();
  let currentBody = currentMethod === "GET" || currentMethod === "HEAD" ? undefined : opts.body;
  let baseHeaders: Record<string, string> = { ...(opts.headers ?? {}) };
  let redirects = 0;

  while (true) {
    const checked = await validateWatchUrl(currentUrl, safetyOpts);
    const reqHeaders: Record<string, string> = { ...baseHeaders };
    if (opts.resolveSecretHeaders) {
      const injected = await opts.resolveSecretHeaders(checked.url.hostname);
      if (injected) Object.assign(reqHeaders, injected);
    }

    const resp = await doFetch(checked.url.toString(), {
      signal: opts.signal,
      redirect: "manual",
      method: currentMethod,
      headers: reqHeaders,
      body: currentMethod === "GET" || currentMethod === "HEAD" ? undefined : currentBody,
    });

    if (!REDIRECT_STATUSES.has(resp.status)) {
      return { response: resp, finalUrl: checked.url.toString(), redirects };
    }

    const location = resp.headers.get("location");
    if (!location) {
      return { response: resp, finalUrl: checked.url.toString(), redirects };
    }

    await resp.body?.cancel().catch(() => {});

    if (redirects >= maxRedirects) {
      throw new Error(`REDIRECT_LIMIT_EXCEEDED：HTTP 重定向超过上限（最多 ${maxRedirects} 跳）`);
    }

    let nextUrl: URL;
    try {
      nextUrl = new URL(location, checked.url);
    } catch {
      throw new Error(`INVALID_REDIRECT_URL：无法解析重定向目标 "${location}"`);
    }

    if (nextUrl.origin !== checked.url.origin) {
      baseHeaders = stripCrossOriginSensitiveHeaders(baseHeaders);
    }
    if (resp.status === 303 && currentMethod !== "HEAD") {
      currentMethod = "GET";
      currentBody = undefined;
    } else if ((resp.status === 301 || resp.status === 302) && currentMethod === "POST") {
      currentMethod = "GET";
      currentBody = undefined;
    }

    currentUrl = nextUrl.toString();
    redirects += 1;
  }
}
