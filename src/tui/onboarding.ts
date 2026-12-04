import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { expandHome } from "../config.ts";
import {
  Container,
  Input,
  Key,
  matchesKey,
  ProcessTerminal,
  Spacer,
  Text,
  TuiAltScreen,
  type Terminal,
} from "../host.ts";

/**
 * 首次启动且未发现任何 Vault 时，用最小 pi-tui 表单引导用户指定或创建知识库目录。
 * 选完即关闭临时终端实例，将终端完整交还给后续启动的原生 pi InteractiveMode。
 * 用户按 Esc / Ctrl+C 取消时返回 undefined。
 */
export function runVaultOnboarding(
  defaultDir = join(homedir(), "pipa-vault"),
  terminal: Terminal = new ProcessTerminal(),
): Promise<string | undefined> {
  return new Promise((resolvePromise) => {
    const tui = new TuiAltScreen(terminal, true);
    tui.start();

    const root = new Container();
    const input = new Input({
      prompt: "Vault 路径 › ",
      placeholder: defaultDir,
    });
    input.setValue(defaultDir);
    const errorText = new Text("", 2, 0);

    root.addChild(new Spacer(1));
    root.addChild(new Text("欢迎使用 pipa — 首次启动初始化 Vault", 2, 0));
    root.addChild(new Spacer(1));
    root.addChild(new Text("pipa 把全部笔记与可同步配置放在你的 Vault 目录里：", 2, 0));
    root.addChild(new Text("  · 90-Meta/pipa.yaml    可同步配置（并发数、轮换阈值等）", 2, 0));
    root.addChild(new Text("  · .pipa/               本机运行态、会话与凭证（自动写 .gitignore）", 2, 0));
    root.addChild(new Text("  提示：若 Vault 在 iCloud Drive / Dropbox，请在云盘设置中排除 .pipa/ 目录。", 2, 0));
    root.addChild(new Spacer(1));
    root.addChild(input);
    root.addChild(errorText);
    root.addChild(new Spacer(1));
    root.addChild(new Text("Enter 确认并进入 pi · Esc / Ctrl+C 取消退出", 2, 0));

    let done = false;
    const finish = (val: string | undefined) => {
      if (done) return;
      done = true;
      unsub();
      tui.stop({ preserveScreen: false });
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
        errorText.setText(`无法创建目录：${err instanceof Error ? err.message : String(err)}`);
        tui.requestRender();
      }
    };

    tui.addChild(root);
    tui.setFocus(input);
    tui.requestRender(true);
  });
}
