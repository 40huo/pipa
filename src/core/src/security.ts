// 物理安全底线：Bearer 常量时间鉴权、域名白名单凭证注入代理（密钥永不进 Prompt/黑板/沙箱）、纵深命令 DENY 校验
import type { SecretProxy } from "@pipa/platform";

/** 常量时间字符串比对，防止时序侧信道攻击 */
export function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ba = enc.encode(a);
  const bb = enc.encode(b);
  const len = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

/** 校验 Authorization: Bearer <token>；未配置 masterSecret 时仅用于本地开发测试放行 */
export function verifyBearerAuth(authHeader: string | null | undefined, masterSecret?: string): boolean {
  if (!masterSecret) return true;
  if (!authHeader) return false;
  const prefix = "Bearer ";
  if (!authHeader.startsWith(prefix)) return false;
  const token = authHeader.slice(prefix.length).trim();
  if (!token) return false;
  return constantTimeEqual(token, masterSecret);
}

export interface SecretRule {
  /** 凭证别名，模型只看到 alias，永远看不到 secret */
  alias: string;
  /** 允许注入该凭证的域名白名单（精确域名或 *.example.com） */
  allowedDomains: string[];
  headerName: string;
  /** 例如 "Bearer " */
  headerPrefix?: string;
  secret: string;
}

function domainMatches(host: string, pattern: string): boolean {
  const h = host.toLowerCase();
  const p = pattern.toLowerCase();
  if (p.startsWith("*.")) {
    const suffix = p.slice(1); // '.example.com'
    return h.endsWith(suffix) && h.length > suffix.length;
  }
  return h === p;
}

/**
 * 凭证注入代理实现：
 * 即使 Prompt 被注入诱导模型向攻击者域名发送 secret_alias，域名白名单也会在物理层拒绝注入。
 */
export class AllowlistedSecretProxy implements SecretProxy {
  private readonly rules: Map<string, SecretRule>;

  constructor(rules: SecretRule[] = []) {
    this.rules = new Map(rules.map((r) => [r.alias, r]));
  }

  async resolveHeaders(domain: string, alias: string): Promise<Record<string, string> | null> {
    const rule = this.rules.get(alias);
    if (!rule) return null;
    const allowed = rule.allowedDomains.some((pat) => domainMatches(domain, pat));
    if (!allowed) {
      throw new Error(`凭证代理拦截：凭证 "${alias}" 未授权发往域名 "${domain}"`);
    }
    return {
      [rule.headerName]: `${rule.headerPrefix ?? ""}${rule.secret}`,
    };
  }
}

const COMMAND_DENY_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+\/(?:\s|$|\*)/, reason: "禁止递归删除根目录" },
  { pattern: /:\(\)\s*\{\s*:\|:&\s*\}\s*;\s*:/, reason: "禁止 Fork 炸弹" },
  { pattern: /\b(?:cat|less|head|tail|cp|scp|curl|nc)\b[^|;&]*~\/\.ssh\b/, reason: "禁止读取 SSH 私钥目录" },
  { pattern: /\b(?:mkfs|dd\s+if=.*of=\/dev\/)/, reason: "禁止底层块设备破坏命令" },
  { pattern: /\b(?:curl|wget)\b[^|]*\|\s*(?:ba)?sh\b/, reason: "禁止直接管道执行远程未审脚本" },
];

/** 沙箱与 Edge 命令纵深防御（注意：这只是纵深防线，不是完整沙箱隔离本身） */
export function checkCommandSafety(cmd: string): { ok: true } | { ok: false; reason: string } {
  for (const rule of COMMAND_DENY_PATTERNS) {
    if (rule.pattern.test(cmd)) {
      return { ok: false, reason: rule.reason };
    }
  }
  return { ok: true };
}
