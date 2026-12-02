import { runWebMode } from "./cli.ts";

// 保持 `bun start` / `bun dev` 兼容入口：直接走 Web 模式。
await runWebMode({ envVault: process.env.PIPA_VAULT });
