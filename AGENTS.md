# AGENTS.md

给任何修改本仓库的人——人与 AI coding agent 通用。

> 设计与原理读 [ARCHITECTURE.md](ARCHITECTURE.md)；本文件只写改代码必须守的规矩。两者冲突时，以本文件为准。
> 行为规则（晨报 / 分派 / 验收 / 巡检 / 日报）不在代码里，在 vault 的 `90-Meta/runbook.md`；首次落盘的模板在 `template/meta/`。agent 的指令以本文件为唯一来源，不另写 CLAUDE.md。

## 命令

| 命令 | 用途 |
|---|---|
| `bun dev` | 开发运行（`--hot`）；前端另开 `bun run dev:web`（HMR，`/api` 代理到 7420） |
| `bun start` | 生产方式启动（Hono 托管 `web-dist/` 静态产物，单进程） |
| `bun tui` | 连接或拉起本机无头 daemon，进入 Unix socket TUI 控制室 |
| `bun src/cli.ts doctor [vault] [--json]` | 只读体检：检查版本/协议兼容、锁、配置权限、outbox、孤儿待决与毒会话 |
| `bun check` | `tsc --noEmit` + 前端 typecheck |
| `bun test` | 跑 `tests/`；不碰真实网络、key 与用户目录 |
| `bun run check:desktop` / `bun run test:desktop` | NSH 与桌面 TS/TSX 类型检查 / Rust、客户端状态与无头 UI 测试 |
| `bun run dev:desktop:tui` / `bun run test:desktop:tui` | NSH 终端模式运行 / 真实终端宿主适配与对话框路径回退测试（未来可选终端入口） |
| `bun run test:desktop:smoke` | macOS AppKit + 真实 daemon 冒烟测试；仅临时 Vault 与假模型 |
| `bun run build:web` | Vite 构建前端到 `web-dist/` |
| `bun run build:cli` | 打包 CLI 产物到 `dist/cli.js`（外部依赖保留在 `node_modules`） |
| `bun run build` | 一并构建 `web-dist/` 与 `dist/cli.js` 供 npm 发布 |

## 硬约束

不经人的明确同意不得违反。动手前先读这一节。

1. **模型判断，代码胶水。** `src/` 里不允许出现需要理解内容的逻辑（排序、筛选、验收、值不值得做、问什么）；代码只做不看内容也能做的事：计时、读写文件、起会话、计数、校验取值合法、原子写入。判断规则写进 runbook，不写进代码。
2. **pi 只从 `src/host.ts` 单文件接触。** `@earendil-works/pi-*` 锁精确版本（当前 1.6.1），import 与 `import.meta.resolve` 只许出现在 `src/host.ts`（`SessionManager`、`AgentSession`、`ToolDefinition`、`piVersion` 均经 `host.ts` 转出）。升级 pi 时只允许 `host.ts` 坏。
3. **v3.9 工作流与代码工具清单（SQLite 分支）**。总管家和项目主管经 `createPipaTools()` 增加 `inbox_add_item`、`inbox_save_plan`、`create_wakeup`、`list_wakeups`、`cancel_wakeup`。仅主 Agent 可用 `manage_task.approve_subtask` / `complete_subtask` 验收已交付、无阻塞且无需人工终审的子任务。顶层任务仍由人确认。定时采集轮次额外允许绑定本源的 `inbox_add_item`，普通 Worker 无新增工作流能力。Worker 依项目与角色生效权限可用 `repo_list`、`repo_read`、`repo_search`，仅隔离工作树可写时可用 `repo_write`、`repo_edit`。项目主管仅在本项目对话且本机仓库就绪时获得上述三个只读工具，禁止写代码或执行 Shell。代码工具不得接触 Git 元数据和控制面数据。工具校验必须覆盖真实调用路径。
   **旧版 Vault 分支**。**模型的全部自定义能力是七个工具，唯一出口是 `makeTools()`。** Router 恒带七个（`create_task`、`set_task`、`dispatch`、`schedule`、`status`、`ask`、`notify`）；Worker 只有 `set_task` / `ask` / `notify`，且 `set_task` 钉死在自己的任务上（`opts.taskId`）并收窄为 `status` / `tags`。给模型加任何新能力，必须先改这份清单并补用例。
4. **任务 frontmatter 只能经 `create_task` / `set_task` 改；日程变更只能经 `schedule` 校验落盘；守卫必须在真实工具路径生效。** Router 无命令、MCP、skills；默认 Worker 同样无命令，只读自己的任务、产物和本机授权目录。Worker 只能通过文件工具写自己的任务正文和产物，且默认禁止写 `done`（除非本任务、父任务或角色由人显式授权）。能力文件、runbook、memory 只有人能应用更改。显式授权的宿主命令仍受 `DENY` 约束，但这只是纵深防御，绝不是沙箱。
5. **vault 是事实。** 任务状态每次从文件读，不另存任务账本；派工与筛选仅保存预期修订用于冲突判断。`state.json` 只放内核运行事实；`<VAULT>/.pipa/outbox/` 保存未确认的 Worker 终态，Router 成功处理后才删。
6. **写入原子、局部。** frontmatter 局部更新走 `writeMeta`，落盘走 `atomicWrite`（临时文件 + rename）；不许整文件重写任务正文。正文追加走 `appendUnderHeading`。
7. **本地边界。** 服务只绑回环；每个 `/api` 请求过 token + Host/Origin 校验；产物与静态文件校验真实目标、禁止符号链接，产物仅以附件下载。
8. **密钥与机器本地信息不进 vault、不进 state.json、不进日志**；日志不含笔记正文与完整 prompt。
9. **时间一律走 `src/clock.ts` 的本地墙钟**，无时区后缀；内核发出的唤醒消息默认带时间戳头，人发的消息不带。
10. **测试三不：** 不碰真实网络、真实 key、真实的 `~/.pi` 与用户 vault。用临时目录与注入的假实现。
11. **新依赖要有理由。** 服务端运行时依赖保持同源精简：pi 族（`pi-ai` / `pi-coding-agent` / `pi-tui` 均锁定同版本且仅由 `host.ts` 引入）、hono、croner、typebox；Bun 自带能力（YAML / test / serve / which / 写文件）优先。新增依赖在 commit 信息里说明为什么非加不可。

## 代码惯例

- TypeScript strict、ESM、Bun 运行时；import 带 `.ts` 后缀。
- 注释解释为什么，不解释做什么；中文。
- 面向人和模型的错误消息用中文、直接可读（工具结果会原样回到模型）；不许静默吞错，要忽略就写注释说明为什么安全。
- 会阻塞的长操作照 `tools.ts` 里 `ask` 的写法：接 `signal`，被中止时必须返回。
- 业务代码不读 `process.env`、不建模块级全局服务；配置走 `config.ts`，依赖从入口注入。

## 改这些文件时

| 动了 | 必须同时 |
|---|---|
| `guard.ts` 的 `runGuard` / `DENY` | 对照下方不变量逐条自查；任何一条拦截行为的变化都记进 ARCHITECTURE.md §12 |
| `tools.ts` | 工具参数 schema 是模型看到的契约，改了要同步 runbook；工具面用例保持通过 |
| `roles.ts` | 跑 `tests/roles.test.ts`；「工具只能收窄」不变 |
| `vault.ts` 的 `writeMeta` / `atomicWrite` | 跑 `tests/vault.test.ts`；「正文不动」必须保持 |
| `audit.ts` | 跑 `tests/audit.test.ts`；「脱敏矩阵逐条钉住」「写不进去不挡正事」「不进正文与绝对路径」必须保持 |
| `web/server.ts` | token / Host / Origin / 路径越界用例保持通过 |
| pi 版本 | 只动 `package.json` 与 `host.ts`；跑完整 `bun test` + 手测对话页 |

## 目录速览

| 文件 | 职责 |
|---|---|
| `src/cli.ts` | CLI 入口：解析参数，分发 TUI / daemon / doctor / Web / init |
| `src/doctor.ts` | 只读健康体检：版本/协议兼容、锁、配置权限、outbox、待决、毒会话 |
| `src/daemon/` | 本机后台服务、NDJSON 协议、客户端、启动与 OS 锁 |
| `src/contract.ts` | 人类客户端共享纯数据契约，不依赖宿主运行时；桌面不另写 DTO |
| `src/desktop/` | NSH macOS App 与 Rust 原生桥接 |
| `src/boot.ts` | 无头启动：加载 Vault 双层配置、Store、Audit、Kernel 与 Scheduler |
| `src/main.ts` | `bun start`/`bun dev` Web 兼容入口 |
| `src/logger.ts` | TUI 模式下接管 `console.*` 脱敏并重定向到 `.pipa/pipa.log` |
| `src/config.ts` | Vault 双层配置（`90-Meta/pipa.yaml` + `.pipa/local.json`）、寻址与迁移 |
| `src/state.ts` | `<VAULT>/.pipa/state.json` 原子读写 |
| `src/outbox.ts` | Worker 终态汇报的落盘与补送（崩溃安全的投递） |
| `src/audit.ts` | 追加式审计日志：按月分文件、脱敏、人的改动的归因 |
| `src/bus.ts` | 内核事件 → SSE / TUI |
| `src/clock.ts` | 本地墙钟与时间戳 |
| `src/vault.ts` | frontmatter 解析、局部原子写入、目录监听 |
| `src/roles.ts` | 角色读取与继承编译（工具只能收窄） |
| `src/host.ts` | pi SDK 与 pi-tui 的唯一引入点：LayeredCredentialStore、ModelRuntime、建会话、原语转出 |
| `src/tui/` | 基于 `pi-tui` 的 Unix socket TUI 兼容客户端（功能冻结，纳入退役计划） |
| `src/tools.ts` | 七个工具，模型看到的全部自定义能力 |
| `src/guard.ts` | 纯守卫规则、`DENY`、frontmatter 校验与 Router/Worker 工具收窄 |
| `src/transcript.ts` | 会话消息转录与用量投影 |
| `src/decisions.ts` | 非阻塞问人、triage 冲突校验、墙钟到期与重启恢复 |
| `src/proposals.ts` | `90-Meta/proposals/` 审阅归档与 `runbook.md`/`memory.md` 原子写入 |
| `src/notify.ts` | 可选外部 Webhook 推送通道与测试发送 |
| `src/kernel.ts` | 编排：Router 生命周期/轮换、派工池、恢复与阻塞解除 |
| `src/kernel/` | 内核内部模块：`task-graph`、`guard-audit`、`session-events`、`outbox-delivery` |
| `src/scheduler.ts` | 墙钟调度、起止边界、补跑、闲时闸门 |
| `src/web/server.ts` | Hono：接口、SSE、静态托管、令牌 |
| `src/web/contract.ts` | Web 兼容转出共享契约（Web 功能冻结） |
| `template/meta/` | 首次启动落盘的 vault 骨架：runbook、角色、日程 |
| `web/` | 前端独立包（TanStack Start SPA + UIArc 组件体系） |
| `tests/` | bun test；守卫矩阵与各不变量的落点 |

## 交付前自检

- `bun check`、`bun test` 通过。
- 动过行为 → ARCHITECTURE.md 同步当前事实与顶部版本，CHANGELOG.md 记录变更。
- 动过硬约束相关的代码 → 对照「硬约束」逐条自查；守卫行为有变化 → 在不变量用例里如实增改，不许为了让测试通过而放宽断言。
