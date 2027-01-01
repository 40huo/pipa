import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function git(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed (${code}): ${stderr}`);
  return stdout.trim();
}

export async function initTempRepo(baseDir: string): Promise<{ repoDir: string; baseSha: string }> {
  const repoDir = join(baseDir, "repo");
  await Bun.$`mkdir -p ${repoDir}`.quiet();
  await git(repoDir, ["init", "-b", "main"]);
  await writeFile(join(repoDir, "shared.txt"), "base-line\n");
  await git(repoDir, ["add", "shared.txt"]);
  await git(repoDir, ["commit", "-m", "init"]);
  const baseSha = await git(repoDir, ["rev-parse", "HEAD"]);
  return { repoDir: await realpath(repoDir), baseSha };
}
