// 本地时钟：所有写进 vault 的日期与时间都从这里出，按配置的时区计算。
const PARTS: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  weekday: "short",
};

export class Clock {
  readonly tz: string;
  private formatter?: Intl.DateTimeFormat;

  constructor(tz: string) {
    this.tz = tz;
  }

  parts(d: Date = new Date()) {
    const o: Record<string, string> = {};
    this.formatter ??= new Intl.DateTimeFormat("en-US", { timeZone: this.tz, ...PARTS });
    for (const p of this.formatter.formatToParts(d)) o[p.type] = p.value;
    return { y: o.year, mo: o.month, d: o.day, h: o.hour, mi: o.minute, s: o.second, wd: o.weekday };
  }

  /** YYYY-MM-DD */
  date(d: Date = new Date()): string {
    const p = this.parts(d);
    return `${p.y}-${p.mo}-${p.d}`;
  }

  /** YYYYMMDD，用在 ID 里 */
  compact(d: Date = new Date()): string {
    const p = this.parts(d);
    return `${p.y}${p.mo}${p.d}`;
  }

  /** YYYY-MM-DDTHH:mm:ss，本地墙钟，不带时区后缀 */
  stamp(d: Date = new Date()): string {
    const p = this.parts(d);
    return `${p.y}-${p.mo}-${p.d}T${p.h}:${p.mi}:${p.s}`;
  }

  /** 一天里的第几分钟，用来判断时间窗口 */
  minuteOfDay(d: Date = new Date()): number {
    const p = this.parts(d);
    return Number(p.h) * 60 + Number(p.mi);
  }

  isWeekend(d: Date = new Date()): boolean {
    const wd = this.parts(d).wd;
    return wd === "Sat" || wd === "Sun";
  }
}
