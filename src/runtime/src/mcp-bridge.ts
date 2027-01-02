import {
  BB_TRUST_NOTE_LIST,
  BB_TRUST_NOTE_READ,
  buildVersionConflictPayload,
  constantTimeEqual,
  formatVersionToken,
  hashPayload,
  type InboxService,
  normalizeBbUri,
  type ActionGateService,
  type OriginMessageService,
  type TaskRunService,
  type UrlWatchService,
  type WatchCondition,
} from "@pipa/core";
import type { BlobStore } from "@pipa/platform";
import { maybeSpillOutput } from "./pi-adapter/spill.ts";
import type { ActionGate, FocusStreamChunk } from "@pipa/protocol";
import {
  formatMcpSearchResults,
  mcpPayload,
  searchMcpTools,
  shouldEnableMcpToolSearch,
  type McpClientManager,
} from "./mcp-client.ts";
import type { RoleCompilerDeps } from "./role-compiler.ts";
import type { CompiledRunSpec, RunBridge } from "./spi.ts";

interface BridgeDeps extends RoleCompilerDeps {
  taskRuns: TaskRunService;
  gates: ActionGateService;
  mcp: McpClientManager;
  blobs: BlobStore;
  originMessages?: OriginMessageService;
  urlWatches?: UrlWatchService;
  inbox?: InboxService;
}

type Args = Record<string, unknown>;
function object(value: unknown): Args {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("需要对象参数");
  return value as Args;
}
function string(value: unknown) {
  if (typeof value !== "string" || !value.trim()) throw new Error("缺少必填文本");
  return value;
}

const schemas: Record<string, Record<string, string>> = {
  inbox_add_item: { title: "string", dedupeKey: "string", bodyMd: "string?", sourceRef: "string?", externalUrl: "string?" },
  bb_read: { uri: "string", offset: "integer?", limit: "integer?" },
  bb_list: { prefix: "string?", doc_kind: "string?", include_preview: "boolean?", limit: "integer?" },
  bb_search: { query: "string" },
  bb_write: { uri: "string", body: "string", if_version: "string?" },
  bb_append: { uri: "string", content: "string", if_version: "string?" },
  bb_patch: {
    uri: "string",
    old_text: "string",
    new_text: "string",
    replace_all: "boolean?",
    if_version: "string?",
  },
  read_origin_intent: { message_id: "string?" },
  watch_url: {
    url: "string",
    condition: "object",
    method: "string?",
    headers: "object?",
    secret_alias: "string?",
    interval_sec: "integer?",
    max_duration_sec: "integer?",
    task_id: "string?",
  },
  unwatch_url: { id: "string" },
  submit_artifact: { uri: "string" },
  request_gate: { title: "string", payload: "object" },
  skill_read: { slug: "string" },
  tool_search: { query: "string", limit: "integer?" },
};

function describe(name: string) {
  const fields = Object.entries(schemas[name] ?? { args: "object" });
  return {
    name,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: Object.fromEntries(fields.map(([k, v]) => [k, { type: v.replace("?", "") }])),
      required: fields.filter(([, v]) => !v.endsWith("?")).map(([k]) => k),
    },
  };
}

// 每次执行一个闭包。外部只能给出工具参数，角色、任务、作用域、审计身份全由控制面锁定。
export class McpBridge {
  private readonly deps: BridgeDeps;
  private readonly waitMs: number;
  private readonly waiting = new Map<string, (gate: ActionGate) => void>();

  constructor(deps: BridgeDeps, waitMs = 30_000) {
    this.deps = deps;
    this.waitMs = waitMs;
  }

  resolved(gate: ActionGate) {
    this.waiting.get(gate.id)?.(gate);
  }

  async approved(id: string, projectId: string) {
    const gate = await this.deps.gates.get(id);
    if (!gate || gate.status !== "approved" || gate.projectId !== projectId) return;
    const payload = JSON.parse(gate.payloadJson);
    if (
      (await hashPayload(payload)) !== gate.payloadHash ||
      (await this.deps.workspace.getProject(projectId))?.goalRevision !== gate.goalRevision
    )
      return;
    return { gate, payload };
  }

  open(
    spec: CompiledRunSpec,
    signal: AbortSignal,
    pause: (gateId: string) => void,
    approval?: ActionGate,
    onTrace?: (event: FocusStreamChunk) => void,
  ): RunBridge & { close(): void } {
    const { runId, projectId, role } = spec;
    const { bb, workspace, taskRuns, gates, agents, mcp, blobs, originMessages, urlWatches } = this.deps;
    const token = crypto.randomUUID() + crypto.randomUUID();
    const expires = performance.now() + spec.maxDurationMs;
    const lifetime = new AbortController();
    const stop = AbortSignal.any([lifetime.signal, signal]);
    const names = new Set(role.builtinTools.filter((t) => Object.hasOwn(schemas, t)));
    if (names.has("bb_write")) names.add("submit_artifact");
    if (role.policy.allowExternalActions && role.builtinTools.includes("external_action"))
      names.add("request_gate");
    const useMcpToolSearch =
      role.mcpToolSearchEnabled ??
      shouldEnableMcpToolSearch(role.mcpTools.length, role.mcpToolSearchThreshold);
    if (useMcpToolSearch) {
      names.add("tool_search");
    } else {
      for (const binding of role.mcpTools) names.add(binding.name);
    }
    const pending = new Map<string, { hash: string; result: Promise<unknown> }>();
    let gateOpen = false;

    const confirm = async (title: string, payload: unknown, toolName?: string) => {
      if (gateOpen) throw new Error("已有待决审批，请等待处理");
      gateOpen = true;
      const id = crypto.randomUUID();
      const answer = Promise.withResolvers<ActionGate | undefined>();
      const cancel = () => answer.resolve(undefined);
      this.waiting.set(id, answer.resolve);
      stop.addEventListener("abort", cancel, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await gates.create({
          id,
          projectId,
          focusId: `run:${runId}`,
          businessTaskId: spec.taskId ?? null,
          toolName: toolName ?? null,
          kind: "approve",
          title,
          preview: JSON.stringify(payload),
          payload,
        });
        stop.throwIfAborted();
        timer = setTimeout(cancel, Math.min(this.waitMs, Math.max(0, (expires - performance.now()) / 2)));
        const gate = await answer.promise;
        stop.throwIfAborted();
        if (!gate) {
          pause(id);
          throw new Error("已暂停，等待审批后续跑");
        }
        if (gate.status !== "approved")
          return { gateId: id, decision: "rejected", resolution: gate.resolution };
        const locked = await this.approved(id, projectId);
        if (!locked || locked.gate.payloadHash !== (await hashPayload(payload)))
          throw new Error("审批已失效");
        return {
          gateId: id,
          decision: "approved",
          verifiedPayload: locked.payload,
          resolution: gate.resolution,
        };
      } finally {
        clearTimeout(timer);
        stop.removeEventListener("abort", cancel);
        this.waiting.delete(id);
        gateOpen = false;
      }
    };

    const call = async (name: string, a: Args) => {
      if (!names.has(name)) throw new Error("角色未授权该工具");
      const fields = describe(name).inputSchema.properties;
      if (Object.keys(a).some((k) => !Object.hasOwn(fields, k))) throw new Error("工具参数越权");
      stop.throwIfAborted();
      switch (name) {
        case "inbox_add_item": {
          if (!spec.collectorId || !this.deps.inbox) throw new Error("仅采集轮次可写入收件箱");
          const entry = this.deps.inbox.addFromAgent({ ...a, title: string(a.title) }, spec.collectorId);
          return { id: entry.id, status: entry.status };
        }
        case "bb_read": {
          for (const n of [a.offset, a.limit])
            if (n !== undefined && (!Number.isSafeInteger(n) || Number(n) < 0)) throw new Error("无效行号");
          const entry = (
            await bb.read(string(a.uri), {
              offset: a.offset as number | undefined,
              limit: a.limit as number | undefined,
            })
          )?.entry;
          if (!entry) return null;
          return {
            ...entry,
            version_token: entry.versionToken ?? formatVersionToken(entry.rev, entry.contentHash),
            trust_note: BB_TRUST_NOTE_READ,
          };
        }
        case "bb_list": {
          const includePreview = a.include_preview === true;
          if (a.include_preview !== undefined && typeof a.include_preview !== "boolean") {
            throw new Error("include_preview 必须是布尔值");
          }
          if (a.limit !== undefined && (!Number.isSafeInteger(a.limit) || Number(a.limit) < 1)) {
            throw new Error("无效列表数量");
          }
          const entries = await bb.list({
            prefix: a.prefix !== undefined ? string(a.prefix) : undefined,
            docKind:
              a.doc_kind !== undefined
                ? (string(a.doc_kind) as
                    | "global"
                    | "charter"
                    | "project_doc"
                    | "task_detail"
                    | "report"
                    | "template"
                    | "scratch")
                : undefined,
            includePreview,
            limit: (a.limit as number | undefined) ?? 100,
          });
          return {
            trust_note: BB_TRUST_NOTE_LIST,
            entries: entries.map((e) => ({
              uri: e.uri,
              title: e.title,
              version_token: e.versionToken ?? formatVersionToken(e.rev, e.contentHash),
              rev: e.rev,
              doc_kind: e.docKind,
              updated_at: e.updatedAt,
              ...(e.byteSize !== undefined ? { byte_size: e.byteSize } : {}),
              ...(includePreview
                ? { frontmatter: e.frontmatter ?? null, preview: e.preview ?? "" }
                : {}),
            })),
          };
        }
        case "bb_search":
          return bb.search({ query: string(a.query) });
        case "read_origin_intent": {
          const boundId =
            spec.originMessageId ??
            (spec.taskId ? (await workspace.getTask(spec.taskId))?.originMessageId ?? null : null);
          if (a.message_id !== undefined) {
            const reqId = string(a.message_id);
            if (!boundId || reqId !== boundId) {
              throw new Error("FORBIDDEN_ORIGIN_ACCESS：无权读取非本任务绑定的原始消息");
            }
          }
          if (!boundId) throw new Error("当前任务未绑定原始意图消息");
          if (!originMessages) throw new Error("原始意图账本未启用");
          const msg = await originMessages.get(boundId);
          if (!msg) throw new Error(`未找到原始意图消息：${boundId}`);
          return {
            readonly: true,
            message_id: msg.id,
            channel: msg.channel,
            actor_kind: msg.actorKind,
            trust_label: msg.actorKind === "human" ? "human_origin" : "external_untrusted",
            created_at: msg.createdAt,
            body: msg.body,
            attachment_refs: msg.attachmentRefs,
          };
        }
        case "bb_write": {
          if (a.if_version === undefined) {
            throw new Error(
              "VERSION_REQUIRED：写入黑板必须提供 if_version（读取返回的 version_token，新建传 \"new\"）",
            );
          }
          const ifVersion = string(a.if_version);
          const { result, preservedSections, warnings } = await workspace.writeAgentDoc(
            {
              uri: string(a.uri),
              body: string(a.body),
              ifVersion,
              projectId,
              updatedBy: `run:${runId}`,
            },
            `project:${projectId}`,
            role.readonlyPrefixes,
          );
          if (!result.ok) {
            throw new Error(JSON.stringify(buildVersionConflictPayload(result)));
          }
          return {
            ok: true,
            uri: result.entry.uri,
            version_token:
              result.entry.versionToken ??
              formatVersionToken(result.entry.rev, result.entry.contentHash),
            rev: result.entry.rev,
            preservedSections,
            ...(warnings.length > 0 ? { warnings } : {}),
          };
        }
        case "bb_append": {
          if (a.if_version === undefined) {
            throw new Error(
              "VERSION_REQUIRED：追加黑板内容必须提供 if_version（读取返回的 version_token，新建传 \"new\"）",
            );
          }
          const ifVersion = string(a.if_version);
          const { result, preservedSections, warnings } = await workspace.appendAgentDoc(
            {
              uri: string(a.uri),
              content: string(a.content),
              ifVersion,
              projectId,
              updatedBy: `run:${runId}`,
            },
            `project:${projectId}`,
            role.readonlyPrefixes,
          );
          if (!result.ok) {
            throw new Error(JSON.stringify(buildVersionConflictPayload(result)));
          }
          return {
            ok: true,
            uri: result.entry.uri,
            version_token:
              result.entry.versionToken ??
              formatVersionToken(result.entry.rev, result.entry.contentHash),
            rev: result.entry.rev,
            preservedSections,
            ...(warnings.length > 0 ? { warnings } : {}),
          };
        }
        case "bb_patch": {
          if (a.replace_all !== undefined && typeof a.replace_all !== "boolean") {
            throw new Error("replace_all 必须是布尔值");
          }
          if (a.if_version === undefined) {
            throw new Error("VERSION_REQUIRED：局部替换必须提供 if_version（读取返回的 version_token）");
          }
          const ifVersion = string(a.if_version);
          const { result, preservedSections, warnings } = await workspace.patchAgentDoc(
            {
              uri: string(a.uri),
              oldText: string(a.old_text),
              newText:
                typeof a.new_text === "string"
                  ? a.new_text
                  : (() => {
                      throw new Error("new_text 必须是文本");
                    })(),
              replaceAll: a.replace_all === true,
              ifVersion,
              projectId,
              updatedBy: `run:${runId}`,
            },
            `project:${projectId}`,
            role.readonlyPrefixes,
          );
          if (!result.ok) {
            throw new Error(JSON.stringify(buildVersionConflictPayload(result)));
          }
          return {
            ok: true,
            uri: result.entry.uri,
            version_token:
              result.entry.versionToken ??
              formatVersionToken(result.entry.rev, result.entry.contentHash),
            rev: result.entry.rev,
            preservedSections,
            ...(warnings.length > 0 ? { warnings } : {}),
          };
        }
        case "watch_url": {
          if (!urlWatches) throw new Error("外部事件订阅服务未启用");
          if (role.kind === "worker" && a.task_id !== undefined && string(a.task_id) !== spec.taskId) {
            throw new Error("FORBIDDEN_WATCH_SCOPE：Worker 仅可为本任务创建外部事件订阅");
          }
          const targetTaskId = role.kind === "worker" ? spec.taskId : (a.task_id !== undefined ? string(a.task_id) : spec.taskId);
          if (!targetTaskId) throw new Error("watch_url 需要关联有效 task_id");
          const method = a.method !== undefined ? string(a.method) : "GET";
          if (method !== "GET" && method !== "HEAD") throw new Error("INVALID_WATCH_METHOD：仅允许 GET / HEAD");
          let headers: Record<string, string> | undefined;
          if (a.headers !== undefined) {
            const rawH = object(a.headers);
            headers = {};
            for (const [k, v] of Object.entries(rawH)) {
              if (typeof v !== "string") throw new Error(`INVALID_WATCH_HEADER：请求头 "${k}" 须为文本`);
              headers[k] = v;
            }
          }
          if (a.interval_sec !== undefined && (!Number.isSafeInteger(a.interval_sec) || Number(a.interval_sec) < 60)) {
            throw new Error("INVALID_WATCH_INTERVAL：轮询间隔不得小于 60 秒");
          }
          if (a.max_duration_sec !== undefined && (!Number.isSafeInteger(a.max_duration_sec) || Number(a.max_duration_sec) <= 0)) {
            throw new Error("INVALID_WATCH_DURATION：无效监听有效期");
          }
          return urlWatches.create({
            taskId: targetTaskId,
            projectId,
            roleId: role.id,
            url: string(a.url),
            method,
            headers,
            secretAlias: a.secret_alias !== undefined ? string(a.secret_alias) : undefined,
            condition: object(a.condition) as unknown as WatchCondition,
            intervalSec: a.interval_sec as number | undefined,
            maxDurationSec: a.max_duration_sec as number | undefined,
            createdBy: `run:${runId}`,
          });
        }
        case "unwatch_url": {
          if (!urlWatches) throw new Error("外部事件订阅服务未启用");
          const res = await urlWatches.cancel(
            string(a.id),
            role.kind === "worker" && spec.taskId ? { taskId: spec.taskId } : undefined,
          );
          if (!res) throw new Error(`未找到订阅：${String(a.id)}`);
          return res;
        }
        case "submit_artifact": {
          const uri = normalizeBbUri(string(a.uri));
          const entry = (await bb.read(uri))?.entry;
          if (!entry || entry.projectId !== projectId) throw new Error("产物不存在或不属于当前项目");
          stop.throwIfAborted();
          await taskRuns.recordArtifact(runId, uri);
          return { uri };
        }
        case "skill_read": {
          const ref = role.skills.find((s) => s.slug === a.slug && s.injectMode === "on_demand");
          const skill = ref && (await agents.getSkill(ref.id));
          if (!skill?.enabled) throw new Error("技能未授权");
          return skill.contentMd;
        }
        case "tool_search": {
          const query = string(a.query);
          if (a.limit !== undefined && (!Number.isSafeInteger(a.limit) || Number(a.limit) <= 0)) {
            throw new Error("limit 必须是正整数");
          }
          const matches = searchMcpTools(role.mcpTools, query, a.limit as number | undefined);
          for (const m of matches) names.add(m.binding.name);
          return {
            activated: matches.map((m) => m.binding.name),
            summary: formatMcpSearchResults(matches, role.mcpTools.length),
          };
        }
        case "request_gate":
          return confirm(string(a.title), { runId, payload: object(a.payload) });
      }
      const binding = role.mcpTools.find((b) => b.name === name);
      if (!binding) throw new Error("工具未绑定");
      const request = { binding, args: object(a.args), runId, signal: stop };
      if (!binding.requireGate) return mcp.callTool(request);
      // 续跑仅能消费原审批锁定的同一动作。回执按原 gateId 互斥，未知结果不重发。
      if (approval) {
        const original = { ...request, runId: approval.focusId.slice(4) };
        if (approval.payloadHash === (await hashPayload(mcpPayload(original))))
          return mcp.callTool({ ...original, gateId: approval.id });
      }
      const payload = mcpPayload(request);
      const autoApproved = await gates.tryAutoApproveWithGrant({
        projectId,
        focusId: `run:${runId}`,
        businessTaskId: spec.taskId ?? null,
        toolName: "mcp",
        title: name,
        preview: JSON.stringify(request.args),
        payload,
      });
      if (autoApproved) {
        return mcp.callTool({ ...request, gateId: autoApproved.gate.id });
      }
      const decision = await confirm(name, payload, "mcp");
      if (decision.decision !== "approved") return decision;
      return mcp.callTool({ ...request, gateId: decision.gateId });
    };

    const invoke = async (rpc: Args) => {
      const id = rpc.id;
      const callId = `mcp:${JSON.stringify(id)}`;
      let traced = false;
      let result: unknown;
      try {
        if (rpc.method === "initialize") {
          const version = object(rpc.params).protocolVersion;
          result = {
            protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(
              String(version),
            )
              ? version
              : "2025-06-18",
            serverInfo: { name: "pipa", version: "3.2" },
            capabilities: { tools: {} },
          };
        } else if (rpc.method === "ping") result = {};
        else if (rpc.method === "tools/list") result = { tools: [...names].map(describe) };
        else if (rpc.method === "tools/call") {
          const params = object(rpc.params);
          const name = string(params.name);
          const args = object(params.arguments ?? {});
          // 某些外部引擎不回报 MCP 调用细节，受控桥本身也须留档。请求重放在 invoke 之前已去重。
          onTrace?.({ kind: "tool_start", tool: name, callId, summary: `MCP · ${name}`, argsJson: JSON.stringify(args) });
          traced = true;
          const value = await call(name, args);
          const output = JSON.stringify(value);
          const spill = ["bb_read", "bb_list", "bb_search", "skill_read", "read_origin_intent"].includes(name)
            ? await maybeSpillOutput(output, { bb, blobs, updatedBy: `run:${runId}` })
            : undefined;
          if (spill?.spillUri) await taskRuns.recordArtifact(runId, spill.spillUri);
          const isError = name.startsWith("mcp__") && object(value).isError === true;
          const text = spill?.text ?? output;
          onTrace?.({ kind: "tool_end", callId, ok: !isError, resultPreview: text, spillUri: spill?.spillUri });
          result = { isError, content: [{ type: "text", text }] };
        } else return { jsonrpc: "2.0", id, error: { code: -32601, message: "不支持此方法" } };
      } catch (error) {
        const text = error instanceof Error ? error.message : "工具调用失败";
        if (traced) onTrace?.({ kind: "tool_end", callId, ok: false, resultPreview: text, errorText: text });
        result = { isError: true, content: [{ type: "text", text }] };
      }
      return { jsonrpc: "2.0", id, result };
    };
    return {
      token,
      close: () => lifetime.abort(),
      async request(secret, body) {
        if (
          !constantTimeEqual(secret, token) ||
          stop.aborted ||
          performance.now() >= expires ||
          (await taskRuns.getRun(runId))?.status !== "running"
        )
          throw new Error("运行令牌无效");
        const rpc = object(body);
        if (JSON.stringify(rpc).includes(token)) throw new Error("禁止转发本轮令牌");
        if (rpc.jsonrpc !== "2.0") throw new Error("无效 MCP 请求");
        if (rpc.id === undefined) return null;
        if (typeof rpc.id !== "string" && !Number.isSafeInteger(rpc.id)) throw new Error("无效 MCP 编号");
        // 只对有副作用的调用去重。SDK 初始化或重连可能重新使用握手编号。
        if (rpc.method !== "tools/call") return invoke(rpc);
        const key = JSON.stringify(rpc.id);
        const hash = await hashPayload(rpc);
        const existing = pending.get(key);
        if (existing && existing.hash !== hash) throw new Error("MCP 请求编号冲突");
        if (existing) return existing.result;
        if (pending.size >= 1024) throw new Error("单轮工具调用次数过多");
        const result = invoke(rpc);
        pending.set(key, { hash, result });
        return result;
      },
    };
  }
}
