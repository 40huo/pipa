import {
  CombinedAutocompleteProvider,
  Editor,
  truncateToWidth,
  type Component,
  type Focusable,
  type SlashCommand,
} from "../host.ts";
import { createEditorTheme, type TuiTheme } from "./theme.ts";

export interface ComposerStatus {
  busy: boolean;
  hasPendingAsk: boolean;
  askFocused: boolean;
}

export const BUILTIN_TUI_COMMANDS: SlashCommand[] = [
  { name: "help", description: "显示 TUI 命令与快捷键速查" },
  { name: "status", description: "查看运行事实：任务数、Worker 与今日用量" },
  { name: "tasks", description: "查看未结束任务与运行中的 Worker" },
  { name: "model", description: "查看或切换 Router 模型（/model <ref>）", argumentHint: "[provider/model]" },
  { name: "schedules", description: "查看日程，或 /schedules run <id> 立即触发", argumentHint: "[run <id>]" },
  { name: "logs", description: "查看最近后台运行日志（/logs [条数]）", argumentHint: "[n]" },
  { name: "expand", description: "切换后台定时/闲时轮次的折叠与展开" },
  { name: "rotate", description: "手动轮换 Router 会话" },
  { name: "quit", description: "干净退出 pipa" },
];

/** 底部多行输入器：组合 Editor、动态 / 命令补全与快捷键提示条。 */
export class ComposerComponent implements Component, Focusable {
  focused = false;
  readonly editor: Editor;
  private readonly theme: TuiTheme;
  private readonly vaultRoot: string;
  private readonly getStatus: () => ComposerStatus;
  private routerCommands: SlashCommand[] = [];

  constructor(
    tui: ConstructorParameters<typeof Editor>[0],
    vaultRoot: string,
    theme: TuiTheme,
    getStatus: () => ComposerStatus,
    onSubmit: (text: string) => void,
  ) {
    this.vaultRoot = vaultRoot;
    this.theme = theme;
    this.getStatus = getStatus;
    this.editor = new Editor(tui, createEditorTheme(theme), { paddingX: 1, autocompleteMaxVisible: 6 });
    this.editor.onSubmit = (raw) => {
      const trimmed = raw.trim();
      if (!trimmed) return;
      this.editor.setText("");
      this.editor.addToHistory(trimmed);
      onSubmit(trimmed);
    };
    this.refreshAutocomplete();
  }

  get capturesViewportInput(): boolean {
    return this.editor.isShowingAutocomplete();
  }

  updateCommands(commands: { name: string; description?: string; argumentHint?: string }[]): void {
    this.routerCommands = commands.map((c) => ({
      name: c.name,
      description: c.description ?? "Vault 命令模板",
      argumentHint: c.argumentHint,
    }));
    this.refreshAutocomplete();
  }

  private refreshAutocomplete(): void {
    const merged = new Map<string, SlashCommand>();
    for (const cmd of BUILTIN_TUI_COMMANDS) merged.set(cmd.name, cmd);
    for (const cmd of this.routerCommands) if (!merged.has(cmd.name)) merged.set(cmd.name, cmd);
    this.editor.setAutocompleteProvider(new CombinedAutocompleteProvider([...merged.values()], this.vaultRoot, null));
  }

  invalidate(): void {
    this.editor.invalidate();
  }

  handleInput(data: string): void {
    this.editor.focused = this.focused;
    this.editor.handleInput(data);
  }

  render(width: number): string[] {
    this.editor.focused = this.focused;
    const editorLines = this.editor.render(width);
    const status = this.getStatus();
    const parts = status.busy
      ? ["Enter 插话", "Esc 中止当前轮", "PgUp/PgDn 滚动"]
      : ["Enter 发送", "Shift+Enter 换行", "/ 命令", "Ctrl+C×2 退出"];
    if (status.hasPendingAsk && !status.askFocused) parts.splice(1, 0, "Ctrl+G 回答待决");
    const hint = truncateToWidth(` ${this.theme.dim(parts.join(" · "))}`, Math.max(1, width), "…");
    return [...editorLines, hint];
  }
}
