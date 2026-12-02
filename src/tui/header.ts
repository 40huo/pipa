import { basename } from "node:path";
import { truncateToWidth, visibleWidth, type Component } from "../host.ts";
import { fitLine, type TuiTheme } from "./theme.ts";

export interface HeaderSnapshot {
  vaultPath: string;
  modelLabel?: string;
  busy: boolean;
  workersUsed: number;
  workersMax: number;
  contextPercent?: number | null;
  pendingCount: number;
  spinnerFrame: string;
}

function shortModelName(label: string | undefined): string {
  if (!label) return "未配置模型";
  const parts = label.split("/");
  return parts.length > 1 ? parts.slice(-1)[0] : label;
}

/** 固定 1 行顶栏：Vault 名称、待决提醒、Router 状态、活跃 Worker 槽位与上下文占用。 */
export class HeaderComponent implements Component {
  private readonly getSnapshot: () => HeaderSnapshot;
  private readonly theme: TuiTheme;

  constructor(getSnapshot: () => HeaderSnapshot, theme: TuiTheme) {
    this.getSnapshot = getSnapshot;
    this.theme = theme;
  }

  invalidate(): void {}

  render(width: number): string[] {
    const s = this.getSnapshot();
    const vaultName = basename(s.vaultPath) || s.vaultPath;
    const statusDot = s.busy ? this.theme.warn(s.spinnerFrame) : this.theme.success("●");
    const pendingBadge = s.pendingCount > 0 ? this.theme.warn(` [待决 ${s.pendingCount} · Ctrl+G]`) : "";
    const left = ` ${this.theme.brand("pipa")} ${this.theme.dim("·")} ${this.theme.text(vaultName)}${pendingBadge}`;

    const ctxPart = s.contextPercent !== null && s.contextPercent !== undefined
      ? ` ${this.theme.dim("·")} Ctx ${Math.round(s.contextPercent)}%`
      : "";
    const workersText = `${s.workersUsed}/${s.workersMax}`;
    const workersPart = s.workersUsed > 0 ? this.theme.accent(`Workers ${workersText}`) : this.theme.muted(`Workers ${workersText}`);
    const right = `${statusDot} ${this.theme.text(shortModelName(s.modelLabel))} ${this.theme.dim("·")} ${workersPart}${ctxPart} `;

    const safeWidth = Math.max(1, width);
    const leftW = visibleWidth(left);
    const rightW = visibleWidth(right);
    if (leftW + rightW + 2 <= safeWidth) {
      const gap = "─".repeat(safeWidth - leftW - rightW - 2);
      return [fitLine(`${left} ${this.theme.border(gap)} ${right}`, safeWidth, this.theme.headerBg)];
    }
    const merged = truncateToWidth(`${left} · ${right}`, safeWidth, "…");
    return [fitLine(merged, safeWidth, this.theme.headerBg)];
  }
}
