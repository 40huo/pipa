import {
  RepoError, repoEdit, repoList, repoRead, repoSearch, repoWrite, type RepoAccess,
} from "@pipa/core";
import { bool, defineTool, num, obj, opt, str, type ToolRegistration } from "../../host.ts";
import { projectLeadRepoRoot } from "../../role-compiler.ts";
import { maybeSpillOutput } from "../spill.ts";
import { textResult, type ToolContext, workspaceChanged } from "./context.ts";

export function repoTools({ run, deps }: ToolContext): ToolRegistration[] {
  const lead = !run && deps.projectScope && deps.worktrees;
  if (!lead && run?.spec.role.kind !== "worker") return [];
  const effectiveWorkspaceAccess = lead ? "read_only" : run?.spec.role.policy.workspaceAccess;
  if (effectiveWorkspaceAccess !== "read_only" && effectiveWorkspaceAccess !== "worktree_write") return [];
  const { repoRoot, worktreePath } = run?.spec ?? {};
  const writable = effectiveWorkspaceAccess === "worktree_write" && !!worktreePath;
  if (!lead && !repoRoot && !writable) return [];
  // 根目录只来自本轮受信宿主，绝不从参数或 workspaceDir 推导。
  const base: RepoAccess = { effectiveWorkspaceAccess, repoRoot, worktreePath, controlDataDir: deps.controlDataDir };
  async function invoke(operation: (access: RepoAccess) => string | Promise<string>, signal?: AbortSignal) {
    try {
      signal?.throwIfAborted();
      if (await workspaceChanged(deps)) throw new RepoError("项目仓库或权限模式已变更，请重新派发");
      const access = { ...base };
      if (lead) {
        // 项目会话长期复用，每次读取都要检查解绑、换库和受信节点变化。
        const project = await deps.workspace.getProject(deps.projectId);
        access.repoRoot = project && await projectLeadRepoRoot(project, lead, signal);
        if (!access.repoRoot) throw new RepoError("项目本地仓库未就绪，请检查仓库绑定和受信 Runner");
      }
      const output = await operation(access);
      signal?.throwIfAborted();
      const spill = await maybeSpillOutput(output, {
        bb: deps.bb, blobs: deps.blobs, updatedBy: run ? `run:${run.spec.runId}` : `project:${deps.projectId}`,
      });
      if (spill.spillUri) run?.onArtifact(spill.spillUri);
      return textResult(spill.text);
    } catch (error) {
      if (signal?.aborted) return textResult("仓库操作已中止", true);
      // 系统错误可能包含宿主绝对路径，不回显给模型。
      return textResult(error instanceof RepoError ? error.message : "仓库操作失败，请检查相对路径、文件权限和工作树状态", true);
    }
  }
  const path = str({ description: "仓库相对路径，禁止 ..、符号链接和 .git" });
  const tools: ToolRegistration[] = [
    defineTool({
      name: "repo_list",
      description: "列出授权代码目录中的文件和子目录，目录以 / 结尾，默认列一层。",
      replay: "safe",
      parameters: obj({ path: opt(path), max_depth: opt(num()), limit: opt(num()) }),
      execute(args, _api, ctx) {
        return invoke(access => repoList(access, { path: args.path, maxDepth: args.max_depth, limit: args.limit }), ctx.abortSignal);
      },
    }),
    defineTool({
      name: "repo_read",
      description: "读取仓库 UTF-8 文本并附行号，offset 为跳过行数，从 0 开始，默认读 500 行。",
      replay: "safe",
      parameters: obj({ path, offset: opt(num()), limit: opt(num()) }),
      execute(args, _api, ctx) {
        return invoke(access => repoRead(access, args), ctx.abortSignal);
      },
    }),
    defineTool({
      name: "repo_search",
      description: "按行检索仓库文本，默认按字面匹配，可指定子路径、文件 glob 和命中上限（默认 100）。",
      replay: "safe",
      parameters: obj({
        query: str(), regex: opt(bool({ description: "是否按正则表达式检索" })),
        path: opt(path), glob: opt(str()), limit: opt(num()),
      }),
      execute(args, _api, ctx) {
        return invoke(access => repoSearch(access, args, ctx.abortSignal), ctx.abortSignal);
      },
    }),
  ];
  if (writable) tools.push(
    defineTool({
      name: "repo_write",
      description: "仅在任务隔离工作树中创建或覆盖 UTF-8 文件，自动创建父目录。局部替换请用 repo_edit。",
      parameters: obj({ path, content: str() }),
      execute(args, _api, ctx) {
        return invoke(access => repoWrite(access, args), ctx.abortSignal);
      },
    }),
    defineTool({
      name: "repo_edit",
      description: "仅在任务隔离工作树中精确替换原文，默认要求唯一命中，返回 unified diff 片段。",
      parameters: obj({ path, old_text: str(), new_text: str(), replace_all: opt(bool({ description: "替换全部匹配" })) }),
      execute(args, _api, ctx) {
        return invoke(access => repoEdit(access, {
          path: args.path, oldText: args.old_text, newText: args.new_text, replaceAll: args.replace_all,
        }), ctx.abortSignal);
      },
    }),
  );
  return tools;
}
