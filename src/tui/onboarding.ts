import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { expandHome } from "../config.ts";
import {
  Container,
  Input,
  Key,
  matchesKey,
  saveProviderApiKey,
  SelectList,
  Spacer,
  Text,
  type SelectItem,
  type TUI,
} from "../host.ts";
import { createSelectListTheme, type TuiTheme } from "./theme.ts";

const PROVIDERS: SelectItem[] = [
  { value: "anthropic", label: "Anthropic (Claude)", description: "填写 ANTHROPIC API Key" },
  { value: "openai", label: "OpenAI", description: "填写 OpenAI API Key" },
  { value: "google", label: "Google Gemini", description: "填写 Gemini API Key" },
  { value: "deepseek", label: "DeepSeek", description: "填写 DeepSeek API Key" },
  { value: "openrouter", label: "OpenRouter", description: "填写 OpenRouter API Key" },
  { value: "__custom__", label: "自定义 Provider ID", description: "手动输入 provider 标识" },
];

/**
 * 首次启动未发现 Vault 时，在 TUI 内引导用户指定或创建知识库目录。
 * 用户按 Esc / Ctrl+C 取消时返回 undefined。
 */
export function runVaultOnboarding(tui: TUI, theme: TuiTheme, defaultDir = join(homedir(), "pipa-vault")): Promise<string | undefined> {
  return new Promise((resolvePromise) => {
    const root = new Container();
    const input = new Input({
      prompt: "Vault 路径 › ",
      placeholder: defaultDir,
      placeholderStyle: (s) => theme.dim(s),
    });
    input.setValue(defaultDir);
    const errorText = new Text("", 2, 0);

    root.addChild(new Spacer(1));
    root.addChild(new Text(theme.brand("欢迎使用 pipa — 首次启动初始化 Vault"), 2, 0));
    root.addChild(new Spacer(1));
    root.addChild(new Text(theme.text("pipa 把全部笔记与可同步配置放在你的 Vault 目录里："), 2, 0));
    root.addChild(new Text(theme.muted("  · 90-Meta/pipa.yaml    可同步配置（主题、并发数、轮换阈值）"), 2, 0));
    root.addChild(new Text(theme.muted("  · .pipa/               本机运行态、密钥与审计（已自动写 .gitignore）"), 2, 0));
    root.addChild(new Text(theme.warn("  提示：若 Vault 放在 iCloud Drive / Dropbox，请在云盘设置里排除 .pipa/ 目录。"), 2, 0));
    root.addChild(new Spacer(1));
    root.addChild(input);
    root.addChild(errorText);
    root.addChild(new Text(theme.dim("Enter 确认并初始化 · Esc / Ctrl+C 取消退出"), 2, 0));

    let done = false;
    const finish = (val: string | undefined) => {
      if (done) return;
      done = true;
      unsub();
      tui.clear();
      resolvePromise(val);
    };

    const unsub = tui.addInputListener((data) => {
      if (matchesKey(data, Key.ctrl("c")) || matchesKey(data, Key.escape)) {
        finish(undefined);
        return { consume: true };
      }
      return undefined;
    });

    input.onEscape = () => finish(undefined);
    input.onSubmit = (raw) => {
      const target = resolve(process.cwd(), expandHome(raw.trim() || defaultDir));
      try {
        if (!existsSync(target)) mkdirSync(target, { recursive: true });
        finish(realpathSync(target));
      } catch (err) {
        errorText.setText(theme.danger(`无法创建目录：${err instanceof Error ? err.message : String(err)}`));
        tui.requestRender();
      }
    };

    tui.clear();
    tui.addChild(root);
    tui.setFocus(input);
    tui.requestRender(true);
  });
}

/**
 * 首次启动找不到任何可用模型凭证时，在 TUI 内引导用户填入 API Key。
 * 凭证只写入 <VAULT>/.pipa/pi-agent/auth.json（0600），绝不写回 ~/.pi/agent/。
 */
export function runAuthOnboarding(tui: TUI, theme: TuiTheme, runtimeDir: string): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const root = new Container();
    const list = new SelectList(PROVIDERS, PROVIDERS.length, createSelectListTheme(theme));
    const providerInput = new Input({ prompt: "Provider ID › ", placeholder: "例如 openai", placeholderStyle: (s) => theme.dim(s) });
    const keyInput = new Input({ prompt: "API Key › ", placeholder: "输入后按 Enter 保存（仅存于 .pipa/pi-agent/auth.json）", placeholderStyle: (s) => theme.dim(s) });
    const statusText = new Text("", 2, 0);

    let step: "provider" | "custom" | "key" = "provider";
    let selectedProvider = "anthropic";

    const renderStep = () => {
      root.clear();
      root.addChild(new Spacer(1));
      root.addChild(new Text(theme.brand("尚未检测到可用模型凭证"), 2, 0));
      root.addChild(new Text(theme.muted(`凭证将只保存在 ${runtimeDir}/pi-agent/auth.json（0600），绝不修改 ~/.pi/agent/`), 2, 0));
      root.addChild(new Spacer(1));
      if (step === "provider") {
        root.addChild(new Text(theme.text("1. 请选择模型提供商："), 2, 0));
        root.addChild(list);
        root.addChild(new Text(theme.dim("↑/↓ 选择 · Enter 确认 · Esc 退出"), 2, 0));
        tui.setFocus(list);
      } else if (step === "custom") {
        root.addChild(new Text(theme.text("1. 输入自定义 Provider ID："), 2, 0));
        root.addChild(providerInput);
        root.addChild(new Text(theme.dim("Enter 下一步 · Esc 返回"), 2, 0));
        tui.setFocus(providerInput);
      } else {
        root.addChild(new Text(theme.text(`2. 输入 ${theme.accent(selectedProvider)} 的 API Key：`), 2, 0));
        root.addChild(keyInput);
        root.addChild(new Text(theme.dim("Enter 保存并继续 · Esc 返回"), 2, 0));
        tui.setFocus(keyInput);
      }
      root.addChild(statusText);
      tui.requestRender(true);
    };

    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      unsub();
      tui.clear();
      resolvePromise(ok);
    };

    const unsub = tui.addInputListener((data) => {
      if (matchesKey(data, Key.ctrl("c"))) {
        finish(false);
        return { consume: true };
      }
      return undefined;
    });

    list.onCancel = () => finish(false);
    list.onSelect = (item) => {
      statusText.setText("");
      if (item.value === "__custom__") {
        step = "custom";
      } else {
        selectedProvider = item.value;
        step = "key";
      }
      renderStep();
    };

    providerInput.onEscape = () => {
      step = "provider";
      renderStep();
    };
    providerInput.onSubmit = (val) => {
      if (!val.trim()) return;
      selectedProvider = val.trim();
      step = "key";
      renderStep();
    };

    keyInput.onEscape = () => {
      step = "provider";
      renderStep();
    };
    keyInput.onSubmit = (val) => {
      if (!val.trim()) return;
      try {
        saveProviderApiKey(runtimeDir, selectedProvider, val.trim());
        finish(true);
      } catch (err) {
        statusText.setText(theme.danger(`保存失败：${err instanceof Error ? err.message : String(err)}`));
        tui.requestRender();
      }
    };

    tui.clear();
    tui.addChild(root);
    renderStep();
  });
}
