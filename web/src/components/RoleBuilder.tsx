import { useEffect, useMemo, useState } from "react"
import * as DropdownMenu from "@radix-ui/react-dropdown-menu"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { AnimatePresence, motion, useReducedMotion } from "motion/react"
import {
  Bot,
  Check,
  ChevronDown,
  Cpu,
  Plus,
  RotateCcw,
  Save,
  Server,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from "lucide-react"
import type { McpDef, RoleDetail, RoleSaveInput } from "@server/web/contract.ts"
import { Alert } from "@/components/arc/alert/alert"
import { Badge } from "@/components/arc/badge/badge"
import { Button } from "@/components/arc/button/button"
import { ConfirmPopover } from "@/components/arc/confirm-popover/confirm-popover"
import { Input } from "@/components/arc/input/input"
import { motionTokens } from "@/components/arc/lib/motion-tokens"
import SegmentedControl from "@/components/arc/segmented-control/segmented-control"
import { Select } from "@/components/arc/select/select"
import { Switch } from "@/components/arc/switch/switch"
import { PageSkeleton } from "@/components/Page.tsx"
import { providerMark } from "@/components/provider-mark.tsx"
import { del, put } from "@/lib/api.ts"
import { qk, useModels, useRoles } from "@/lib/queries.ts"
import { toast } from "@/lib/toast.ts"
import styles from "./RoleBuilder.module.css"

const ROLE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,48}$/
const DEFAULT_SENTINEL = "__default__"
const NONE_SENTINEL = "__none__"

const THINKING_OPTIONS = [
  { value: DEFAULT_SENTINEL, label: "跟随模型默认" },
  { value: "off", label: "off（关闭）" },
  { value: "minimal", label: "minimal（极简）" },
  { value: "low", label: "low（轻度）" },
  { value: "medium", label: "medium（中等）" },
  { value: "high", label: "high（深入）" },
  { value: "xhigh", label: "xhigh（极深）" },
  { value: "max", label: "max（最大）" },
]

const EXPOSURE_OPTIONS = [
  { value: "direct", label: "direct（直接暴露工具）" },
  { value: "codemode", label: "codemode（代码模式）" },
  { value: "deferred", label: "deferred（按需加载）" },
]

const PROMPT_MODES = [
  { value: "append", label: "追加到系统提示" },
  { value: "replace", label: "替换系统提示" },
]

const MCP_TRANSPORTS = [
  { value: "stdio", label: "命令 (stdio)" },
  { value: "url", label: "远程 (URL)" },
]

const TOOL_META: Record<string, { label: string; desc: string }> = {
  read: { label: "读取文件", desc: "读取任务正文、参考资料与授权目录文件" },
  grep: { label: "全文检索", desc: "按关键词或正则搜索文件内容" },
  find: { label: "查找文件", desc: "按路径模式定位文件" },
  ls: { label: "列出目录", desc: "浏览目录结构" },
  write: { label: "写入文件", desc: "在任务产物目录写入新文件" },
  edit: { label: "局部编辑", desc: "修改任务正文或产物文件内容" },
  bash: { label: "执行命令", desc: "运行宿主命令（需本机 trustedRoles 授权）" },
}

const SKILL_SOURCE_LABEL: Record<string, string> = {
  vault: "Vault",
  meta: "90-Meta",
  home: "本机",
}

interface McpDraft {
  uid: string
  name: string
  description: string
  transport: "stdio" | "url"
  command: string
  argsText: string
  cwd: string
  url: string
  exposure: "direct" | "codemode" | "deferred"
  timeoutText: string
  enabled: boolean
  /** 保留高级字段（如用户手工在文件里写的 env / headers），避免前端保存时丢失。 */
  env?: Record<string, string>
  headers?: Record<string, string>
}

interface RoleDraft {
  name: string
  description: string
  extends: string
  model: string
  thinking: string
  maxMinutesText: string
  prompt: "append" | "replace"
  allowDone: boolean
  /** undefined 表示继承父角色或默认工具集；数组表示显式声明。 */
  tools: string[] | undefined
  skills: string[]
  mcp: McpDraft[]
  body: string
}

let mcpSeq = 0
function nextMcpUid() {
  mcpSeq += 1
  return `mcp-${mcpSeq}`
}

function formatArgs(args?: string[]): string {
  if (!args?.length) return ""
  return args.map((arg) => (/\s|["']/.test(arg) ? JSON.stringify(arg) : arg)).join(" ")
}

function parseArgs(text: string): string[] {
  const out: string[] = []
  let cur = ""
  let quote: "\"" | "'" | null = null
  let escape = false
  for (const ch of text) {
    if (escape) {
      cur += ch
      escape = false
      continue
    }
    if (ch === "\\" && quote !== "'") {
      escape = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      else cur += ch
      continue
    }
    if (ch === "\"" || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur)
        cur = ""
      }
      continue
    }
    cur += ch
  }
  if (cur) out.push(cur)
  return out
}

function toMcpDraft(m: McpDef): McpDraft {
  const isUrl = !m.command && Boolean(m.url)
  return {
    uid: nextMcpUid(),
    name: m.name,
    description: m.description ?? "",
    transport: isUrl ? "url" : "stdio",
    command: m.command ?? "",
    argsText: formatArgs(m.args),
    cwd: m.cwd ?? "",
    url: m.url ?? "",
    exposure: m.exposure ?? "direct",
    timeoutText: m.timeout !== undefined ? String(m.timeout) : "",
    enabled: m.enabled !== false,
    env: m.env,
    headers: m.headers,
  }
}

function toDraft(role: RoleDetail): RoleDraft {
  return {
    name: role.name,
    description: role.description,
    extends: role.extends ?? "",
    model: role.model ?? "",
    thinking: role.thinking ?? "",
    maxMinutesText: role.maxMinutes !== undefined ? String(role.maxMinutes) : "",
    prompt: role.prompt,
    allowDone: role.allowDone === true,
    tools: role.tools ? [...role.tools] : undefined,
    skills: [...role.skills],
    mcp: role.mcp.map(toMcpDraft),
    body: role.body,
  }
}

function emptyDraft(hasBase: boolean): RoleDraft {
  return {
    name: "",
    description: "",
    extends: hasBase ? "base" : "",
    model: "",
    thinking: "",
    maxMinutesText: "",
    prompt: "append",
    allowDone: false,
    tools: undefined,
    skills: [],
    mcp: [],
    body: "",
  }
}

function normalizePayload(draft: RoleDraft): RoleSaveInput {
  const maxMinRaw = draft.maxMinutesText.trim()
  const maxMinutes = maxMinRaw ? Number(maxMinRaw) : undefined
  const mcp: McpDef[] = draft.mcp
    .filter((item) => item.name.trim())
    .map((item) => {
      const timeoutRaw = item.timeoutText.trim()
      const timeout = timeoutRaw ? Number(timeoutRaw) : undefined
      const base: McpDef = {
        name: item.name.trim(),
        ...(item.description.trim() ? { description: item.description.trim() } : {}),
        ...(item.exposure && item.exposure !== "direct" ? { exposure: item.exposure } : {}),
        ...(item.enabled === false ? { enabled: false } : {}),
        ...(timeout !== undefined && Number.isFinite(timeout) && timeout > 0 ? { timeout } : {}),
        ...(item.env && Object.keys(item.env).length ? { env: item.env } : {}),
        ...(item.headers && Object.keys(item.headers).length ? { headers: item.headers } : {}),
      }
      if (item.transport === "url") {
        return { ...base, ...(item.url.trim() ? { url: item.url.trim() } : {}) }
      }
      const args = parseArgs(item.argsText)
      return {
        ...base,
        ...(item.command.trim() ? { command: item.command.trim() } : {}),
        ...(args.length ? { args } : {}),
        ...(item.cwd.trim() ? { cwd: item.cwd.trim() } : {}),
      }
    })

  return {
    name: draft.name.trim(),
    description: draft.description.trim() || undefined,
    extends: draft.extends || undefined,
    model: draft.model.trim() || undefined,
    thinking: draft.thinking || undefined,
    maxMinutes: maxMinutes !== undefined && Number.isFinite(maxMinutes) && maxMinutes > 0 ? maxMinutes : undefined,
    prompt: draft.prompt,
    allowDone: draft.allowDone ? true : undefined,
    tools: draft.tools,
    skills: draft.skills,
    mcp,
    body: draft.body,
  }
}

function signatureOf(draft: RoleDraft): string {
  return JSON.stringify(normalizePayload(draft))
}

/** 角色定制工作台：参考 UIArc AgentBuilder，将角色名、描述、模型、提示词、工具、Skill 与 MCP 收敛在一个分区卡片里。 */
export function RoleBuilder() {
  const qc = useQueryClient()
  const reduced = useReducedMotion() ?? false
  const { data: rolesInfo, isLoading } = useRoles()
  const { data: modelsInfo } = useModels()

  const roles = rolesInfo?.roles ?? []
  const availableSkills = rolesInfo?.skills ?? []
  const allTools = rolesInfo?.tools ?? Object.keys(TOOL_META)

  const [selectedName, setSelectedName] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [draft, setDraft] = useState<RoleDraft | null>(null)
  const [baselineSig, setBaselineSig] = useState("")
  const [customSkill, setCustomSkill] = useState("")
  const [savedFlag, setSavedFlag] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  const hasBase = roles.some((r) => r.name === "base")
  const selectedRole = useMemo(
    () => (creating ? undefined : roles.find((r) => r.name === selectedName)),
    [creating, roles, selectedName],
  )

  // 首次加载时默认选中第一个非 base 角色（优先自定义 Worker 角色，便于上手体验）。
  useEffect(() => {
    if (creating || !roles.length) return
    if (selectedName && roles.some((r) => r.name === selectedName)) return
    const preferred = roles.find((r) => !r.builtin) ?? roles[0]
    if (!preferred) return
    setSelectedName(preferred.name)
    const next = toDraft(preferred)
    setDraft(next)
    setBaselineSig(signatureOf(next))
    setSaveError(null)
  }, [creating, roles, selectedName])

  const openRole = (role: RoleDetail) => {
    setCreating(false)
    setSelectedName(role.name)
    const next = toDraft(role)
    setDraft(next)
    setBaselineSig(signatureOf(next))
    setSavedFlag(false)
    setSaveError(null)
  }

  const startCreate = () => {
    setCreating(true)
    setSelectedName(null)
    const next = emptyDraft(hasBase)
    setDraft(next)
    setBaselineSig(signatureOf(next))
    setSavedFlag(false)
    setSaveError(null)
  }

  const saveMutation = useMutation({
    mutationFn: (payload: RoleSaveInput) =>
      put<{ ok: boolean; role: RoleDetail }>(`/api/roles/${encodeURIComponent(payload.name)}`, payload),
    onSuccess: (res) => {
      setCreating(false)
      setSelectedName(res.role.name)
      const next = toDraft(res.role)
      setDraft(next)
      setBaselineSig(signatureOf(next))
      setSavedFlag(true)
      setSaveError(null)
      toast.add({ title: `已保存角色 ${res.role.name}` })
      void qc.invalidateQueries({ queryKey: qk.roles })
      void qc.invalidateQueries({ queryKey: qk.state })
    },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : String(err)
      setSaveError(msg)
      toast.add({ title: "保存角色失败", description: msg, type: "error" })
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (name: string) => del<{ ok: boolean }>(`/api/roles/${encodeURIComponent(name)}`),
    onSuccess: (_, name) => {
      toast.add({ title: `已删除角色 ${name}` })
      setSelectedName(null)
      setCreating(false)
      setDraft(null)
      setSaveError(null)
      void qc.invalidateQueries({ queryKey: qk.roles })
      void qc.invalidateQueries({ queryKey: qk.state })
    },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : String(err)
      toast.add({ title: "删除角色失败", description: msg, type: "error" })
    },
  })

  if (isLoading || !draft) return <PageSkeleton label="正在加载角色配置" panels={1} />

  const dirty = creating || signatureOf(draft) !== baselineSig
  const trimmedName = draft.name.trim()
  const nameInvalid = creating && trimmedName.length > 0 && !ROLE_NAME_RE.test(trimmedName)
  const nameDuplicate = creating && roles.some((r) => r.name === trimmedName)
  const isRouter = !creating && draft.name === "router"
  const isBase = !creating && draft.name === "base"

  const dependentRoles = selectedRole
    ? roles.filter((r) => r.extends === selectedRole.name).map((r) => r.name)
    : []

  const parentRole = draft.extends ? roles.find((r) => r.name === draft.extends) : undefined
  const parentToolSet = parentRole ? new Set(parentRole.effective.tools) : null

  const activeTools = new Set(
    draft.tools ?? (parentRole ? parentRole.effective.tools : selectedRole?.effective.tools ?? allTools),
  )

  const discoveredSkillNames = new Set(availableSkills.map((s) => s.name))
  const customSkills = draft.skills.filter((s) => !discoveredSkillNames.has(s))

  const models = modelsInfo?.models ?? []
  const matchedModel = models.find((m) => m.ref === draft.model)
  const ModelMark = matchedModel ? providerMark(matchedModel.provider) : null

  const parentOptions = [
    { value: NONE_SENTINEL, label: "无继承（独立定义）" },
    ...roles
      .filter((r) => r.name !== draft.name && r.name !== "router")
      .map((r) => ({ value: r.name, label: r.description ? `${r.name} · ${r.description}` : r.name })),
  ]

  const updateDraft = (patch: Partial<RoleDraft>) => {
    setDraft((cur) => (cur ? { ...cur, ...patch } : cur))
    setSavedFlag(false)
    setSaveError(null)
  }

  const toggleTool = (tool: string, checked: boolean) => {
    const base = new Set(activeTools)
    if (checked) base.add(tool)
    else base.delete(tool)
    updateDraft({ tools: allTools.filter((t) => base.has(t)) })
  }

  const toggleSkill = (skill: string, checked: boolean) => {
    const next = checked
      ? (draft.skills.includes(skill) ? draft.skills : [...draft.skills, skill])
      : draft.skills.filter((s) => s !== skill)
    updateDraft({ skills: next })
  }

  const addCustomSkill = () => {
    const name = customSkill.trim()
    if (!name) return
    if (!draft.skills.includes(name)) updateDraft({ skills: [...draft.skills, name] })
    setCustomSkill("")
  }

  const addMcp = () => {
    updateDraft({
      mcp: [
        ...draft.mcp,
        {
          uid: nextMcpUid(),
          name: "",
          description: "",
          transport: "stdio",
          command: "",
          argsText: "",
          cwd: "",
          url: "",
          exposure: "direct",
          timeoutText: "",
          enabled: true,
        },
      ],
    })
  }

  const updateMcp = (uid: string, patch: Partial<McpDraft>) => {
    updateDraft({
      mcp: draft.mcp.map((item) => (item.uid === uid ? { ...item, ...patch } : item)),
    })
  }

  const removeMcp = (uid: string) => {
    updateDraft({ mcp: draft.mcp.filter((item) => item.uid !== uid) })
  }

  const validateBeforeSave = (): string | null => {
    if (!trimmedName) return "请先填写角色名称"
    if (!ROLE_NAME_RE.test(trimmedName)) return "角色名须以字母或数字开头，仅允许字母、数字、- 和 _"
    if (nameDuplicate) return `角色 ${trimmedName} 已存在`
    if (draft.maxMinutesText.trim()) {
      const n = Number(draft.maxMinutesText.trim())
      if (!Number.isFinite(n) || n <= 0) return "单次超时须为正数（分钟）"
    }
    const mcpNames = new Set<string>()
    for (const item of draft.mcp) {
      const mName = item.name.trim()
      if (!mName) return "存在未填写名称的 MCP 服务"
      if (mcpNames.has(mName)) return `MCP 服务名称重复：${mName}`
      mcpNames.add(mName)
      if (item.transport === "stdio" && !item.command.trim()) return `MCP「${mName}」需要填写启动命令`
      if (item.transport === "url" && !item.url.trim()) return `MCP「${mName}」需要填写服务 URL`
      if (item.timeoutText.trim()) {
        const t = Number(item.timeoutText.trim())
        if (!Number.isFinite(t) || t <= 0) return `MCP「${mName}」超时须为正数`
      }
    }
    return null
  }

  const handleSave = () => {
    const err = validateBeforeSave()
    if (err) {
      setSaveError(err)
      return
    }
    saveMutation.mutate(normalizePayload(draft))
  }

  const handleReset = () => {
    if (selectedRole) openRole(selectedRole)
    else startCreate()
  }

  const statusKey = saveError
    ? "error"
    : saveMutation.isPending
      ? "saving"
      : dirty
        ? "dirty"
        : savedFlag
          ? "saved"
          : "idle"

  const needsTrustNotice = !isRouter && !isBase && selectedRole && !selectedRole.trusted && (
    activeTools.has("bash") || draft.skills.length > 0 || draft.mcp.some((m) => m.enabled)
  )

  return (
    <div className={styles.layout}>
      {/* 左侧角色目录 */}
      <aside className={styles.rail} aria-label="角色列表">
        <div className={styles.railHead}>
          <span className={styles.railTitle}>
            <Bot size={14} aria-hidden="true" />
            <span>全部角色</span>
            <Badge size="sm" tone="neutral">{roles.length}</Badge>
          </span>
          <Button size="sm" variant="secondary" onClick={startCreate}>
            <Plus size={14} aria-hidden="true" />
            新建
          </Button>
        </div>

        <div className={styles.railList} role="listbox" aria-label="选择角色">
          {roles.map((role) => {
            const active = !creating && selectedName === role.name
            return (
              <button
                key={role.name}
                type="button"
                role="option"
                aria-selected={active}
                data-active={active ? "true" : undefined}
                className={styles.railItem}
                onClick={() => openRole(role)}
              >
                <div className={styles.railItemTop}>
                  <span className={styles.railName}>{role.name}</span>
                  {role.builtin ? (
                    <Badge size="sm" tone="neutral">内置</Badge>
                  ) : role.trusted ? (
                    <Badge size="sm" tone="success">已授权</Badge>
                  ) : null}
                </div>
                <span className={styles.railDesc}>{role.description || "暂无描述"}</span>
                <div className={styles.railStats}>
                  {role.model && <span>{role.model.split("/").at(-1)}</span>}
                  {role.effective.skills.length > 0 && <span>{role.effective.skills.length} Skill</span>}
                  {role.effective.mcp.length > 0 && <span>{role.effective.mcp.length} MCP</span>}
                  {role.error && <span className={styles.statusError}>配置异常</span>}
                </div>
              </button>
            )
          })}
          {creating && (
            <button
              type="button"
              role="option"
              aria-selected
              data-active="true"
              className={styles.railItem}
            >
              <div className={styles.railItemTop}>
                <span className={styles.railName}>{trimmedName || "新角色"}</span>
                <Badge size="sm" tone="info">草稿</Badge>
              </div>
              <span className={styles.railDesc}>尚未保存</span>
            </button>
          )}
        </div>
      </aside>

      {/* 右侧 AgentBuilder 风格角色编辑器 */}
      <section className={styles.builder} aria-label="角色编辑器">
        {/* 头部：角色身份、状态标记与删除 */}
        <header className={styles.header}>
          <div className={styles.headerTop}>
            <div className={styles.identity}>
              <div className={styles.nameRow}>
                {creating ? (
                  <input
                    className={styles.nameInput}
                    value={draft.name}
                    onChange={(e) => updateDraft({ name: e.target.value })}
                    placeholder="role-name（如 researcher）"
                    aria-label="角色名称"
                    autoFocus
                  />
                ) : (
                  <h2 className={styles.nameHeading}>{draft.name}</h2>
                )}
                {selectedRole?.builtin && <Badge size="sm" tone="neutral">内置角色</Badge>}
                {!creating && !isRouter && !isBase && (
                  selectedRole?.trusted ? (
                    <Badge size="sm" tone="success" dot>本机已授权</Badge>
                  ) : (
                    <Badge size="sm" tone="neutral">受限默认</Badge>
                  )
                )}
              </div>
              <div className={styles.headerMeta}>
                <span className={styles.filePath}>
                  90-Meta/roles/{trimmedName || "<name>"}.md
                </span>
                {selectedRole && (
                  <>
                    <span>·</span>
                    <span>
                      生效：{selectedRole.effective.tools.length} 工具 · {selectedRole.effective.skills.length} Skill · {selectedRole.effective.mcp.length} MCP · 超时 {selectedRole.effective.maxMinutes}m
                    </span>
                  </>
                )}
              </div>
              {nameInvalid && (
                <span className={styles.statusError} style={{ fontSize: "var(--text-xs)" }}>
                  仅支持字母/数字开头，可含字母、数字、- 和 _（最多 49 字符）
                </span>
              )}
              {nameDuplicate && (
                <span className={styles.statusError} style={{ fontSize: "var(--text-xs)" }}>
                  角色「{trimmedName}」已存在，请换一个名称
                </span>
              )}
            </div>

            {!creating && selectedRole && !selectedRole.builtin && (
              <ConfirmPopover
                title={`删除角色 ${selectedRole.name}？`}
                description={
                  dependentRoles.length > 0
                    ? `以下角色继承自它：${dependentRoles.join("、")}，请先调整继承关系。`
                    : `将从 vault 中删除 90-Meta/roles/${selectedRole.name}.md，无法撤销。`
                }
                confirmLabel="删除角色"
                tone="danger"
                align="end"
                disabled={dependentRoles.length > 0 || deleteMutation.isPending}
                onConfirm={async () => {
                  await deleteMutation.mutateAsync(selectedRole.name)
                }}
              >
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={dependentRoles.length > 0 || deleteMutation.isPending}
                  title={dependentRoles.length > 0 ? `被 ${dependentRoles.join("、")} 继承，暂不可删` : "删除此角色"}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  删除
                </Button>
              </ConfirmPopover>
            )}
          </div>

          {selectedRole?.error && (
            <Alert tone="danger" title="角色编译错误">{selectedRole.error}</Alert>
          )}
          {needsTrustNotice && (
            <Alert tone="warning" title="需要本机授权后生效">
              该角色配置了命令 / Skill / MCP，但尚未加入 ~/.pipa/config.json 的 trustedRoles；派发 Worker 时这些能力会被内核静默屏蔽。
            </Alert>
          )}
        </header>

        {/* 分区 1：描述、模型、思考强度、继承与超时 */}
        <div className={styles.section}>
          <div className={styles.sectionHead}>
            <span className={styles.sectionLabel}>
              <Cpu size={14} aria-hidden="true" />
              基础设定与模型
            </span>
          </div>

          <Input
            label="角色描述"
            placeholder="例如：代码与资料调研专家，负责检索、对比并整理成结构化结论"
            description="Router 分派任务时会阅读所有角色的描述来选择合适人选。"
            value={draft.description}
            onChange={(e) => updateDraft({ description: e.target.value })}
          />

          <div className={styles.metaGrid}>
            {/* 模型选择：Radix DropdownMenu RadioGroup，带品牌图标 */}
            <div className={styles.field}>
              <span className={styles.fieldLabel}>模型</span>
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button type="button" className={styles.modelTrigger} aria-label="选择角色模型">
                    {ModelMark ? (
                      <ModelMark className={styles.modelMark} title={matchedModel?.provider} />
                    ) : (
                      <Sparkles size={15} className={styles.chevron} aria-hidden="true" />
                    )}
                    <span className={styles.modelText}>
                      <span className={styles.modelLabel}>
                        {matchedModel ? matchedModel.label : draft.model || "跟随系统 / 父角色默认"}
                      </span>
                      {matchedModel && <span className={styles.modelProvider}>{matchedModel.provider}</span>}
                    </span>
                    <ChevronDown size={14} className={styles.chevron} aria-hidden="true" />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content className={styles.menu} sideOffset={4} align="start">
                    <DropdownMenu.RadioGroup
                      value={draft.model || DEFAULT_SENTINEL}
                      onValueChange={(v) => updateDraft({ model: v === DEFAULT_SENTINEL ? "" : v })}
                    >
                      <DropdownMenu.RadioItem value={DEFAULT_SENTINEL} className={styles.menuItem}>
                        <span className={styles.menuCheck}>
                          <DropdownMenu.ItemIndicator><Check size={14} /></DropdownMenu.ItemIndicator>
                        </span>
                        <span className={styles.menuItemBody}>
                          <span className={styles.menuItemTitle}>跟随系统 / 父角色默认</span>
                          {modelsInfo?.current && (
                            <span className={styles.menuItemSub}>当前默认：{modelsInfo.current}</span>
                          )}
                        </span>
                      </DropdownMenu.RadioItem>
                      {draft.model && !matchedModel && (
                        <DropdownMenu.RadioItem value={draft.model} className={styles.menuItem}>
                          <span className={styles.menuCheck}>
                            <DropdownMenu.ItemIndicator><Check size={14} /></DropdownMenu.ItemIndicator>
                          </span>
                          <span className={styles.menuItemBody}>
                            <span className={styles.menuItemTitle}>{draft.model}</span>
                            <span className={styles.menuItemSub}>自定义模型标识</span>
                          </span>
                        </DropdownMenu.RadioItem>
                      )}
                      {models.length > 0 && <DropdownMenu.Separator className={styles.menuSep} />}
                      {models.map((m) => {
                        const Mark = providerMark(m.provider)
                        return (
                          <DropdownMenu.RadioItem key={m.ref} value={m.ref} className={styles.menuItem}>
                            <span className={styles.menuCheck}>
                              <DropdownMenu.ItemIndicator><Check size={14} /></DropdownMenu.ItemIndicator>
                            </span>
                            <Mark className={styles.modelMark} title={m.provider} />
                            <span className={styles.menuItemBody}>
                              <span className={styles.menuItemTitle}>{m.label}</span>
                              <span className={styles.menuItemSub}>{m.ref}</span>
                            </span>
                          </DropdownMenu.RadioItem>
                        )
                      })}
                    </DropdownMenu.RadioGroup>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            </div>

            <Select
              label="思考强度 (thinking)"
              value={draft.thinking || DEFAULT_SENTINEL}
              onValueChange={(v) => updateDraft({ thinking: v === DEFAULT_SENTINEL ? "" : v })}
              options={THINKING_OPTIONS}
            />

            <Select
              label="继承自 (extends)"
              value={draft.extends || NONE_SENTINEL}
              onValueChange={(v) => updateDraft({ extends: v === NONE_SENTINEL ? "" : v })}
              options={parentOptions}
              disabled={isBase || isRouter}
              description={isBase ? "base 为根角色，不可继承。" : "继承父角色的提示词、Skill 与 MCP；工具集只能收窄。"}
            />

            <Input
              label="单次超时（分钟）"
              type="number"
              min={1}
              max={480}
              placeholder={selectedRole ? `跟随默认（${selectedRole.effective.maxMinutes}）` : "跟随系统默认"}
              value={draft.maxMinutesText}
              onChange={(e) => updateDraft({ maxMinutesText: e.target.value })}
              description="留空则沿用父角色或全局 workerTimeoutMinutes。"
            />
          </div>
          {!isRouter && (
            <div style={{ marginTop: "var(--space-3)", display: "grid", gap: "var(--space-1)" }}>
              <Switch
                label="允许该角色的 Worker 直接标为已完成（done）"
                checked={draft.allowDone}
                onCheckedChange={(checked) => updateDraft({ allowDone: checked })}
              />
              <span className={styles.sectionMeta}>
                默认关闭，Worker 结束后进入待验收由 Router 核查；仅建议对高度确定的任务角色开启。
              </span>
            </div>
          )}
        </div>

        {/* 分区 2：角色提示词 (Prompt) */}
        <div className={styles.section}>
          <div className={styles.sectionHead}>
            <span className={styles.sectionLabel}>系统提示词 (Prompt)</span>
            <div style={{ display: "flex", alignItems: "center", gap: "var(--space-3)" }}>
              <SegmentedControl
                label="提示词拼接模式"
                options={PROMPT_MODES}
                value={draft.prompt}
                onValueChange={(v) => updateDraft({ prompt: v as "append" | "replace" })}
              />
              <span className={styles.sectionMeta}>{draft.body.length} 字符</span>
            </div>
          </div>

          <textarea
            className={styles.instructions}
            value={draft.body}
            onChange={(e) => updateDraft({ body: e.target.value })}
            placeholder="编写该角色的职责边界、工作方式、输出风格与验收自查清单（支持 Markdown）…"
            aria-label="系统提示词"
            spellCheck={false}
          />
        </div>

        {/* 分区 3：内置工具权限（2 列 Switch 网格） */}
        <div className={styles.section}>
          <div className={styles.sectionHead}>
            <span className={styles.sectionLabel}>
              <Wrench size={14} aria-hidden="true" />
              内置工具
              {draft.tools === undefined && draft.extends && (
                <Badge size="sm" tone="neutral">继承自 {draft.extends}</Badge>
              )}
            </span>
            {draft.tools !== undefined && draft.extends && !isRouter && (
              <Button size="sm" variant="ghost" onClick={() => updateDraft({ tools: undefined })}>
                恢复继承
              </Button>
            )}
          </div>

          {isRouter ? (
            <p className={styles.sectionHint}>
              Router 仅使用内核内置的五个调度工具，不开放文件写入、命令、MCP 或 Skill。
            </p>
          ) : (
            <div className={styles.toolGrid}>
              {allTools.map((tool) => {
                const meta = TOOL_META[tool] ?? { label: tool, desc: "" }
                const narrowedByParent = parentToolSet !== null && !parentToolSet.has(tool)
                const checked = !narrowedByParent && activeTools.has(tool)
                return (
                  <div
                    key={tool}
                    className={styles.toolRow}
                    data-on={checked ? "true" : undefined}
                    data-narrowed={narrowedByParent ? "true" : undefined}
                  >
                    <div className={styles.toolCopy}>
                      <div className={styles.toolNameRow}>
                        <span className={styles.toolName}>{tool}</span>
                        <span className={styles.toolTitle}>{meta.label}</span>
                        {narrowedByParent && <Badge size="sm" tone="neutral">父角色已关闭</Badge>}
                      </div>
                      {meta.desc && <span className={styles.toolDesc}>{meta.desc}</span>}
                    </div>
                    <Switch
                      checked={checked}
                      disabled={narrowedByParent}
                      aria-label={`切换工具 ${tool}`}
                      onCheckedChange={(on) => toggleTool(tool, on)}
                    />
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* 分区 4：Skills */}
        {!isRouter && (
          <div className={styles.section}>
            <div className={styles.sectionHead}>
              <span className={styles.sectionLabel}>
                <Sparkles size={14} aria-hidden="true" />
                Skills 技能
              </span>
              <span className={styles.sectionMeta}>
                已选 {draft.skills.length} 项{availableSkills.length > 0 ? ` · 已发现 ${availableSkills.length} 个` : ""}
              </span>
            </div>

            {availableSkills.length > 0 && (
              <div className={styles.toolGrid}>
                {availableSkills.map((skill) => {
                  const checked = draft.skills.includes(skill.name)
                  return (
                    <div
                      key={`${skill.source}:${skill.name}`}
                      className={styles.toolRow}
                      data-on={checked ? "true" : undefined}
                    >
                      <div className={styles.toolCopy}>
                        <div className={styles.toolNameRow}>
                          <span className={styles.toolName}>{skill.name}</span>
                          <Badge size="sm" tone="neutral">{SKILL_SOURCE_LABEL[skill.source] ?? skill.source}</Badge>
                        </div>
                        {skill.description && <span className={styles.toolDesc}>{skill.description}</span>}
                      </div>
                      <Switch
                        checked={checked}
                        aria-label={`切换技能 ${skill.name}`}
                        onCheckedChange={(on) => toggleSkill(skill.name, on)}
                      />
                    </div>
                  )
                })}
              </div>
            )}

            {customSkills.length > 0 && (
              <div className={styles.skillChips}>
                <AnimatePresence initial={false}>
                  {customSkills.map((skill) => (
                    <motion.span
                      key={skill}
                      className={styles.skillChip}
                      initial={reduced ? false : { opacity: 0, scale: 0.92 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.92 }}
                      transition={{ duration: motionTokens.duration.fast }}
                    >
                      <span>{skill}</span>
                      <button
                        type="button"
                        className={styles.chipRemove}
                        aria-label={`移除技能 ${skill}`}
                        onClick={() => toggleSkill(skill, false)}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    </motion.span>
                  ))}
                </AnimatePresence>
              </div>
            )}

            <div className={styles.inlineAdd}>
              <input
                className={styles.inlineInput}
                value={customSkill}
                onChange={(e) => setCustomSkill(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault()
                    addCustomSkill()
                  }
                }}
                placeholder="手动输入技能目录名（如 .agents/skills/ 下的名称），回车添加"
                aria-label="添加自定义技能"
              />
              <Button size="sm" variant="secondary" disabled={!customSkill.trim()} onClick={addCustomSkill}>
                <Plus size={14} aria-hidden="true" />
                添加
              </Button>
            </div>
          </div>
        )}

        {/* 分区 5：MCP 服务 */}
        {!isRouter && (
          <div className={styles.section}>
            <div className={styles.sectionHead}>
              <span className={styles.sectionLabel}>
                <Server size={14} aria-hidden="true" />
                MCP 服务
              </span>
              <Button size="sm" variant="secondary" onClick={addMcp}>
                <Plus size={14} aria-hidden="true" />
                添加 MCP
              </Button>
            </div>

            {draft.mcp.length === 0 ? (
              <div className={styles.emptyBox}>
                尚未配置 MCP 服务。点击右上角「添加 MCP」接入外部工具或数据源。
              </div>
            ) : (
              <div className={styles.mcpList}>
                <AnimatePresence initial={false}>
                  {draft.mcp.map((item) => (
                    <motion.div
                      key={item.uid}
                      className={styles.mcpCard}
                      initial={reduced ? false : { opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={reduced ? { opacity: 0 } : { opacity: 0, y: -4 }}
                      transition={{ duration: motionTokens.duration.fast }}
                    >
                      <div className={styles.mcpHead}>
                        <div className={styles.mcpHeadLeft}>
                          <input
                            className={styles.mcpNameInput}
                            value={item.name}
                            onChange={(e) => updateMcp(item.uid, { name: e.target.value })}
                            placeholder="服务名（如 github）"
                            aria-label="MCP 服务名称"
                          />
                          <SegmentedControl
                            label="MCP 连接方式"
                            options={MCP_TRANSPORTS}
                            value={item.transport}
                            onValueChange={(v) => updateMcp(item.uid, { transport: v as "stdio" | "url" })}
                          />
                        </div>
                        <div className={styles.mcpHeadActions}>
                          <Switch
                            checked={item.enabled}
                            aria-label={`启用 MCP ${item.name || "未命名"}`}
                            onCheckedChange={(on) => updateMcp(item.uid, { enabled: on })}
                          />
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`删除 MCP ${item.name || "未命名"}`}
                            onClick={() => removeMcp(item.uid)}
                          >
                            <Trash2 size={14} aria-hidden="true" />
                          </Button>
                        </div>
                      </div>

                      <div className={styles.mcpGrid}>
                        {item.transport === "stdio" ? (
                          <>
                            <Input
                              label="启动命令 (command)"
                              placeholder="例如：npx"
                              value={item.command}
                              onChange={(e) => updateMcp(item.uid, { command: e.target.value })}
                            />
                            <Input
                              label="命令参数 (args)"
                              placeholder="空格分隔，例如：-y @modelcontextprotocol/server-memory"
                              value={item.argsText}
                              onChange={(e) => updateMcp(item.uid, { argsText: e.target.value })}
                            />
                            <Input
                              label="工作目录 (cwd，可选)"
                              placeholder="留空则使用默认工作目录"
                              value={item.cwd}
                              onChange={(e) => updateMcp(item.uid, { cwd: e.target.value })}
                            />
                          </>
                        ) : (
                          <div className={styles.mcpFull}>
                            <Input
                              label="服务地址 (URL)"
                              placeholder="https://example.com/mcp"
                              value={item.url}
                              onChange={(e) => updateMcp(item.uid, { url: e.target.value })}
                            />
                          </div>
                        )}

                        <Input
                          label="描述（可选）"
                          placeholder="说明此 MCP 提供的能力"
                          value={item.description}
                          onChange={(e) => updateMcp(item.uid, { description: e.target.value })}
                        />

                        <Select
                          label="工具暴露模式"
                          value={item.exposure}
                          onValueChange={(v) => updateMcp(item.uid, { exposure: v as McpDraft["exposure"] })}
                          options={EXPOSURE_OPTIONS}
                        />

                        <Input
                          label="单次调用超时（秒，可选）"
                          type="number"
                          min={1}
                          placeholder="默认"
                          value={item.timeoutText}
                          onChange={(e) => updateMcp(item.uid, { timeoutText: e.target.value })}
                        />
                      </div>
                    </motion.div>
                  ))}
                </AnimatePresence>
              </div>
            )}

            <p className={styles.sectionHint}>
              <ShieldCheck size={12} style={{ display: "inline", verticalAlign: "-2px", marginRight: 4 }} aria-hidden="true" />
              角色文件位于 vault 的 90-Meta/roles/，请勿在参数或 URL 中写入明文密钥或 Token。
            </p>
          </div>
        )}

        {/* 底部操作栏：动态状态 + 重置 / 保存 */}
        <footer className={styles.footer}>
          <div className={styles.statusSlot} role="status" aria-live="polite">
            <AnimatePresence mode="popLayout" initial={false}>
              {statusKey === "error" && (
                <motion.span
                  key="error"
                  className={`${styles.statusItem} ${styles.statusError}`}
                  initial={reduced ? false : { opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: motionTokens.duration.fast }}
                >
                  {saveError}
                </motion.span>
              )}
              {statusKey === "saving" && (
                <motion.span
                  key="saving"
                  className={styles.statusItem}
                  initial={reduced ? false : { opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: motionTokens.duration.fast }}
                >
                  正在写入 vault…
                </motion.span>
              )}
              {statusKey === "dirty" && (
                <motion.span
                  key="dirty"
                  className={`${styles.statusItem} ${styles.statusDirty}`}
                  initial={reduced ? false : { opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: motionTokens.duration.fast }}
                >
                  <span className={styles.dirtyDot} aria-hidden="true" />
                  有未保存更改
                </motion.span>
              )}
              {statusKey === "saved" && (
                <motion.span
                  key="saved"
                  className={`${styles.statusItem} ${styles.statusSaved}`}
                  initial={reduced ? false : { opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: motionTokens.duration.fast }}
                >
                  <Check size={14} aria-hidden="true" />
                  已保存到 vault 并即时生效
                </motion.span>
              )}
              {statusKey === "idle" && (
                <motion.span
                  key="idle"
                  className={styles.statusItem}
                  initial={reduced ? false : { opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: motionTokens.duration.fast }}
                >
                  所有改动与 vault 同步
                </motion.span>
              )}
            </AnimatePresence>
          </div>

          <div className={styles.footerActions}>
            {dirty && (
              <Button size="sm" variant="ghost" disabled={saveMutation.isPending} onClick={handleReset}>
                <RotateCcw size={14} aria-hidden="true" />
                重置
              </Button>
            )}
            <Button
              size="sm"
              variant="primary"
              loading={saveMutation.isPending}
              disabled={!dirty || nameInvalid || nameDuplicate || (creating && !trimmedName)}
              onClick={handleSave}
            >
              <Save size={14} aria-hidden="true" />
              {creating ? "创建角色" : "保存角色"}
            </Button>
          </div>
        </footer>
      </section>
    </div>
  )
}
