import type { ProjectRepoConfig, ProjectRepoConfigInput, ProjectRepoInspection } from "@pipa/protocol";

export interface ProjectRepoDraft {
  localPath: string;
  repoRef: string;
  defaultBranch: string;
  defaultBaseSha: string;
  trustedRunnersText: string;
  worktreeRoot?: string | null;
  inspection?: ProjectRepoInspection;
  autoRef?: string;
  autoBranch?: string;
}

export function projectRepoDraft(config?: ProjectRepoConfig | null): ProjectRepoDraft {
  return {
    localPath: config?.localPath ?? "",
    repoRef: config?.repoRef ?? "",
    defaultBranch: config?.defaultBranch ?? "",
    defaultBaseSha: config?.defaultBaseSha ?? "",
    trustedRunnersText: config?.trustedRunners?.join(", ") ?? "",
    worktreeRoot: config?.worktreeRoot,
  };
}

// 切换目录或重新检测时只撤回上一次自动填入的值，保留手填标识、基线和受信节点。
function withoutSuggestions(draft: ProjectRepoDraft) {
  const { autoRef, autoBranch, ...rest } = draft;
  return {
    ...rest,
    repoRef: rest.repoRef === autoRef ? "" : rest.repoRef,
    defaultBranch: rest.defaultBranch === autoBranch ? "" : rest.defaultBranch,
  };
}

export function changeRepoPath(draft: ProjectRepoDraft, localPath: string): ProjectRepoDraft {
  if (draft.localPath.trim() === localPath.trim()) return { ...draft, localPath };
  return { ...withoutSuggestions(draft), localPath, inspection: undefined };
}

export function applyRepoInspection(
  draft: ProjectRepoDraft, path: string, inspection: ProjectRepoInspection,
): ProjectRepoDraft {
  if (draft.localPath.trim() !== path) return draft;
  const manual = withoutSuggestions(draft);
  if (inspection.error || !inspection.isGitRepo) return { ...manual, inspection };
  const autoRef = manual.repoRef.trim() ? undefined : inspection.suggestedRepoRef ?? undefined;
  const autoBranch = manual.defaultBranch.trim() ? undefined : inspection.currentBranch ?? undefined;
  return {
    ...manual, inspection, autoRef, autoBranch,
    repoRef: autoRef ?? manual.repoRef,
    defaultBranch: autoBranch ?? manual.defaultBranch,
  };
}

/** 新建时可省略整组配置。表单保存永远不会产生代表解绑的 null。 */
export function readRepoDraft(
  draft: ProjectRepoDraft, mode: "create" | "edit",
): { config?: ProjectRepoConfigInput; error?: string } {
  const localPath = draft.localPath.trim();
  const repoRef = draft.repoRef.trim();
  const defaultBranch = draft.defaultBranch.trim();
  const defaultBaseSha = draft.defaultBaseSha.trim();
  const runners = draft.trustedRunnersText.trim();
  if (!localPath && !repoRef) {
    if (mode === "create" && !defaultBranch && !defaultBaseSha && !runners) return {};
    return { error: "请填写本地代码目录或仓库标识。" };
  }
  if (localPath && !localPath.startsWith("/") && !/^[\w-]{1,64}$/.test(localPath))
    return { error: "请填写绝对路径或 workdirs 别名，不能使用相对路径。" };
  if (defaultBaseSha && !/^[0-9a-f]{7,40}$/i.test(defaultBaseSha))
    return { error: "默认基线 SHA 需要 7 至 40 位十六进制字符。" };
  const trustedRunners = [...new Set(runners.split(/[,，\s]+/).filter(Boolean))];
  if (runners && (!trustedRunners.length || trustedRunners.some(id => !/^[\w-]{1,64}$/.test(id))))
    return { error: "受信 Runner 标识只支持字母、数字、下划线和连字符，最多 64 个字符。" };
  return {
    config: {
      localPath: localPath || null,
      repoRef: repoRef || undefined,
      defaultBranch: defaultBranch || null,
      defaultBaseSha: defaultBaseSha || null,
      trustedRunners,
      worktreeRoot: draft.worktreeRoot,
    },
  };
}
