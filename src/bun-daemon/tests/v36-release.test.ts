import { expect, test } from "bun:test";
import { resolveRestrictedJobCommand } from "@pipa/core";
import { join } from "node:path";

test("CI、发布前校验与受限作业使用同一组真实命令", async () => {
  const root = join(import.meta.dir, "../../..");
  const workflow = async (name: string) =>
    Bun.YAML.parse(await Bun.file(join(root, ".github/workflows", name)).text()) as {
      on: Record<string, { branches: string[] }>;
      jobs: Record<string, { steps: { run?: string }[] }>;
    };
  const { scripts } = await Bun.file(join(root, "package.json")).json();
  const ci = await workflow("ci.yml");
  for (const event of ["push", "pull_request"]) {
    expect(ci.on[event].branches).toContain("feature/v3");
    expect(ci.on[event].branches).toContain("main");
  }
  const expected = ["bun run check", "bun run build:web", "bun test --timeout 15000"];
  expect((["check", "build", "test"] as const).map(k => resolveRestrictedJobCommand(k).command)).toEqual(expected);
  expect(scripts.check).toBeTruthy();
  expect(scripts["build:web"]).toBeTruthy();
  const commands = ci.jobs.verify.steps.map(s => s.run).filter(Boolean);
  expect(commands.slice(-3)).toEqual(expected);
  expect(ci.jobs.desktop).toBeUndefined();
  const publish = await workflow("publish.yml");
  const steps = publish.jobs.publish.steps.map(s => s.run);
  const publishIndex = steps.findIndex(s => s?.startsWith("npm publish "));
  expect(publishIndex).toBeGreaterThan(0);
  expect(steps[publishIndex - 1]).toBe("bun run verify:publish");
  expect(scripts["verify:publish"]).toBe(expected.join(" && "));
});
