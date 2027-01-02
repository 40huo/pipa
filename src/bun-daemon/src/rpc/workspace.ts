import type { PresenceUpdateInput, ProjectFields, ProjectRepoInspection } from "@pipa/protocol";
import { chatScope } from "@pipa/core";
import type { RpcContext } from "./router.ts";

function projectFields(p: Record<string, unknown>): ProjectFields {
  return {
    permissionMode: p.permissionMode as ProjectFields["permissionMode"],
    leadRoleId: p.leadRoleId as ProjectFields["leadRoleId"],
    status: p.status as ProjectFields["status"],
    pulseText: p.pulseText as string | undefined,
    description: p.description as string | undefined,
    instructionsMd: p.instructionsMd as string | undefined,
    ...(Object.hasOwn(p, "repoConfig")
      ? { repoConfig: p.repoConfig as ProjectFields["repoConfig"] }
      : {}),
  };
}

export async function workspaceRpc({ c, orch, opts, req, p, ok, fail, mutate }: RpcContext) {
  // 创建和更新也会按目录探测，和只读接口使用相同的控制面鉴权。
  const writing = req.method === "projects.create" || req.method === "projects.update";
  const protectedFields = writing && (Object.hasOwn(p, "permissionMode") || Object.hasOwn(p, "repoConfig"));
  if ((protectedFields || req.method === "projects.inspectRepo") && p.actor !== undefined && p.actor !== "human")
    return fail("FORBIDDEN", "仅人可以修改项目权限模式、检测或绑定代码目录", 403);
  if (writing && Object.hasOwn(p, "permissionMode") && !opts.masterSecret)
    return fail("FORBIDDEN", "请先启用主密钥鉴权再设置项目权限模式", 403);
  const path = writing
    ? (p.repoConfig as ProjectFields["repoConfig"])?.localPath : undefined;
  if (req.method === "projects.inspectRepo" || path) {
    if (!opts.masterSecret && (req.method === "projects.inspectRepo" || orch.worktrees.hasLocalRepoPath(path)))
      return fail("FORBIDDEN", "请先启用主密钥鉴权再检测或绑定本地代码目录", 403);
  }
  switch (req.method) {
    case "now.snapshot":
      return ok(
        await orch.workspace.nowSnapshot({
          runnerOfflineAlertMs: orch.runnerOfflineAlertMs,
        }),
      );

    case "projects.detail":
      return ok(await orch.projectDetail(String(p.id ?? p.projectId ?? ""), c.req.raw.signal));
    case "projects.list":
      return ok(await orch.workspace.listProjects());
    case "projects.inspectRepo": {
      const repo = await orch.worktrees.inspectRepo(p.localPath, c.req.raw.signal);
      const nodes = await orch.nodes.list();
      return ok({
        ...repo,
        availableRunners: ["server", ...nodes.filter(node => node.status === "online").map(node => node.id)],
      } satisfies ProjectRepoInspection);
    }
    case "projects.create":
      return ok(
        await mutate(() =>
          orch.workspace.createProject({
            ...projectFields(p),
            title: String(p.title ?? ""),
            slug: p.slug ? String(p.slug) : undefined,
            charterMd: p.charterMd ? String(p.charterMd) : undefined,
            updatedBy: "human",
          }),
        ),
      );
    case "projects.update":
      return ok(
        await mutate(() =>
          orch.workspace.updateProject(String(p.id ?? ""), {
            ...projectFields(p),
            title: p.title === undefined ? undefined : String(p.title ?? ""),
            bumpGoalRevision: Boolean(p.bumpGoalRevision),
          }),
        ),
      );
    case "projects.charter.update":
      return ok(
        await mutate(() =>
          orch.workspace.updateProjectCharter({
            projectId: String(p.projectId ?? ""),
            body: String(p.body ?? ""),
            actor: p.actor === "agent" ? "agent" : "human",
            updatedBy: p.updatedBy ? String(p.updatedBy) : "human",
            bumpGoalRevision: Boolean(p.bumpGoalRevision),
            message: p.message ? String(p.message) : undefined,
          }),
        ),
      );

    // 总管家默认线程始终为 concierge，兼容旧项目客户端的默认对话入口。
    case "concierge.status":
      return ok(await orch.getConciergeStatus());
    case "concierge.flushHolding":
      return ok(await mutate(async () => {
        await orch.recordUserActivity();
        return orch.flushHolding();
      }));
    // 被动在场态上报：绑定 SSE clientId，绝不刷新 last_user_activity_at
    case "presence.update":
      return ok(
        opts.sseHub
          ? opts.sseHub.updatePresence(p as unknown as PresenceUpdateInput)
          : { applied: false },
      );
    case "chat.threads.list":
      return ok(await orch.chat.list(chatScope(p)));
    case "chat.threads.create":
      return ok(await mutate(() => orch.chat.create(chatScope(p), String(p.title ?? ""))));
    case "chat.abort":
      return ok(await mutate(() => orch.abortChat(String(p.threadId ?? ""))));
    case "chat.context.get":
      return ok(await orch.getChatContextUsage(String(p.threadId ?? "")));
    case "chat.compact":
      return ok(
        await mutate(() =>
          orch.compactChat({
            threadId: String(p.threadId ?? ""),
            focus: typeof p.focus === "string" ? p.focus : undefined,
          }),
        ),
      );
    case "concierge.send":
    case "projects.send":
    case "chat.send":
    case "chat.messages.list":
    case "projects.messages":
    case "concierge.messages": {
      const threadId = req.method.startsWith("chat.") ? String(p.threadId ?? "") :
        req.method.startsWith("projects.") && p.projectId !== "concierge"
          ? `project:${p.projectId ?? "personal-ops"}` : "concierge";
      if (req.method.endsWith(".send")) {
        const attachmentIds = Array.isArray(p.attachmentIds)
          ? p.attachmentIds.filter((x): x is string => typeof x === "string")
          : undefined;
        const rawContextProjectId =
          req.method === "concierge.send"
            ? p.projectId
            : req.method === "chat.send" && threadId === "concierge"
              ? (p.contextProjectId ?? p.projectId)
              : undefined;
        return ok(await mutate(() => orch.sendChat({
          threadId,
          turnId: req.clientMutationId?.trim() || req.id,
          text: typeof p.text === "string" ? p.text : "",
          attachmentIds,
          wait: Boolean(p.wait),
          mode: p.mode === "steer" ? "steer" : "queue",
          contextProjectId:
            typeof rawContextProjectId === "string" &&
            rawContextProjectId.trim().length > 0 &&
            rawContextProjectId !== "concierge"
              ? rawContextProjectId
              : undefined,
        })));
      }
      const [messages, contextUsage] = await Promise.all([
        orch.listChatMessages(threadId, Number(p.limit ?? 50)),
        orch.getChatContextUsage(threadId).catch(() => undefined),
      ]);
      return ok(contextUsage ? { messages, contextUsage } : { messages });
    }
    case "traces.byMessage":
      return ok(await orch.traces.byMessage(String(p.messageId ?? "")));
    case "traces.byTurn":
      return ok(await orch.traces.byTurn(String(p.threadId ?? ""), String(p.turnId ?? "")));
    case "traces.byRun":
      return ok(await orch.traces.byRun(String(p.runId ?? "")));
    case "traces.spill":
      return ok(await orch.traces.spill(String(p.uri ?? "")));
  }
}
