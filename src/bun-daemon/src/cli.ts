#!/usr/bin/env bun
import { parseRunnerConfig, startRunner } from "../../runtime/src/adapters/remote-node/runner.ts";

const [command, file] = Bun.argv.slice(2);
if (command !== "runner") {
  console.error("用法 pipa runner [runner.yaml] 或 pipa runner token");
  process.exit(1);
}
if (file === "token") {
  const nodeToken = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  console.log(
    JSON.stringify({ nodeToken, tokenHash: new Bun.CryptoHasher("sha256").update(nodeToken).digest("hex") }),
  );
} else {
  try {
    const data = Bun.YAML.parse(await Bun.file(file ?? "runner.yaml").text());
    const runner = startRunner(await parseRunnerConfig(data, process.env));
    process.once("SIGINT", () => runner.close());
    process.once("SIGTERM", () => runner.close());
  } catch {
    console.error("启动失败，请检查 runner.yaml 的权限、地址与白名单");
    process.exitCode = 1;
  }
}
