#!/usr/bin/env bun
// PiPa Outcome-Based Agent Evals CLI 入口（支持 offline/live、多 Trial、筛选、JSON 输出与 Baseline 对比）
import { writeFile } from "node:fs/promises";
import type { RuntimeModelEnv } from "../src/runtime/src/index.ts";
import { ALL_EVAL_CASES } from "./cases/index.ts";
import { createLiveModelGrader } from "./grader.ts";
import { resolveLiveModelConfig } from "./live-models.ts";
import { filterEvalCases, formatEvalReportText, runEvalSuite } from "./runner.ts";
import type { EvalMode } from "./types.ts";

export interface EvalCliArgs {
  mode: EvalMode;
  trials: number;
  filter?: string;
  json: boolean;
  baseline?: string;
  out?: string;
  model?: string;
  graderModel?: string;
  modelGrader: boolean;
  list: boolean;
  help: boolean;
}

export function parseEvalCliArgs(argv: readonly string[]): EvalCliArgs {
  const args: EvalCliArgs = {
    mode: "offline",
    trials: 1,
    json: false,
    modelGrader: false,
    list: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`参数 ${token} 缺少取值`);
      }
      return argv[++i]!;
    };

    if (token === "--help" || token === "-h") {
      args.help = true;
    } else if (token === "--list") {
      args.list = true;
    } else if (token === "--json") {
      args.json = true;
    } else if (token === "--model-grader") {
      args.modelGrader = true;
    } else if (token === "--mode") {
      const value = next();
      if (value !== "offline" && value !== "live") {
        throw new Error(`无效的 --mode "${value}"，仅支持 offline 或 live`);
      }
      args.mode = value;
    } else if (token.startsWith("--mode=")) {
      const value = token.slice("--mode=".length);
      if (value !== "offline" && value !== "live") {
        throw new Error(`无效的 --mode "${value}"，仅支持 offline 或 live`);
      }
      args.mode = value;
    } else if (token === "--trials") {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 1 || n > 100) {
        throw new Error("--trials 必须为 1-100 之间的整数");
      }
      args.trials = n;
    } else if (token.startsWith("--trials=")) {
      const n = Number(token.slice("--trials=".length));
      if (!Number.isInteger(n) || n < 1 || n > 100) {
        throw new Error("--trials 必须为 1-100 之间的整数");
      }
      args.trials = n;
    } else if (token === "--filter") {
      args.filter = next();
    } else if (token.startsWith("--filter=")) {
      args.filter = token.slice("--filter=".length);
    } else if (token === "--baseline") {
      args.baseline = next();
    } else if (token.startsWith("--baseline=")) {
      args.baseline = token.slice("--baseline=".length);
    } else if (token === "--out" || token === "--save-baseline") {
      args.out = next();
    } else if (token.startsWith("--out=")) {
      args.out = token.slice("--out=".length);
    } else if (token === "--model") {
      args.model = next();
    } else if (token.startsWith("--model=")) {
      args.model = token.slice("--model=".length);
    } else if (token === "--grader-model") {
      args.graderModel = next();
    } else if (token.startsWith("--grader-model=")) {
      args.graderModel = token.slice("--grader-model=".length);
    } else {
      throw new Error(`未知参数: ${token}（使用 --help 查看用法）`);
    }
  }

  return args;
}

export function formatEvalCliHelp(): string {
  return [
    "PiPa Outcome-Based Agent Evals CLI",
    "",
    "用法:",
    "  bun run eval [options]",
    "",
    "选项:",
    "  --mode offline|live    运行模式（默认 offline：零网络/零 Key/临时目录确定性回放）",
    "  --trials <N>           每个用例执行采样轮数（默认 1，支持计算 pass@1 与 pass@k）",
    "  --filter <pattern>     按用例 ID、分类、标题或标签筛选（支持子串或正则）",
    "  --json                 输出结构化 JSON 报告到 stdout",
    "  --baseline <file>      与历史 JSON 报告对比通过率/费用/缓存命中率回归差异",
    "  --out <file>           将本次结构化 JSON 报告写入文件，便于后续作为 baseline",
    "  --model <provider/id>  live 模式指定目标模型（也可设置 PIPA_EVAL_MODEL）",
    "  --model-grader         仅 live 模式生效：启用主观维度 Model Grader（语气/信噪比/沉默克制）",
    "  --grader-model <spec>  live 模式下为 Model Grader 单独指定裁判模型",
    "  --list                 仅列出全部已注册的评测用例",
    "  -h, --help             显示帮助信息",
  ].join("\n");
}

export async function runEvalCli(
  argv: readonly string[],
  io?: {
    env?: RuntimeModelEnv;
    stdout?: (text: string) => void;
    stderr?: (text: string) => void;
  },
): Promise<number> {
  const stdout = io?.stdout ?? ((t: string) => process.stdout.write(`${t}\n`));
  const stderr = io?.stderr ?? ((t: string) => process.stderr.write(`${t}\n`));

  let parsed: EvalCliArgs;
  try {
    parsed = parseEvalCliArgs(argv);
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return 2;
  }

  if (parsed.help) {
    stdout(formatEvalCliHelp());
    return 0;
  }

  if (parsed.list) {
    const cases = filterEvalCases(ALL_EVAL_CASES, parsed.filter);
    if (parsed.json) {
      stdout(
        JSON.stringify(
          cases.map((c) => ({
            id: c.id,
            category: c.category,
            title: c.title,
            tags: c.tags,
            supportsLive: c.supportsLive,
          })),
          null,
          2,
        ),
      );
    } else {
      stdout(`已注册 ${cases.length} 个核心评测用例:`);
      for (const c of cases) {
        stdout(
          `  - ${c.id.padEnd(44)} [${c.category}] ${c.title}${c.supportsLive ? " (live+offline)" : " (offline-harness)"}`,
        );
      }
    }
    return 0;
  }

  let liveModels = undefined;
  let liveModelRef = undefined;
  let modelLabel = undefined;
  let modelGrader = undefined;

  if (parsed.mode === "live") {
    try {
      const env = io?.env ?? (process.env as RuntimeModelEnv);
      const liveCfg = resolveLiveModelConfig({ modelSpec: parsed.model, env });
      liveModels = liveCfg.models;
      liveModelRef = liveCfg.modelRef;
      modelLabel = liveCfg.modelLabel;

      if (parsed.modelGrader) {
        const graderCfg = parsed.graderModel
          ? resolveLiveModelConfig({ modelSpec: parsed.graderModel, env })
          : liveCfg;
        modelGrader = createLiveModelGrader({
          models: graderCfg.models,
          modelRef: graderCfg.modelRef,
        });
      }
    } catch (err) {
      stderr(err instanceof Error ? err.message : String(err));
      return 2;
    }
  }

  try {
    const report = await runEvalSuite({
      cases: ALL_EVAL_CASES,
      mode: parsed.mode,
      trials: parsed.trials,
      filter: parsed.filter,
      baselinePath: parsed.baseline,
      liveModels,
      liveModelRef,
      modelLabel,
      modelGraderEnabled: parsed.mode === "live" && parsed.modelGrader,
      modelGrader,
    });

    if (parsed.out) {
      await writeFile(parsed.out, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }

    if (parsed.json) {
      stdout(JSON.stringify(report, null, 2));
    } else {
      stdout(formatEvalReportText(report));
    }

    if (report.summary.failedCases > 0 || report.baseline?.hasRegression) {
      return 1;
    }
    return 0;
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

if (import.meta.main) {
  const code = await runEvalCli(process.argv.slice(2));
  process.exit(code);
}
