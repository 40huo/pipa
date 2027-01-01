import { useMutation, useQuery } from "@tanstack/react-query";
import { CircleAlert, GitBranch, ScanSearch } from "lucide-react";
import type { Dispatch, SetStateAction } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field.tsx";
import { Input } from "@/components/ui/input.tsx";
import { applyRepoInspection, changeRepoPath, type ProjectRepoDraft } from "@/lib/project-repo.ts";
import { api, qk } from "@/lib/query.ts";
import { errorMessage } from "@/lib/utils.ts";

interface ProjectRepoConfigFormProps {
  draft: ProjectRepoDraft;
  setDraft: Dispatch<SetStateAction<ProjectRepoDraft>>;
  error?: string;
  disabled?: boolean;
}

export function ProjectRepoConfigForm({ draft, setDraft, error, disabled }: ProjectRepoConfigFormProps) {
  const options = useQuery({
    queryKey: qk.projectRepoOptions(),
    queryFn: ({ signal }) => api.inspectRepo(undefined, signal),
    retry: false,
  });
  const probe = useMutation({ mutationFn: (path: string) => api.inspectRepo(path) });
  const localPath = draft.localPath.trim();
  const info = draft.inspection;
  const suggestedRef = info?.isGitRepo ? info.suggestedRepoRef : null;
  const choices = info ?? options.data;
  const probeError = probe.error ? errorMessage(probe.error) : info?.error;

  function selectPath(path: string) {
    probe.reset();
    setDraft(prev => changeRepoPath(prev, path));
  }

  return (
    <fieldset disabled={disabled} className="flex min-w-0 flex-col gap-4">
      <Field className="gap-1.5">
        <FieldLabel>本地代码目录</FieldLabel>
        <Input size="sm" className="font-mono" placeholder="/Users/me/Workspace/pipa 或 pipa"
          value={draft.localPath} maxLength={1024} onChange={e => selectPath(e.target.value)} />
        <FieldDescription>
          填写 PiPa 服务所在机器的 Git 目录绝对路径，或已登记的 workdirs 别名。远端 Runner 的别名可直接保存。
        </FieldDescription>
        {choices?.availableWorkdirs.length ? (
          <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
            本机别名
            {choices.availableWorkdirs.map(alias => (
              <Button key={alias} type="button" variant="secondary" size="xs" className="max-w-full font-mono"
                onClick={() => selectPath(alias)}><span className="truncate">{alias}</span></Button>
            ))}
          </div>
        ) : null}
        <Button type="button" size="sm" variant="outline" disabled={!localPath} loading={probe.isPending}
          onClick={() => probe.mutate(localPath, {
            onSuccess: (result, path) => setDraft(prev => applyRepoInspection(prev, path, result)),
          })}>
          <ScanSearch />检测本地目录
        </Button>
      </Field>

      {!probe.isPending && probeError ? (
        <Alert variant="error">
          <CircleAlert />
          <AlertTitle>无法检测本地目录</AlertTitle>
          <AlertDescription>{probeError}</AlertDescription>
        </Alert>
      ) : !probe.isPending && info?.isGitRepo ? (
        <Alert variant={info.headSha ? "success" : "info"} role="status" className="break-all">
          <GitBranch />
          <AlertTitle>
            {info.currentBranch ?? "分离状态"} · {info.headSha ? `HEAD ${info.headSha.slice(0, 12)}` : "首次提交后才能创建工作树"}
          </AlertTitle>
          <AlertDescription className="font-mono text-xs">{info.resolvedPath}</AlertDescription>
        </Alert>
      ) : !probe.isPending && options.error ? (
        <Alert variant="warning">
          <CircleAlert />
          <AlertTitle>无法读取本机别名和可用节点</AlertTitle>
          <AlertDescription>{errorMessage(options.error)}</AlertDescription>
        </Alert>
      ) : null}

      <Field className="gap-1.5">
        <FieldLabel>仓库标识</FieldLabel>
        <Input size="sm" className="font-mono" placeholder="github.com/org/repo" maxLength={256}
          value={draft.repoRef} onChange={e => setDraft({ ...draft, repoRef: e.target.value })} />
        <FieldDescription>
          与本地目录至少填一项。只填目录时自动从 origin 提取标识，无 origin 时使用目录名或别名。
        </FieldDescription>
        {suggestedRef && draft.repoRef !== suggestedRef ? (
          <Button size="xs" variant="link" type="button" className="max-w-full px-0"
            onClick={() => setDraft({ ...draft, repoRef: suggestedRef, autoRef: suggestedRef })}>
            <span className="truncate">使用检测到的标识 {suggestedRef}</span>
          </Button>
        ) : null}
      </Field>
      <Field className="gap-1.5">
        <FieldLabel>默认基线分支</FieldLabel>
        <Input size="sm" className="font-mono" placeholder="main 或 feature/v3" maxLength={200}
          value={draft.defaultBranch} onChange={e => setDraft({ ...draft, defaultBranch: e.target.value })} />
        <FieldDescription>留空时使用本地仓库当前分支，无法识别时使用 HEAD。</FieldDescription>
      </Field>
      <Field className="gap-1.5">
        <FieldLabel>固定基线 SHA（可选）</FieldLabel>
        <Input size="sm" className="font-mono" placeholder="7 至 40 位提交哈希"
          value={draft.defaultBaseSha} onChange={e => setDraft({ ...draft, defaultBaseSha: e.target.value })} />
        <FieldDescription>指定提交后，新任务优先从该提交创建独立工作树。</FieldDescription>
      </Field>
      <Field className="gap-1.5">
        <FieldLabel>受信 Runner（可选）</FieldLabel>
        <Input size="sm" className="font-mono" placeholder="server, laptop"
          value={draft.trustedRunnersText} onChange={e => setDraft({ ...draft, trustedRunnersText: e.target.value })} />
        <FieldDescription className="break-all">
          用逗号分隔节点 ID，留空不限制执行节点。
          {choices ? `当前可用节点有 ${choices.availableRunners.join("、")}。` : null}
        </FieldDescription>
      </Field>
      {error ? (
        <Alert variant="error"><CircleAlert /><AlertDescription>{error}</AlertDescription></Alert>
      ) : null}
    </fieldset>
  );
}
