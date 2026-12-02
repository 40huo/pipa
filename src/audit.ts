import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "./clock.ts";

/** 文件的最后一个字节是不是换行；空文件算是有。 */
function endsWithNewline(file: string): boolean {
  const size = statSync(file).size;
  if (size === 0) return true;
  const fd = openSync(file, "r");
  const last = Buffer.alloc(1);
  try {
    readSync(fd, last, 0, 1, size - 1);
  } finally {
    closeSync(fd);
  }
  return last[0] === 10;
}

/**
 * 谁做的。kernel 是内核自己的事实性改动（置 running、记失败、补送……）；router / worker 是模型经工具做的；
 * human 是人在页面上的操作，以及内核之外对任务笔记的修改（通常是人在 Obsidian 里改）。
 */
export type Actor = "human" | "router" | "worker" | "kernel";

/** 审计日志里的一行：谁、何时、做了什么、对哪个任务。只记事实，不记内容。 */
export interface AuditEvent {
  /** 本地墙钟，无时区后缀。 */
  t: string;
  actor: Actor;
  action: string;
  taskId?: string;
  [field: string]: unknown;
}

/**
 * 像密钥的片段。审计日志也是日志，不许进密钥（AGENTS.md 硬约束 8）。
 * 这是按模式的纵深防御，认不出的一律漏过——和 DENY 一样，不是安全保证。
 */
// 键分两类。密码类的值不论长短都抹；令牌类的值要够长才像密钥——
// 「今天用了多少 token: 1234」是 Router 的日报用语，不该被抹成 token: ***。
// 键与值之间的分隔符连同空格原样保留（$2），抹掉的是值本身。
const PASSWORD_KEYS = "password|passwd|pwd|secret|authorization|cookie|signing[_-]?key|private[_-]?key";
const TOKEN_KEYS = "token|api[_-]?key|access[_-]?key|session[_-]?id";
const SEP = `["']?[ \\t]*[:=][ \\t]*`;

const SECRETS: [RegExp, string][] = [
  // Authorization: Bearer xxx
  [/(?<![A-Za-z0-9])(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***"],
  // 带引号的值，整段连引号一起换掉：--password="my pass word"
  [new RegExp(`(?<![A-Za-z0-9])(${PASSWORD_KEYS}|${TOKEN_KEYS})(${SEP})("[^"]*"|'[^']*')`, "gi"), "$1$2***"],
  // 不带引号的值：密码类
  [new RegExp(`(?<![A-Za-z0-9])(${PASSWORD_KEYS})(${SEP})[^\\s"',;&|)}\\]]+`, "gi"), "$1$2***"],
  // 不带引号的值：令牌类，至少 8 个字符
  [new RegExp(`(?<![A-Za-z0-9])(${TOKEN_KEYS})(${SEP})[^\\s"',;&|)}\\]]{8,}`, "gi"), "$1$2***"],
  // 常见密钥的固定前缀
  [/(?<![A-Za-z0-9])(sk|pk|rk|ghp|gho|ghu|ghs|github_pat|xox[baprs]|AKIA|ASIA|AIza|glpat|shpati|dop_v1|shpss)[-_][A-Za-z0-9_-]{12,}/g, "***"],
  // JWT
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "***"],
  // 地址里的凭据：?sig=xxx、//user:pass@host（access_token= 一类已被上面的键值对规则盖住）
  [/([?&](?:token|key|sig|signature|auth)=)[^&\s]+/gi, "$1***"],
  [/\/\/[^/\s:@]+:[^/\s:@]+@/g, "//***:***@"],
];

/** 抹掉像密钥的片段。 */
export function redact(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRETS) out = out.replace(pattern, replacement);
  return out;
}

/**
 * 审计里的一小段文本：压成一行、截断、再抹掉像密钥的片段（先截断后抹，截断出来的半个密钥也一样抹掉）。
 * 命令、提问、回答经它进来；笔记正文与完整 prompt 从不进来。
 */
export function snippet(value: unknown, max: number): string {
  const raw = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  const oneLine = raw.replace(/\s+/g, " ").trim();
  return redact(oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine);
}

/** 内核、连接器或 agent 刚写过任务笔记之后的这段时间里，文件监听看到的变化不算人改的。 */
const SELF_WRITE_WINDOW_MS = 2_000;

/**
 * 追加式的审计日志：`<VAULT>/.pipa/audit/YYYY-MM.jsonl`，一月一个文件，旧文件想删就删。
 * 只记事实——谁、何时、哪个任务、哪条规则；命令、提问、回答只留脱敏后的短片段。
 * 不记笔记正文、完整 prompt、密钥与绝对路径。写不进去也不挡正事，但会出声。
 */
export class Audit {
  private readonly dir: string;
  private readonly clock: Clock;
  /** 刚被自己人写过的文件 → 这个痕迹到什么时候过期。 */
  private selfWrites = new Map<string, number>();
  private selfWriteUntil = 0;

  constructor(home: string, clock: Clock) {
    this.dir = join(home, "audit");
    this.clock = clock;
  }

  add(actor: Actor, action: string, fields: Record<string, unknown> = {}): void {
    // t / actor / action 放在后面：调用方带进来的同名字段盖不掉它们。
    const event: AuditEvent = { ...fields, t: this.clock.stamp(), actor, action };
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const file = this.file(event.t);
      // 上次断电可能留了半截行：先补上换行，别让这一条接在它后面、两条一起坏掉。
      if (existsSync(file) && !endsWithNewline(file)) appendFileSync(file, "\n");
      // 只追加一行。文件第一次建出来时收紧权限：里面会有人的回答。
      appendFileSync(file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
    } catch (error) {
      console.error(`[audit] 审计日志写不进去（${this.dir}）：`, String((error as Error)?.message ?? error));
    }
  }

  /** 最近的事件，旧→新。跨月时从新文件往旧文件翻，凑够 limit 条为止。 */
  tail(limit = 100): AuditEvent[] {
    const out: AuditEvent[] = [];
    for (const name of this.months()) {
      for (const event of this.read(join(this.dir, name)).reverse()) {
        out.push(event);
        if (out.length >= limit) return out.reverse();
      }
    }
    return out.reverse();
  }

  /** 某一天（本地日期 YYYY-MM-DD）的全部事件。只看那个月的文件。 */
  on(day: string): AuditEvent[] {
    return this.read(join(this.dir, `${day.slice(0, 7)}.jsonl`)).filter((event) => event.t.startsWith(day));
  }

  /**
   * 内核、连接器或 agent 刚写过某个文件（知道是哪个）；或刚跑完一条能写文件的命令，如 bash（不知道写了哪个）。
   * 随后文件监听看到的对应变化不算人改的。宁可漏记一条，也不能把 agent 的写入记到人头上。
   */
  noteSelfWrite(file?: string): void {
    const until = Date.now() + SELF_WRITE_WINDOW_MS;
    if (file) this.selfWrites.set(file, until);
    else this.selfWriteUntil = until;
    if (this.selfWrites.size > 50) {
      for (const [name, expiry] of this.selfWrites) {
        if (expiry < Date.now()) this.selfWrites.delete(name);
      }
    }
  }

  /** 这个文件最近的改动是不是自己人写的。不给文件就只看全局窗口。 */
  recentSelfWrite(file?: string): boolean {
    return Date.now() < this.selfWriteUntil || (!!file && (this.selfWrites.get(file) ?? 0) > Date.now());
  }

  private file(stamp: string): string {
    return join(this.dir, `${stamp.slice(0, 7)}.jsonl`);
  }

  private months(): string[] {
    if (!existsSync(this.dir)) return [];
    try {
      return readdirSync(this.dir)
        .filter((name) => /^\d{4}-\d{2}\.jsonl$/.test(name))
        .sort()
        .reverse();
    } catch {
      // 这个路径被别的东西占了（比如一个同名文件）：当作没有历史。add 那边已经报过错。
      return [];
    }
  }

  private read(file: string): AuditEvent[] {
    if (!existsSync(file)) return [];
    const out: AuditEvent[] = [];
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line) continue;
      try {
        out.push(JSON.parse(line) as AuditEvent);
      } catch {
        // 写到一半断电留下的半截行：跳过这一行，别让它坏掉整本账。
      }
    }
    return out;
  }
}
