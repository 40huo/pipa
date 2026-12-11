# pipa

> **当前分支：`feature/v2`（Pipa v2 架构演进中）**
>
> 在 v2 架构中，Pipa 已升级为 **以项目为第一层、用户级统一黑板（SQLite / Cloudflare D1）为主事实源、`pi-durable` 为持久化执行运行时、NSH + TSX 单代码库覆盖 Web / macOS / iOS / Android** 的个人超级 Agent OS。
>
> **数据与备份职责边界（重要）**：
> - **数据库（`.pipa-v2-data/pipa.sqlite` 或 Cloudflare D1 + R2）**：统一黑板、项目/任务索引、定时日程、Action Gate 审批记录与加密后的模型 API 配置的主事实源；备份与恢复请以数据库目录为准。
> - **Obsidian Vault（经 `pipa-edge` 双向同步）**：人机共读的本地 Markdown 镜像（首次同名冲突与重叠编辑均保留 `.conflict-<ts>.md` 副本，零静默覆盖）；API Key 等凭据**绝不**同步进 Vault。
> - **详细架构与协议**：见 [docs/ARCHITECTURE_V2.md](docs/ARCHITECTURE_V2.md) 与 [docs/SPEC_V2.md](docs/SPEC_V2.md)。
>
> **Pipa v2 快速试用（无需配置 LLM 环境变量，启动后在设置中心填写端点/协议/Key/模型即可热生效）**：
> ```bash
> bun run v2:dev:bun      # 启动单机 Bun Daemon（http://127.0.0.1:7421）
> bun run v2:app:dev      # 启动 NSH 客户端（或 bun run v2:app:web 打开 Web 端）
> bun run v2:edge -- --vault ~/Obsidian/Pipa   # 可选：挂载本地 Obsidian 双向同步与安全反向隧道
> ```
>
> ---
>
> 以下为 v1（主分支兼容保留）说明：
> 本地优先的个人 Agent：Obsidian Vault 作为唯一事实来源，无头 Bun daemon 负责编排与定时唤醒，macOS 原生 App 作为主控台。

**设计原则一句话**：**模型负责判断，代码负责胶水和边界。** 行为规则（晨报、分派、验收、巡检、日报、反思）全部写在 Vault 的 `90-Meta/runbook.md` 中，人机共读；代码只做定时、读写文件、工具守卫、并发与原子写入。

---

## 当前客户端状态

| 入口 | 状态 | 说明 |
|---|---|---|
| **macOS App**（`src/desktop/`） | **主客户端（当前聚焦）** | 基于 NSH `0.8.1` + Rust 原生桥接，经本机 Unix socket 连接无头 daemon，提供对话、待决、任务、日程、规则与审计、角色管理与设置完整工作台。 |
| **无头后台**（`pipa daemon`） | **核心运行时** | 单用户共享后台，持有 Kernel、Scheduler、Router 与 Worker 派工池，独立于界面存活。 |
| **NSH 终端模式**（`dev:desktop:tui`） | 可选实验入口 | 复用 `src/desktop/` 代码与 `platform.idiom === "terminal"` 适配，作为未来可选终端入口保留。 |
| **旧 TUI**（`src/tui/`）与 **Web**（`web/`） | **功能冻结（退役中）** | 仅保留兼容回滚，不新增功能；退役条件见 [docs/web-retirement.md](docs/web-retirement.md)。 |

---

## 快速上手（完成第一个任务）

### 1. 环境准备

- **Bun**：推荐 `1.4.5`（与 CI 一致，最低 `>= 1.3.0`）
- **macOS App 开发**（可选，仅运行桌面端源码时需要）：安装 NSH `0.8.1`

```bash
curl -fsSL https://nsh.dev/install.sh | NSH_VERSION=v0.8.1 sh
```

克隆仓库并安装依赖：

```bash
git clone https://github.com/40huo/pipa.git
cd pipa
bun install
```

如果仅通过 npm CLI 使用无头后台或体检工具，也可直接安装：

```bash
bun add -g @pipaio/pipa
```

### 2. 初始化 Vault

将新目录初始化为 pipa Vault（也可以直接传入已有的 Obsidian Vault，不会覆盖已有笔记）：

```bash
bun src/cli.ts init ~/my-pipa-vault
# 或全局安装后：
pipa init ~/my-pipa-vault
```

### 3. 配置模型凭证

> 注：macOS App 内置的首次模型登录引导仍在开发中，当前首次使用需提前准备好模型凭证。

pipa 的凭证加载遵循严格分层：

1. 优先读写 `<VAULT>/.pipa/pi-agent/auth.json`
2. 未命中时，**严格只读**回退读取 `~/.pi/agent/auth.json` 与 `~/.pi/agent/models.json`（对 `~/.pi/agent/` 零写入）

可使用已配置的 `~/.pi/agent/auth.json`，或将凭证文件放入 `<VAULT>/.pipa/pi-agent/auth.json`（权限建议 `0600`）。

### 4. 启动控制室

- **macOS App（推荐）**：

```bash
bun run dev:desktop
```

App 启动后会自动连接或拉起同一用户的无头 daemon；首次打开时在引导页选择上面初始化的 Vault 目录即可进入工作台。

- **单独运行无头后台**：

```bash
bun src/cli.ts daemon --vault ~/my-pipa-vault
```

- **兼容终端入口（冻结）**：

```bash
bun tui ~/my-pipa-vault
```

### 5. 跑通第一个任务并查看产物

1. 在 App 的「对话」页直接给 Router 发消息（例如让它创建一个调研/整理任务），或在「任务」页点击新建任务。
2. 如需确认信息，待决问题会出现在「待决」页，选择或回复后任务自动续跑。
3. Worker 产出的文件直接落在 `<VAULT>/50-Tasks/artifacts/<任务ID>/`，可在任务详情内只读预览或导出到本地。
4. Worker 完成后，Router 会验收产物并流转状态；所有任务状态和日记都以 Markdown 写在 Vault 里，可随时用 Obsidian 打开。

### 6. 停止后台

- **macOS App**：通过菜单栏图标或「设置」页点击「停止后台」（关闭窗口或 `Cmd+Q` 退出 App 不会停止后台日程与会话）。
- **兼容 TUI**：输入 `/shutdown` 停止后台（`/quit` 或关闭终端仅断开连接，后台继续运行）。
- **前台启动的 `pipa daemon`**：直接按 `Ctrl+C`。

---

## 健康体检：`pipa doctor`

排查后台连接、锁占用、配置权限、积压 outbox、孤儿待决或毒会话行时，可运行只读体检命令：

```bash
bun src/cli.ts doctor [vaultPath]
bun src/cli.ts doctor [vaultPath] --json
```

`pipa doctor` **严格只读**，不会创建或修改任何文件，也不会输出密钥、完整 Webhook URL 或笔记正文。检查项包括：

- pipa / Bun / pi SDK / NDJSON 协议版本
- 运行目录权限（`0700`）、`daemon.json` 与只读 socket `hello` 协议兼容探测
- `daemon.lock` 与 `vault.lock` 的持有 PID 存活状态
- Vault 发现来源、`90-Meta/pipa.yaml` 校验、`.pipa/local.json` 权限（`0600`）
- `.pipa/outbox/` 未确认终态、临时残留与损坏文件
- `state.json` 中的待决提问（含超时/孤儿检查）与活跃派工状态
- Router 会话 JSONL 损坏行扫描

---

## Vault 目录结构

```text
<VAULT>/
├── 00-Inbox/                 # 人的未整理输入（agent 不写）
├── 10-Projects/              # 人为主体，agent 按授权只读
├── 20-Areas/
├── 30-Knowledge/
├── 40-Journal/               # 日记、晨报与日报
├── 50-Tasks/
│   ├── T-YYYYMMDD-01.md      # 候选与任务统一为同一份笔记，靠 frontmatter.status 区分
│   └── artifacts/<TASK_ID>/  # Worker 产物目录
├── 60-Archive/               # 超期已完成/已取消任务的归档目录
├── 90-Meta/                  # 【可跨设备同步】非敏感配置与行为规则
│   ├── pipa.yaml             # 并发数、轮换阈值、只读目录等非敏感配置
│   ├── runbook.md            # Router 行为规则（人机共读，只有人可修改）
│   ├── memory.md             # 长期事实（Router 只读，只有人可应用更新）
│   ├── schedules.yaml        # 定时与闲时日程
│   ├── roles/                # router.md、base.md 与自定义 Worker 角色
│   ├── prompts/              # 自定义 /pipa:* 提示模板
│   └── proposals/            # Router 提交的规则/记忆修改提案
└── .pipa/                    # 【本机私有目录】自动写入 .gitignore，网盘同步请排除
    ├── local.json            # (0600) 本机安全边界：trustedRoles、token、Webhook
    ├── state.json            # 内核运行态、日程锚点、待决项
    ├── outbox/               # 崩溃安全的 Worker 终态待确认队列
    ├── sessions/             # Router / Worker JSONL 会话
    ├── audit/                # 按月分文件的脱敏审计日志
    └── pi-agent/             # 本 Vault 隔离的 pi 凭证与模型缓存
```

---

## 常用开发命令

| 命令 | 用途 |
|---|---|
| `bun check` | 根工程 `tsc --noEmit` + Web 前端 typecheck |
| `bun test` | 运行服务端与核心不变量测试（不碰真实网络、真实 key 与用户目录） |
| `bun run dev:desktop` | 启动 macOS 原生 App（NSH 开发模式） |
| `bun run check:desktop` | NSH 与桌面 TS/TSX 类型检查 |
| `bun run test:desktop` | Rust、桌面客户端状态与无头 UI 测试 |
| `bun run test:desktop:tui` | NSH 真实终端宿主适配与对话框回退测试 |
| `bun run test:desktop:smoke` | macOS AppKit + 真实 daemon 端到端冒烟测试（临时 Vault + 假模型） |
| `bun run dev:desktop:tui` | 以 NSH 终端模式运行桌面壳 |
| `bun run build` | 构建 `web-dist/` 与 `dist/cli.js` |

---

## 版本号说明（双轨制）

本仓库采用**双轨版本号**，两者含义独立：

- **npm 包版本**（`package.json` 中的 `0.1.x`）：面向 `@pipaio/pipa` CLI 与分发产物的发布版本（例如 Git tag `v0.1.5`）。
- **架构演进版本**（`ARCHITECTURE.md` 与 `CHANGELOG.md` 中的 `v0.6.x`）：记录内核、协议、守卫与桌面端架构演进的细粒度里程碑。

---

## 延伸阅读

- [ARCHITECTURE.md](ARCHITECTURE.md) — 完整架构设计、七工具面、守卫不变量与协议细节
- [CHANGELOG.md](CHANGELOG.md) — 按架构演进版本记录的变更历史
- [AGENTS.md](AGENTS.md) — 修改本仓库必须遵守的硬约束与代码惯例
- [docs/web-retirement.md](docs/web-retirement.md) — Web 与旧 TUI 退役验收清单与 macOS App 发布差距
