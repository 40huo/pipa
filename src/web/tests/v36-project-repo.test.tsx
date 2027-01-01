import { expect, test } from "bun:test";
import type { ProjectRepoInspection } from "@pipa/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { ProjectRepoConfigForm } from "../src/components/ProjectRepoConfigForm.tsx";
import { applyRepoInspection, changeRepoPath, projectRepoDraft, readRepoDraft } from "../src/lib/project-repo.ts";
import { qk } from "../src/lib/query.ts";

const info: ProjectRepoInspection = {
  resolvedPath: "/tmp/example", exists: true, isGitRepo: true, suggestedRepoRef: "git.example.invalid/team/demo",
  currentBranch: "feature/v3", headSha: "1234567890abcdef".repeat(2) + "12345678",
  availableWorkdirs: ["source"], availableRunners: ["server", "laptop"],
};

test("新建项目可省略整个仓库配置，编辑时空表单不可保存，两处仅填写目录都发对象", () => {
  const empty = projectRepoDraft();
  expect(readRepoDraft(empty, "create")).toEqual({});
  expect(readRepoDraft(empty, "edit").error).toContain("本地代码目录或仓库标识");
  for (const mode of ["create", "edit"] as const) {
    const local = readRepoDraft({ ...empty, localPath: " /tmp/example ", repoRef: " " }, mode);
    expect(local.config?.localPath).toBe("/tmp/example");
    expect(local.config?.repoRef).toBeUndefined();
    expect(readRepoDraft({ ...empty, localPath: "remote" }, mode).config?.localPath).toBe("remote");
    expect(readRepoDraft({ ...empty, repoRef: "team/demo" }, mode).config?.repoRef).toBe("team/demo");
    const invalid = readRepoDraft({ ...empty, defaultBranch: "main" }, mode);
    expect(invalid.error).toBeTruthy();
    expect(invalid.config).toBeUndefined();
  }
});

test("检测只填空白项，切换目录撤回建议值，迟到结果不覆盖新值", () => {
  const draft = changeRepoPath(projectRepoDraft(), "source");
  const filled = applyRepoInspection(draft, "source", info);
  expect(readRepoDraft(filled, "create").config).toMatchObject({
    localPath: "source", repoRef: info.suggestedRepoRef, defaultBranch: "feature/v3",
  });
  const next = changeRepoPath({ ...filled, defaultBranch: "my-branch" }, "/tmp/other");
  expect(next).toMatchObject({ repoRef: "", defaultBranch: "my-branch", inspection: undefined });
  expect(applyRepoInspection(next, "source", info)).toBe(next);
  const retry = applyRepoInspection(filled, "source", { ...info, error: "不可访问", isGitRepo: false });
  expect(retry).toMatchObject({ repoRef: "", defaultBranch: "" });
  const custom = applyRepoInspection({ ...draft, repoRef: "team/mine", defaultBranch: "main" }, "source", info);
  expect(custom).toMatchObject({ repoRef: "team/mine", defaultBranch: "main" });
  const sameBranch = applyRepoInspection({ ...draft, defaultBranch: "feature/v3" }, "source", info);
  expect(changeRepoPath(sameBranch, "other").defaultBranch).toBe("feature/v3");
});

test("编辑保留已登记的工作树根目录和离线节点，校验相对路径、SHA 与节点格式", () => {
  const draft = projectRepoDraft({
    repoRef: "demo", worktreeRoot: "/tmp/worktrees", trustedRunners: ["offline"], defaultBaseSha: "abc1234",
  });
  expect(readRepoDraft(draft, "edit").config).toMatchObject({
    worktreeRoot: "/tmp/worktrees", trustedRunners: ["offline"], defaultBaseSha: "abc1234",
  });
  expect(readRepoDraft({ ...draft, trustedRunnersText: "server，laptop, server " }, "edit").config?.trustedRunners)
    .toEqual(["server", "laptop"]);
  expect(readRepoDraft({ ...draft, localPath: "../demo" }, "edit").error).toContain("绝对路径");
  expect(readRepoDraft({ ...draft, defaultBaseSha: "bad" }, "edit").error).toContain("SHA");
  expect(readRepoDraft({ ...draft, trustedRunnersText: "，" }, "edit").error).toContain("Runner");
});

test("共享表单以本地目录开头，展示别名、节点、分支与短 SHA，探测失败就地提示", () => {
  const client = new QueryClient();
  client.setQueryData(qk.projectRepoOptions(), info);
  const draft = changeRepoPath(projectRepoDraft(), "source");
  const render = (result?: ProjectRepoInspection) => renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ProjectRepoConfigForm draft={result ? applyRepoInspection(draft, "source", result) : draft} setDraft={() => {}} />
    </QueryClientProvider>,
  );
  const initial = render();
  expect(initial.match(/data-slot="field-label"/g)).toHaveLength(5);
  expect(initial.match(/data-slot="field-description"/g)).toHaveLength(5);
  expect(initial.indexOf("本地代码目录")).toBeLessThan(initial.indexOf("仓库标识"));
  expect(initial).toContain("检测本地目录");
  expect(initial).toContain("本机别名");
  expect(initial).toContain("server、laptop");
  const success = render(info);
  expect(success).toContain('value="feature/v3"');
  expect(success).toContain('value="git.example.invalid/team/demo"');
  expect(success).toContain("1234567890ab");
  expect(success).not.toContain(info.headSha!);
  const failure = render({ ...info, isGitRepo: false, error: "目录不存在" });
  expect(failure).toContain('role="alert"');
  expect(failure).toContain("目录不存在");
  expect(failure).not.toContain('value="feature/v3"');
  expect(failure).not.toContain('value="git.example.invalid/team/demo"');
  expect(failure).not.toContain("1234567890ab");
  client.clear();
});
