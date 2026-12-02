import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { bootRuntime, type PipaRuntime } from "../boot.ts";
import { discoverVault, loadVaultConfig, migrateLegacyIfNeeded, PIPA_HOME, vaultRuntimeDir } from "../config.ts";
import {
  isKeyRelease,
  Key,
  matchesKey,
  ProcessTerminal,
  ScrollView,
  Text,
  TuiAltScreen,
  VStack,
} from "../host.ts";
import { LogCapture } from "../logger.ts";
import { ensureVault } from "../template.ts";
import { AskBarComponent } from "./ask-bar.ts";
import { ComposerComponent } from "./composer.ts";
import { TuiController } from "./controller.ts";
import { HeaderComponent } from "./header.ts";
import { runAuthOnboarding, runVaultOnboarding } from "./onboarding.ts";
import { StreamComponent, StreamState } from "./stream.ts";
import { createTuiTheme } from "./theme.ts";

export interface RunTuiOptions {
  vaultArg?: string;
  envVault?: string;
  globalHome?: string;
}

function isMissingModelError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.includes("没有可用的模型");
}

/** 启动基于 pi-tui 的终端控制室；同进程直连 Kernel + Bus，退出即干净停机。 */
export async function runTuiMode(opts: RunTuiOptions = {}): Promise<void> {
  process.title = "pipa";
  const globalHome = opts.globalHome ?? PIPA_HOME;
  const logCapture = new LogCapture();
  logCapture.install();

  const terminal = new ProcessTerminal();
  const tui = new TuiAltScreen(terminal, true, undefined, { mouse: true, copyOnSelect: true });
  tui.start();

  let runtime: PipaRuntime | undefined;
  let controller: TuiController | undefined;
  let shuttingDown = false;
  let ctrlCTimer: ReturnType<typeof setTimeout> | undefined;
  let ctrlCArmed = false;

  const cleanup = async (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (ctrlCTimer) clearTimeout(ctrlCTimer);
    controller?.dispose();
    // AltScreen 必须 preserveScreen: true，否则退出时会把整段历史渲染倾倒回主屏。
    tui.stop({ preserveScreen: true });
    try {
      await runtime?.stop();
    } catch (error) {
      logCapture.restore();
      console.error("[pipa] 退出清理异常：", error);
    }
    logCapture.restore();
    process.exit(exitCode);
  };

  const onSigInt = () => void cleanup(0);
  const onSigTerm = () => void cleanup(0);
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  try {
    const preTheme = createTuiTheme("dark");
    const discovered = discoverVault({ cliArg: opts.vaultArg, envVault: opts.envVault, globalHome });
    const vault = discovered?.vault ?? (await runVaultOnboarding(tui, preTheme));
    if (!vault) {
      await cleanup(0);
      return;
    }

    if (existsSync(vault)) migrateLegacyIfNeeded(realpathSync(vault), globalHome);
    ensureVault(vault);
    const runtimeDir = vaultRuntimeDir(vault);
    logCapture.setFile(join(runtimeDir, "pipa.log"));
    const cfg = loadVaultConfig(vault, globalHome);
    const theme = createTuiTheme(cfg.tui?.theme === "light" ? "light" : "dark");

    tui.clear();
    tui.addChild(new Text(theme.muted("正在启动 pipa 内核…"), 2, 1));
    tui.requestRender(true);

    while (!runtime) {
      try {
        runtime = await bootRuntime({ vault, globalHome });
      } catch (error) {
        if (isMissingModelError(error)) {
          const configured = await runAuthOnboarding(tui, theme, runtimeDir);
          if (configured) continue;
          await cleanup(0);
          return;
        }
        throw error;
      }
    }

    logCapture.setClock(runtime.clock);

    const streamState = new StreamState();
    streamState.vaultName = runtime.vault;

    let askFocused = false;
    const askBar = new AskBarComponent(theme, {
      resolveTaskTitle: (id) => controller?.resolveTaskTitle(id),
      onAnswer: (id, answer) => controller?.answerDecision(id, answer),
      onExitFocus: () => {
        askFocused = false;
        tui.setFocus(composer);
        tui.requestRender();
      },
      onRequestRender: () => tui.requestRender(),
    });

    const composer = new ComposerComponent(
      tui,
      runtime.vault,
      theme,
      () => ({
        busy: controller?.isBusy() ?? false,
        hasPendingAsk: askBar.hasPending(),
        askFocused,
      }),
      (text) => controller?.handleSubmit(text),
    );

    controller = new TuiController({
      runtime,
      logCapture,
      streamState,
      askBar,
      composer,
      requestRender: (force) => tui.requestRender(force),
      onQuit: () => void cleanup(0),
    });

    const header = new HeaderComponent(() => controller!.headerSnapshot(), theme);
    const stream = new StreamComponent(streamState, theme);
    const scrollView = new ScrollView(stream, { follow: "end", primary: true, scrollbar: "auto" });

    const layoutRoot = new VStack([
      { component: header, basis: 1, grow: 0, shrink: 0 },
      { component: scrollView, basis: 0, grow: 1, shrink: 1, minSize: 1 },
      { component: askBar, basis: "auto", grow: 0, shrink: 0, maxSize: 10 },
      { component: composer, basis: "auto", grow: 0, shrink: 0, maxSize: 12 },
    ]);

    tui.addInputListener((data) => {
      if (isKeyRelease(data)) return undefined;

      if (matchesKey(data, Key.ctrl("l"))) {
        tui.requestRender(true);
        return { consume: true };
      }

      if (matchesKey(data, Key.ctrl("g")) && askBar.hasPending()) {
        askFocused = !askFocused;
        tui.setFocus(askFocused ? askBar : composer);
        tui.requestRender();
        return { consume: true };
      }

      if (matchesKey(data, Key.escape)) {
        if (askFocused) {
          askFocused = false;
          tui.setFocus(composer);
          tui.requestRender();
          return { consume: true };
        }
        if (controller?.isBusy() && !composer.editor.isShowingAutocomplete()) {
          runtime?.kernel.abortRouter();
          tui.flash("已请求中止当前轮", 2000);
          return { consume: true };
        }
        return undefined;
      }

      if (matchesKey(data, Key.ctrl("c"))) {
        if (tui.hasActiveSelection()) {
          void tui.copyActiveSelectionToClipboard();
          tui.flash("已复制选中文本", 1500);
          return { consume: true };
        }
        if (controller?.isBusy() && !ctrlCArmed) {
          runtime?.kernel.abortRouter();
          ctrlCArmed = true;
          clearTimeout(ctrlCTimer);
          ctrlCTimer = setTimeout(() => { ctrlCArmed = false; }, 1500);
          tui.flash("已中止当前轮；1.5 秒内再按 Ctrl+C 退出", 1800);
          return { consume: true };
        }
        if (ctrlCArmed) {
          void cleanup(0);
          return { consume: true };
        }
        ctrlCArmed = true;
        clearTimeout(ctrlCTimer);
        ctrlCTimer = setTimeout(() => { ctrlCArmed = false; }, 1500);
        tui.flash("再按一次 Ctrl+C 退出 pipa（或输入 /quit）", 1800);
        return { consume: true };
      }

      return undefined;
    });

    tui.setLayoutRoot(layoutRoot);
    tui.setFocus(composer);
    tui.requestRender(true);

    // 挂起主协程直到 cleanup 触发 process.exit。
    await new Promise<void>(() => {});
  } catch (error) {
    tui.stop({ preserveScreen: true });
    logCapture.restore();
    console.error("[pipa] TUI 启动失败：", error instanceof Error ? error.message : String(error));
    await runtime?.stop().catch(() => {});
    process.exit(1);
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
  }
}
