# PiPa v3 架构设计文档（开源产品优化版）

> 版本：`3.2-design` | 状态：架构收敛完成（基于 `3.0.0-alpha.0` 现有底座演进） | 形态：开源、自托管的个人 AI 管家（**VPS 常驻控制面为主形态，支持单机一体部署与可选远端 `pipa runner` 节点接入**）

---

## 1. 产品定位与核心差异化

PiPa 是面向个人与独立开发者的**开源、自托管个人 AI 管家**，以 **24x7 常驻 VPS 控制面（`pipa server`）** 为默认核心形态，同时支持单机一体运行与接入本机/多机轻量执行节点（`pipa runner`），补齐个人日常 AI 协作的完整闭环：

1. **单总管家入口（低认知负担）**：日常在 Web 常驻入口或飞书 / 钉钉 / Telegram 里只跟 **1 个全局总管家（Concierge）** 对话；随口吩咐即可自动归类项目、拆轻量任务、选合适角色执行，只在需要拍板时打扰人。
2. **轻量任务与零仪式交接（刻意比 Multica 轻一个数量级）**：只保留个人场景必需的极简任务追踪，不引入团队协作与重研发编排。
3. **可配置角色 + 可插拔 Runtime + 轻分布式执行（开源生态扩展点）**：用户可像配置“个人幕僚团”一样自定义 Agent 角色（名称、System Prompt、Skills、MCP、模型、权限边界与运行位置）；底层默认内置零依赖的 **`pi-durable`** 在 VPS 24x7 持久运行，同时通过 **Runtime SPI + ACP（Agent Client Protocol）预留层 + 可选远端 `pipa runner`** 兼容 VPS 本机或个人电脑上的任意外部 Coding / Agent CLI。
4. **代码守底线的文档沉淀与级联锁版汇报（核心护城河）**：强制不可变执行留档（`task_runs`）、划词锚定审阅与 SHA-256 不可变版本、用户可配置级联周期汇报（如 `双周包 → 季报 → 年报`）、0-Token 漏档核对、两级口径库（`review_rules`）、防篡改 Action Gate 与未知回执 0 重发、一键全量 Markdown + JSON 数据主权导出。

### 第一原则：模型做判断，代码守底线

选什么角色、怎么拆任务、怎么写摘要由模型判断；**留档防漏、版本锁死、禁止 Agent 删档、禁止 Agent 标 `done`、项目活简报人手改段落优先、写操作幂等去重、事务级 Outbox 补送、并发审批互斥、未知回执停发（自动重发 0 次）** 全部由代码与 SQLite 事务硬性保证——**无论底层运行在 VPS 的 `pi-durable`、VPS 本机 ACP CLI 还是远端电脑上的 `pipa runner` 上都同样生效**。

### 明确做减法的边界（不做什么）

- **不做团队与重型研发协作（对照 Multica 刻意裁剪）**：不做多租户 / 团队 RBAC、不做多 Agent Squad 互 @ 编排、不做自定义 Workflow 状态机、不做多级父子任务与 Stage/DAG 阻塞依赖图、不做 Git worktree / PR 托管与预览环境、不做重型评论区审批交接协议。
- **不做重型分布式集群与多端原生壳**：真相源永远收口在**单个常驻控制面（VPS 单进程 Bun + 单文件 SQLite WAL）**，远端仅作可选无状态执行节点（不搞多主同步、不搞 Cloudflare Workers/D1/DO 双栖层、不恢复 Pure Go 桌面端与 Obsidian 双向同步隧道）。

---

## 2. 总体系统架构与三种部署拓扑

### 2.1 三种平滑演进的部署拓扑（同一份代码，零架构分叉）

| 拓扑形态 | 适用场景 | 形态说明 |
|---|---|---|
| **A. 纯 VPS 常驻（推荐默认）** | 24x7 个人管家、定时采集/巡检、多端浏览器 + 飞书/钉钉/Telegram 随时交互 | VPS 跑 1 个 `pipa server`（systemd / Docker），自带 `pi-durable` 与可选 VPS 本机 ACP CLI，单文件 SQLite WAL 持久化，反向代理 HTTPS 或 Tailscale / Tunnel 接入 |
| **B. VPS 常驻中枢 + 远端 `pipa runner`（混合形态）** | 管家和定时任务 24x7 跑在 VPS，但部分任务需要调用**本机 Mac/工作站的 Claude Code / Codex / 本地仓库 / 本地 MCP** | VPS 控制面仍是唯一真相源；个人电脑按需跑极轻的 `pipa runner` 守护进程，通过**单向出站加密 WebSocket**连回 VPS（免公网端口、穿透 NAT），承接指派给该节点的任务 |
| **C. 本机单机一体** | 本地试用、完全离线或个人 Mac 常开场景 | 在一台机器上运行 `pipa server`，默认即包含内置执行器，0 外部依赖开箱即用 |

### 2.2 总体架构图（Hub-and-Spoke 轻分布式）

```mermaid
flowchart TB
    subgraph Entry["入口层（单总管家 + 克制 4 视图，多端随时访问）"]
        WEB["Web 工作台（HTTPS / Tailscale / Local：总管家 · Now · Tasks · Docs · Studio）"]
        IM["IM 双向通道（飞书 / 钉钉 / Telegram / Webhook）"]
    end

    subgraph VPS["常驻控制面：pipa server（VPS / 本机 · Bun 单进程 24x7）"]
        API["HTTP / JSON-RPC / WS / Hooks（认证 + 幂等 + /healthz）"]
        CON["全局总管家 Concierge（全局唯一持久会话）"]
        RUNNER["RuntimeRunner（强制 task_runs 留档 + 物理红线 + 节点路由）"]
        COMP["RoleCompiler（合并口径 + 活简报 + 角色 Prompt + Skills + MCP）"]
        BRIDGE["PiPa MCP Bridge（单次 Run 短令牌，服务端硬执行防删/禁 done/Gate）"]
        ENG["核心服务层：Docs/划词审阅 · 级联汇报 · ReviewRules · Schedules · Outbox · ActionGate · Receipts"]
        subgraph LocalRT["控制面内置 Runtime"]
            PI["PiDurableAdapter（默认内置 · 零依赖 · SQLite 断点续跑 · 休眠等待 Gate）"]
            LOCAL_ACP["AcpRuntimeAdapter（VPS 本机 ACP CLI）"]
        end
        REMOTE_ADAPTER["RemoteNodeAdapter（经出站 WS 隧道派发 + 多路复用 MCP 回调）"]
        DB[("单文件 SQLite WAL<br/>10 组核心表 + 在线热备")]
    end

    subgraph Edge["可选远端执行节点：pipa runner（个人 Mac / 工作站 / 内网机）"]
        R_DAEMON["pipa runner 轻量守护进程（单向出站 WSS 心跳 + 本地白名单 runner.yaml）"]
        R_ACP["本机 ACP CLI（Claude Code / Codex / OpenCode / Gemini CLI）"]
        R_MCP["本机私有 MCP / 代码仓库目录"]
    end

    WEB <--> API
    IM <--> API
    API <--> CON
    API <--> ENG
    CON -->|"dispatch(task, role)"| RUNNER
    ENG -->|"定时日程 / Outbox 补送"| RUNNER
    RUNNER --> COMP
    COMP --> PI
    COMP --> LOCAL_ACP
    COMP --> REMOTE_ADAPTER
    PI <--> ENG
    LOCAL_ACP <--> BRIDGE
    BRIDGE <--> ENG
    ENG <--> DB
    REMOTE_ADAPTER <==>|"单向出站加密 WS（命令下发 + 流式事件 + MCP 隧道）"| R_DAEMON
    R_DAEMON <--> R_ACP
    R_ACP <--> R_MCP
    R_DAEMON -.->|"经 WS 隧道回调受控工具"| BRIDGE
```

---

## 3. 核心架构演进：4 大优化支柱

### 3.1 从“每项目常驻主管”收敛为“单全局总管家 + 按需角色派发”

旧版 v3 为每个 Project 维护一个独立的 `project_lead` 持久会话（`project-<id>.sqlite`），导致项目越多常驻会话越碎、缺乏统一入口、Token 与心智开销大。优化后收敛为极简**二元模型**：

| 角色类型 | 数量 | 生命周期 | 职责 |
|---|---|---|---|
| **`concierge`（全局总管家）** | 全局唯一（1 个） | 常驻持久会话（按上下文阈值/周期自动摘要交接轮换） | 统一承接 Web 与 IM 对话、归类 Project（杂务兜底 `personal-ops`）、维护项目活简报、创建轻量 Task、按角色描述派发 Worker、在需要拍板时通过 `Now` / IM 找人 |
| **`worker`（用户自定义角色）** | 用户自由配置 N 个 | 按单次任务（`TaskRun`）按需拉起；支持同一任务复用上下文重跑 | 携带目标 Project 的活简报、口径规则、角色 Prompt、绑定 Skills 与 MCP 执行具体任务，交付物落盘黑板文档，结束即释放资源 |

> **Project 的定位回归纯粹**：Project 是**知识、口径与任务归属容器**（`charter_uri`、`bb://projects/<slug>/...`、`goal_revision`、`review_rules(project:<id>)`），不再绑定一个重型常驻 Agent 实例。

---

### 3.2 可配置 Agent 角色体系（Role Profiles + Skills + MCP）

用户可在 Web「Studio · Agents」页面或通过声明式 YAML/Markdown 文件自由定义与分享角色配置（不含密钥）。

#### 三类核心配置实体（新增第 9 组 SQLite 表）

1. **`agent_roles`（角色定义）**
   - 基础信息：`id`, `slug`（唯一）, `name`（显示名）, `kind`（`concierge | worker`）, `description`（供总管家选角路由的职责描述）, `enabled`, `is_builtin`。
   - 指令与模型：`system_prompt`（用户自定义 Markdown 提示词）、`runtime_id`（默认 `'pi-durable'`，可选已注册的 `'acp:<slug>'`）、`execution_target`（默认 `'server'` 即在常驻 VPS 控制面执行；可选 `'node:<node_id>'` 指定某台远端 Runner，或 `'any_online_node'` 由在线匹配节点接单）、`model_ref`（可选覆盖全局默认模型）、`thinking_level`（`off | low | medium | high`）。
   - 能力绑定：
     - `builtin_tools_json`：允许使用的 PiPa 内置工具白名单（如 `bb_read`, `bb_write`, `bb_search`, `web_fetch`, `schedule`, `external_action`）。
     - `skill_ids_json`：绑定的 Skill 清单（显式白名单，不做隐式全局扫描）。
     - `mcp_server_ids_json`：绑定的 MCP Server 清单。
   - 执行与安全策略 `policy_json`：`allowShell`（默认 `false`）、`allowedWorkdirs`（仅受信角色/ACP CLI 可配置允许目录）、`allowExternalActions`（即便开启也强制过 `ActionGate`）、`maxRunMinutes`、`maxCostUsd`。

2. **`skills`（可复用技能库，兼容开源 `SKILL.md` 规范）**
   - 字段：`id`, `slug`, `name`, `description`, `content_md`, `inject_mode`（`'on_demand' | 'always'`）, `source_uri`, `enabled`。
   - **渐进式披露（Progressive Disclosure）**：`on_demand` 技能仅在系统提示词中注入 `slug + name + description` 目录索引，模型需要时经 `skill_read`（或 `bb_read`）按需加载全文，防止绑定多个 Skill 后撑爆上下文；核心短规范可设为 `always` 直接注入。

3. **`mcp_servers`（MCP 服务注册表）**
   - 字段：`id`, `slug`, `name`, `transport`（`'stdio' | 'http'`）, `command`, `args_json`, `url`, `env_enc`（复用 `LlmConfigService` 同款 AES-GCM 加密，明文绝不进日志与导出包）, `headers_enc`, `tool_allowlist_json`（按工具名白名单裁剪）, `require_gate_tools_json`（指定哪些高危 MCP 写工具强制包装一层 `ActionGate`）, `enabled`。
   - **MCP 运行治理（`McpClientManager`）**：按需懒连接 + 空闲自动回收 + 单次工具调用超时 + 输出超过 8KB 自动走 `Auto-Spill` 落盘黑板文档防上下文膨胀。

#### 开箱内置默认角色（首次启动自动播种，用户可改可删）

- **`concierge`（总管家）**：负责意图理解、项目归类、拆单派发、汇报协调；无 Shell，持有 `dispatch_task` / `bb_*` / `schedule` / `notify`。
- **`researcher`（调研分析员）**：负责资料搜集、文档整理、交叉核验与证据链落盘；默认只读外部 + 写任务交付文档。
- **`writer`（写作与汇报专员）**：专攻文档润色、项目活简报整理与周期汇报草稿生成；强注入 `review_rules`。
- **`monitor`（巡检采集员）**：面向定时日程的轻量采集与异常巡检（配合 0-Token 预检脚本，无异常静默收尾）。

#### 无论如何配置都不可突破的物理硬边界（Policy Enforcer）

- **派生深度恒为 1**：任何 `worker` 角色即便配置误写也不可获得 `dispatch_task` 工具，杜绝递归套娃派生。
- **`done` 永远归人**：任何角色（含 `concierge` 与外部 ACP CLI）最高只能把任务推到 `in_review`。
- **历史不可删除**：API / MCP Bridge 层物理禁止 Agent 删除 `tasks`、`task_runs`、`bb_entries`、`bb_revisions`、`doc_comments`、`reports`。
- **活简报手改优先 & 只读前缀不可写**：`bb_write` 与 MCP Bridge 统一执行 `mergeCharterWithHumanPriority` 与只读保护。

---

### 3.3 可插拔 Agent Runtime 架构（默认 `pi-durable`，预留 ACP 协议）

将底层执行引擎从内核彻底剥离，内核与编排器只依赖统一的 **`AgentRuntimeAdapter` SPI**，不直接耦合 `pi-durable` 或任何具体外部 CLI。

#### 目录分层（`src/runtime/`）

```text
src/runtime/src/
├── spi.ts                     # AgentRuntimeAdapter / CompiledRunSpec / AgentRunHandle / RuntimeEvent 契约
├── role-compiler.ts           # RoleCompiler：合并全局口径 + 项目活简报 + 角色 Prompt + Skills + MCP
├── runner.ts                  # RuntimeRunner：统一强制 task_runs 留档、超时中止、用量记账与物理守卫
├── registry.ts                # RuntimeRegistry：注册/发现/健康探测可用 Runtime（默认 pi-durable）
├── mcp-client.ts              # McpClientManager：供 pi-durable 挂载用户配置的外部 MCP Servers
├── mcp-bridge.ts              # PiPa MCP Bridge：为本地/远端 ACP CLI 暴露带单次 Run 短令牌的受控工具面
└── adapters/
    ├── pi-durable/            # 默认内置适配器（收口现有 PipaFocusRuntime + pi-durable SQLite 持久化）
    ├── acp/                   # ACP 协议适配器（JSON-RPC 2.0 over stdio/WS，对接外部 Coding/Agent CLI）
    └── remote-node/           # 可选远端 Runner 适配器（将 CompiledRunSpec 经出站 WS 隧道委派给远端 pipa runner）
```

#### 统一 SPI 契约（最小必要原语）

```ts
export interface RuntimeCapabilities {
  durablePause: boolean;      // 是否支持挂起态零资源等待 Action Gate（pi-durable=true）
  streaming: boolean;         // 是否支持增量流式输出
  supportsMcpAttach: boolean; // 是否支持在建会话时动态注入 MCP Servers
  supportsSteer: boolean;     // 是否支持运行中插话纠偏
  supportsCancel: boolean;    // 是否支持显式取消
}

export interface CompiledRunSpec {
  runId: string;
  taskId?: string;
  projectId: string;
  role: CompiledRoleProfile;  // 已合并 review_rules + charter + prompt + skills + mcp + 裁剪后工具清单
  inputText: string;
  triggerHeader?: string;
  idempotencyKey: string;
  resumeSessionId?: string;   // 同任务/总管家续聊时传入
  workspaceDir?: string;      // 仅受信角色或外部 ACP CLI 使用的显式授权目录
  maxDurationMs: number;
  maxCostUsd: number;
}

export interface AgentRunHandle {
  readonly runId: string;
  readonly sessionId: string;
  events(): AsyncIterable<RuntimeEvent>;
  steer?(text: string): Promise<void>;
  resumeGate?(gateId: string, decision: GateDecisionPayload): Promise<void>;
  cancel(reason: string): Promise<void>;
}

export interface AgentRuntimeAdapter {
  readonly id: string;        // 'pi-durable' | 'acp:<slug>' | 'remote:<node_id>'
  readonly kind: "pi-durable" | "acp" | "remote-node";
  readonly capabilities: RuntimeCapabilities;
  healthCheck(): Promise<{ ok: boolean; version?: string; detail?: string }>;
  startRun(spec: CompiledRunSpec): Promise<AgentRunHandle>;
  close(): Promise<void>;
}
```

#### 三条执行路径的分工与对齐策略

1. **默认内置：`PiDurableAdapter`（VPS / 本机零外部依赖，开箱即用）**
   - 封装现有 `@earendil-works/pi-durable` + `bun:sqlite` 持久化存储。
   - **原生优势**：随 `pipa server` 在 VPS 24x7 常驻、崩溃自动续跑、Action Gate 挂起时原生释放内存经 `signal` 精确唤醒、原生执行 PiPa 工具与 `McpClientManager` 代理的外部 MCP 工具、精准 Token 与费用统计。
   - **适用范围**：全局总管家 `concierge` 以及绝大多数个人知识整理、研究、写作、巡检、周期汇报角色。

2. **协议预留：`AcpRuntimeAdapter`（打通 Claude Code / Codex / OpenCode / Gemini CLI 等外部 CLI）**
   - 遵循 **ACP（Agent Client Protocol）** 标准会话生命周期：`initialize` → `session/new`（注入 `mcpServers` + `cwd`）→ `session/prompt` → 消费 `session/update` 通知归一化为 `RuntimeEvent` → 超时或人工中止时发送 `session/cancel`。
   - 通过 **PiPa MCP Bridge** 守住代码红线：
     - 每次 `startRun` 前，`RuntimeRunner` 先在 SQLite 落盘 `task_runs(status='running')`，并签发一枚**仅限本次 `runId` 有效、绑定角色权限的短令牌**，指向受控 MCP Bridge。
     - 外部 ACP CLI 通过该受控 MCP Server 调用 `bb_read` / `bb_write` / `bb_search` / `submit_artifact` / `request_gate`；Bridge 服务端硬执行防删、禁标 `done`、只读前缀拦截、活简报手改优先。
     - 无论外部 CLI 正常结束、异常退出还是被 `cancel`，`RuntimeRunner` 在外层统一回收最终文本、产物引用与用量并写入 `task_runs.finishRun()`，**外部 CLI 无需也不可能绕过强制留档**。
   - **Action Gate 降级语义**：ACP CLI 若不支持持久进程休眠，MCP `request_gate` 优先短时挂起等待人确认；超长等待时记录待决 `ActionGate` 并正常暂停本轮，人批准后由 `Outbox` 触发一次新的 `task_run` 续跑（复用 `resumeSessionId` 或携带已验证的 `verifiedPayload`）。
   - **非 ACP 协议 CLI 扩展**：外部非原生 ACP 的 CLI 可通过独立薄包装（ACP shim）接入，PiPa 内核保持仅维护 `pi-durable` + 标准 `acp` 两条干净通道，避免为每个厂商 CLI 维护易碎的 stdout 解析器。

3. **可选轻分布式扩展：`RemoteNodeAdapter` + 远端 `pipa runner` 守护进程**
   - **设计目标**：让 `pipa server` 安心跑在 24x7 VPS 上，同时允许需要访问本机代码仓库、本机 ACP CLI 或本机私有 MCP 的角色，透明路由到你电脑/内网机器上的 `pipa runner`。
   - **极简连接模型**：远端 `pipa runner` **只发起单向出站加密 WebSocket（WSS）长连接**到 VPS（`/ws/runner`），通过配对 `node_token` 鉴权并定时上报心跳与能力清单（支持的 `acp:*` CLI、本机 MCP、允许目录别名）；远端机无需公网 IP、无需开放任何入站端口。
   - **MCP 隧道复用**：`pipa runner` 在本机启动一个极薄的 stdio MCP 代理给本机 ACP CLI，把工具调用复用到同一条加密 WS 隧道回传给 VPS 的 `PiPa MCP Bridge`，远端节点永不直接接触主 SQLite 数据库。
   - **离线诚实处理（绝不悄悄丢任务）**：
     - 跑在 VPS 上的角色（总管家、定时巡检、调研写作、周期汇报）与远端节点完全解耦，24x7 正常执行；
     - 指向离线远端节点的任务自动置为 `waiting`（注明等待目标节点上线），并在 `Now` / IM 提醒；一旦 `pipa runner` 重连上线，VPS 经 `Outbox` 自动触发补跑（或由人改派回 VPS / 取消）。
   - **双侧权限边界**：远端节点由本机 `runner.yaml` 声明允许启动的 CLI、允许的工作目录白名单与环境变量白名单；VPS 控制面即使下发越界路径，也会被 `pipa runner` 本地直接拒绝。

---

### 3.4 轻量任务管理与零仪式交接

PiPa 的任务管理定位为 **「让总管家有抓手、让人一眼看清进展、让汇报引擎有不可变台账」**，而不是团队项目管理工具。

#### 极简 5+1 任务状态流（无自定义状态机）

```mermaid
stateDiagram-v2
    [*] --> todo: 总管家 / 人 / 定时日程创建
    todo --> doing: 派发角色启动 TaskRun
    doing --> waiting: 需人补充信息或等待 Action Gate
    waiting --> doing: 人回复 / 批准后继续
    doing --> in_review: Worker 执行结束（自动落盘 TaskRun）
    in_review --> doing: 人退回补充 / 换角色重跑（新增 TaskRun）
    in_review --> done: 仅允许人类点击确认
    todo --> cancelled
    doing --> cancelled
    waiting --> cancelled
    in_review --> cancelled
```

#### 零仪式交接规则

- **无复杂工单流转**：没有多级子任务、没有阻塞依赖图、没有 Squad 分配规则、没有 `@mention` 链式触发。
- **交接即三要素**：一次派发或退回只传递 3 样东西——**任务说明（`request_text`）+ 关联交付文档（`doc_uri`）+ 轻量人工备注/划词批注（`note` / `doc_comments`）**；同一任务重跑或换角色执行时，自动带上上一次 `task_run` 的摘要与交付文档引用。
- **留档与去重铁律不变**：无论重跑多少次、换过几个角色，每次执行都完整追加 `task_runs`；进入周期汇报时仍按 `task_id` 去重仅计 1 次成果，并按 `outcome_at` 实际发生日归期。

---

## 4. 核心领域模型与 10 组 SQLite 表（单文件 WAL，VPS 唯一真相源）

在 v3.0 既有 8 组表基础上，以**增量平滑迁移**方式新增第 9 组 Agent 配置表与第 10 组轻量节点注册表，并对 `tasks` / `task_runs` 做极简字段补全：

| 组 | 表名 | 职责与演进点 |
|---|---|---|
| 1 | `projects` | 一级知识与口径容器（`charter_uri` 人手改优先 + `goal_revision` + 兜底常青项目 `personal-ops`） |
| 2 | `tasks` & `task_runs` | 轻量任务卡 + L1 不可变执行账本；**新增** `tasks.role_id`、`tasks.note`（轻量备注/退回意见），状态收敛为 `todo / doing / waiting / in_review / done / cancelled`（兼容映射旧 `open/running`）；**新增** `task_runs.role_id`、`task_runs.runtime_id`、`task_runs.node_id`（`'server'` 或远端节点 ID）、`task_runs.session_id` |
| 3 | `bb_entries` / `bb_revisions` / `doc_comments` / `bb_fts` / `bb_backlinks` | 纯 Markdown 文档库 + SHA-256 不可变版本 + 划词锚定审阅 + FTS5/LIKE 中文混合召回 |
| 4 | `report_cadences` & `reports` | 用户可配置级联汇报周期（默认 `双周包 → 季报 → 年报`）、0-Token 漏档核对、SQL 物理限定只消费已锁版快照 |
| 5 | `review_rules` | `global` / `project:<id>` 两级口径库，重复纠偏升格提议，批准后强制注入总管家、角色运行与汇报生成 |
| 6 | `schedules` / `outbox` / `client_mutations` | 冷启动自动武装日程（可绑定指定 `role_id`）、事务级持久化 Outbox 补送（含节点重连自动补跑）、全写 RPC 持久化幂等 |
| 7 | `action_gates` & `execution_receipts` | `goal_revision + payload_hash + snapshot_hash` 防篡改并发互斥审批 + 三段式外部回执（未知结果自动重发 0 次 + 迟到回执收敛） |
| 8 | `events` / `subscriptions` / `im_channels` / `llm_providers` | 领域事件流、跨项目防环订阅、多 IM 双向通道（新增入站消息路由至全局 Concierge）与加密模型配置 |
| **9（新增）** | **`agent_roles` / `skills` / `mcp_servers`** | **用户自定义角色（名称/Prompt/工具/模型/Runtime/`execution_target`/策略）、可复用技能库（渐进式披露）、加密 MCP 服务注册表，支持 YAML/Markdown 开源包导入导出** |
| **10（新增）** | **`runner_nodes`** | **可选远端 `pipa runner` 节点注册表（`id`, `name`, `token_hash`, `capabilities_json`, `status`, `last_heartbeat_at`, `revoked_at`），纯 VPS / 单机模式下保持为空表，零额外开销** |

---

## 5. 轻量化 Web 工作台信息架构（全局总管家 + 4 克制视图）

保留 Document-First 基因，同时补齐 v3.0 缺失的**全局总管家入口**、**轻量任务视角**与**角色配置台**：

1. **全局总管家入口（Concierge · 顶栏常驻呼出 / 快捷对话抽屉 + IM 双向同步）**：
   - 在任何页面可一键唤起，或切到对话主面板随口交代事务；实时流式展示工具调用、角色派发卡片与交付文档直达链接。
2. **今日待决（Now）**：
   - 只放需要人拍板的事：待审周期汇报、Action Gate 审批卡、口径提议卡、漏档告警、`unknown_halt` 待核实回执、以及处于 `waiting / in_review` 等你确认的任务。
3. **轻量任务（Tasks）**：
   - 列表 / 极简 4 列视图（`待办 / 执行中 / 待审 / 已完成`），按 Project 或 Role 筛选；点击打开轻量侧栏查看需求、历次 `task_runs`、交付文档链接、留一句退回意见换角色重跑或一键点 `Done`。
4. **知识与汇报（Docs）**：
   - 保持现有全部能力：左侧目录树（全局口径 / 项目活简报与资料 / 按 `report_cadences` 动态分组的周期汇报 + 中文混合搜索）、中间 TipTap 块编辑与划词批注、右侧来源 `task_runs` 证据反查、不可变版本 Diff 回滚与一键锁版。
5. **配置工作台（Studio）**：
   - 收口四个轻量页签：**角色与能力（Roles / Skills / MCP / Runtime 状态）**、**项目与定时日程**、**级联汇报周期**、**模型 / IM 通道 / 一键数据导出**。

---

## 6. 分阶段演进路线（从当前 `3.0.0-alpha.0` 平滑升级）

每期保持现有 32 项 v3 回归测试持续绿灯、向后兼容单文件 SQLite：

- **Stage A：Runtime SPI 解耦 + 角色/Skill/MCP 底座**
  - 在 `src/runtime/` 抽出 `AgentRuntimeAdapter` SPI、`RuntimeRegistry`、`RoleCompiler`、`RuntimeRunner`（外层强制留档与红线守卫），将现有 `PipaFocusRuntime` 收口为默认 `PiDurableAdapter`，同时落盘 `AcpRuntimeAdapter` 接口契约与 `McpClientManager`。
  - 新增第 9 组表（`agent_roles` / `skills` / `mcp_servers`）、默认 4 角色播种、CRUD RPC 及 YAML/Markdown 角色包导入导出。
  - 验收：自定义角色（改名/Prompt/挂 Skill/挂本地 Mock MCP/限工具）能经 `PiDurableAdapter` 跑通并严格受物理红线约束。
- **Stage B：全局单总管家 Concierge + 轻量任务流 + Web 升级**
  - `PipaLocalOrchestrator` 收敛为「1 全局 `concierge` + 按需 `worker` 派发」，定时日程支持直接指定 `role_id` 或唤醒总管家；打通飞书/钉钉/Telegram 双向入站消息至全局总管家。
  - 扩展 `tasks` 轻量字段与状态流 RPC，Web 工作台补齐全局总管家入口、`Tasks` 轻量视图与 `Studio · Agents` 角色/Skill/MCP 配置界面。
  - 验收：从总管家一句话下单 → 自动归类项目选角执行 → `in_review` 退回换角重跑 → 人工 `done` → 滚入双周包按 `task_id` 去重计 1 次成果全链路打通。
- **Stage C：PiPa MCP Bridge + ACP 适配器 + 可选远端 `pipa runner`**
  - 实现带单次 Run 作用域短令牌的 PiPa MCP Bridge，在服务端硬执行防删、禁标 `done`、活简报手改优先与 Action Gate。
  - 完成 `AcpRuntimeAdapter`（stdio JSON-RPC 2.0 握手、流式事件归一化、超时与取消），配备本地假 ACP Server 离线自动化测试，并完成至少 1 个主流 ACP CLI 的实机端到端验证。
  - 落地 `runner_nodes` 表、`RemoteNodeAdapter` 与轻量 `pipa runner` 守护进程（单向出站 WSS + 本地 `runner.yaml` 白名单 + 离线等待与重连 Outbox 自动补跑）。
- **Stage D：VPS 24x7 持久运维与开源产品化**
  - 提供生产级 VPS 部署资产：Docker Compose + Caddy/Nginx HTTPS 反代模板、Tailscale / Cloudflare Tunnel 接入文档、`systemd` 守护单元、`/healthz` 探针、SIGTERM 优雅停机与 SQLite WAL 定时热备脚本。
  - 完善首次启动引导向导（配置模型 → 选择内置角色包 → 发起第一条对话）、精简开源 README 与社区角色/Skill 模板规范。

---

## 7. VPS 持久运行、安全与数据主权边界

- **VPS 24x7 常驻运行保障**：
  - 支持监听 `127.0.0.1`（配合本机 Caddy/Nginx TLS 反代或 Tailscale / Tunnel）或显式配置绑定地址（需强制开启强密钥鉴权）；提供 `/healthz`（返回 DB/Scheduler/Outbox/在线节点状态）与 SIGTERM 优雅停机（暂停接新单、安全落盘 WAL 与 Outbox 状态）。
  - 内置轻量 SQLite WAL 在线热备（`VACUUM INTO` 或 `sqlite3 .backup` 定时归档到指定备份目录/对象存储），防止 VPS 磁盘故障丢历史。
- **公网/远程接入安全**：
  - 所有 `/rpc`、`/api/*`、`/ws` 强制常量时间鉴权与严格 `Origin` 校验；远端 `pipa runner` 使用独立可吊销 `node_token` 走单向出站 WSS 接入，本机零入站端口暴露；静态产物防目录穿越与符号链接逃逸。
- **密钥与执行器隔离**：
  - MCP 环境变量与 LLM / IM 密钥均经 `PIPA_MASTER_SECRET` 加密落盘，绝不进入日志、审计或开源导出包，也不向远端 `pipa runner` 下发主控密钥。
  - VPS 本机或远端节点上的 ACP 外部 CLI 均须由人显式启用并限定允许目录与环境变量白名单，属于显式受信执行器（非 OS 强沙箱，文档明示安全边界）。
- **零平台锁定**：
  - `/api/export` 一键导出全部纯 Markdown 文档树、不可变版本历史、划词评论、任务与 `task_runs`、汇报周期、口径库以及脱敏后的角色/Skill 定义，随时可整体迁移至任意新 VPS 或本地机器。
