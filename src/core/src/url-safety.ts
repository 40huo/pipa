// 外部事件订阅安全边界（PiPa v3.3 Phase 4A）：
// - 仅允许 http/https，禁止 userinfo，display_target 剥离 query/hash/userinfo
// - 创建与每次请求前经 DNS 解析逐 IP 拦截私网/环回/云元数据/IPv6 非公网段（防 SSRF & DNS Rebinding）
// - 支持可选域名白名单（PIPA_WATCH_ALLOWED_HOSTS）
// - 流式读取响应体硬上限（默认 256KB）与单次超时（默认 10s）
import { lookup } from "node:dns/promises";

export const WATCH_FETCH_TIMEOUT_MS = 10_000;
export const WATCH_MAX_BODY_BYTES = 262_144; // 256KB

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
  const u = typeof rawUrl === "string" ? new URL(rawUrl) : rawUrl;
  return `${u.origin}${u.pathname}`;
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
  const hostname = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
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
    displayTarget: sanitizeDisplayTarget(u),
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
