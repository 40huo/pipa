# 变更历史

> 架构演进版本独立于 npm 包版本，历史记录中的路径和章节编号以当时为准。

## v3.9-3 前端权限体验升级（ALNI-79）

- `RoleEditor` 重构为四维正交能力档位选择器（代码工作区 / 命令行执行 / 外部世界访问 / 黑板文档），联动生效工具摘要并移除 `allowShell` 与 `sandbox_exec` 双重手动开关；单工具白名单覆盖与 `allowedWorkdirs` 收敛进默认折叠的高级权限配置面板且完整保留。Studio 角色卡片展示 `developer`（研发工程师）等内置角色与能力档位徽标。
- 项目新建弹窗与详情页新增「项目安全模式」（标准研发 / 只读保护 / 严格审批）切换，并在项目仓库卡片下方直接消费后端 `permissionSummary` 渲染生效权限矩阵（项目主管与各启用 Worker 角色），变更后即时刷新；Studio 修改角色后同步失效项目详情缓存。
- `AgentTraceTimeline` 将 `repo_list`/`repo_read`/`repo_search` 显式纳入只读折叠归并，并对 `repo_write`/`repo_edit` 突出相对文件路径与状态摘要、隐藏紧凑行中的大段正文参数，保持 Hooks 顺序稳定。

## v3.9-2 项目工作区授权与命令分级（ALNI-78）

- 绑定本机仓库后，主管可只读查阅代码，派工可省略工作目录。只读 Worker 共享主检出，不占写租约。研发角色在独立工作树内读写、构建和测试。
- `projects.detail` 增加实时 `permissionSummary`。严格模式要求人工派工和审批本地写命令。切换模式或仓库后，旧审批无法继续执行。
- 项目命令强制使用 macOS `sandbox-exec` 或 Linux `bwrap`，不可用时拒绝执行。标准模式减少常规本地脚本的审批，保留高风险拦截。

## v3.9-1 角色权限与仓库文件工具（ALNI-80）

- 项目支持标准、只读保护和严格审批三种模式。代码工作区、命令、外部访问与黑板权限分别配置，兼容旧开关和目录别名。
- 新增研发工程师 `developer`。旧库只升级仍保持默认配置的调研、巡检和写作角色，保留人工定制、删除和同名角色。
- 本机 Worker 可按权限列目录、读代码和检索。写文件与精确替换限于独立工作树，长输出自动归档。默认沙箱位于控制面目录内时，新代码工作树使用同级 `<PIPA_DATA_DIR>-worktrees`，部署时请预留可写的持久化目录。

## v3.8 P1-3b 研发任务回退与人工确认（ALNI-71）

- 任务详情支持二次确认「回退改动」。仅已鉴权的人可重置本机隔离分支，排队作业、活跃租约、未对账断连或工作树归属异常会阻止回退。保留原提交的本地引用与执行历史。未提交改动和普通未跟踪文件会被清除。
- 建单、添加子任务和详情页支持设置自主度。父任务或子任务选择人工确认后，阶段解锁仍需人工派发和验收。
- 同基线的相同预设检查连续两次以相同退出码失败，自动暂停、提醒主管并显示两次失败摘要。人核对前提后可允许重试，也可以换角色或补充指令重新派发。

## v3.6 对话图片粘贴、拖拽与附件上传（ALNI-59）

- 守护进程显式注入 `FsBlobStore(join(dataDir, "blobs"))`，并加固原子写入（临时文件 + rename）与目录穿越/符号链接校验；SQLite 新增 `chat_attachments` 表、不可变触发器与 `concierge_messages.attachments_json` 幂等迁移，发送时同步记录 `origin_messages.attachment_refs_json`。
- 新增 `POST /api/attachments`、`GET /api/attachments/:id` 与 `DELETE /api/attachments/:id` 受控 HTTP 端点（Bearer + Host/Origin 同源校验、`X-Content-Type-Options: nosniff`、`Cache-Control: private, max-age=3600`）：按文件头魔数与 UTF-8 识别真实 MIME，仅白名单栅格图片（PNG/JPEG/WebP/GIF）支持 `?inline=1` 预览，SVG/HTML 等一律强制 `attachment` 下载防 XSS；已绑定历史消息的附件禁删（`409`），未发送草稿超 24 小时自动清理。
- `PipaFocusRuntime` 与 `chat.send` / `concierge.send` / `projects.send` 支持 `attachmentIds`、纯附件发送（空正文）与 `steer`，严检线程/项目隔离与防重复绑定；栅格图片作为原生 `ImageContent` 入模（附最长边 ≤ 1920px、≤ 1.5 MiB 与视觉能力校验，不静默丢图）；文本类附件自动归档只读副本至 `bb://scratch/uploads/`（≤ 16 KiB 带边界标记内联，超限仅附 URI）；二进制附件附结构化元信息。
- 前端对话输入区（覆盖全局总管家与项目独立对话）支持粘贴截图自动命名、点击上传、拖拽悬停上传、56×56 缩略图与文件预览条、失败重试保留已传 `attachmentIds` 与纯附件发送；消息气泡支持图片网格与 Lightbox 原图预览/下载，以及非图片文件卡片下载与 Docs 一键打开。

## v3.6 项目本地仓库配置（ALNI-57）

- 新建项目和项目概览都可只填 Git 目录或 `workdirs` 别名。检测可回填仓库标识与基线分支，展示 HEAD、可用节点或失败原因。项目列表与卡片显示仓库徽标。
- 修复未填仓库标识时保存会误解绑并提示成功的问题。保存会重新校验本机目录并去除远端地址中的凭据。空配置不能覆盖原绑定，解绑需点击「清除绑定」。

## v3.6 按提交验收（ALNI-54）

- CI 覆盖 `main` 和 `feature/v3`，移除已退役的桌面作业与旧测试路径。发布前显式执行 `bun run verify:publish`，依次完成类型检查、Web 构建和全量测试。
- 创建研发任务可选必需检查。工作树干净时自动记录候选提交，人工集成后可用 `tasks.deliver` 登记新版本。任务详情展示基线、差异、PR、回退点和逐项证据，可按 Run 追溯日志、取消或重测。
- 主管验收、人工完成与通用更新共用门禁，检查必须属于当前交付且 SHA 一致、状态成功、退出码为 0。取消必需检查任务后仍保留阶段和手动阻塞，重开须重新通过。未声明检查的任务保留原验收方式。
- 新增离线自举演练，覆盖同文件冲突、执行器断连、失败与取消、迟到回执、旧库迁移和阶段进度展示。

## v3.6 独立长程执行（ALNI-53）

- `roles.run` 与 `tasks.rerun` 改为先落库 `queued` 态 `TaskRun` 并脱离 HTTP `AbortSignal` 后台执行，默认立即返回 `runId` 与当前状态（显式 `wait: true` 仍保持等待结果但不绑定请求取消信号）；与单写者租约衔接，排队态在 SQLite 与任务详情中清晰可见。
- 新增 `runner_jobs` 与 `runner_job_logs` 不可变账本及 `DaemonJobExecutor`（支持 `check` / `test` / `build` / `preview` 受限作业），记录 `runId`、`cwd`、`headSha`、命令摘要、退出码、分段流式日志与产物引用；远端 `/ws/runner` 同步支持 `job.start` / `job.cancel` / `job.chunk` / `job.finished`。
- `BunSandboxHost` 新增 `execStreaming` 与 POSIX 独立进程组 `killProcessGroup`（取消与超时完整回收整棵子进程树，ACP transport 同步复用），解除 120s 硬截断限制，支持可配置作业超时与心跳，并通过显式 `allowEnvKeys` 隔离密钥透传。
- 全局 SSE 事件中心 `sse-hub`、前端 `realtime-context` 与 `stream-reconcile` 改为按 `runId` 维护活跃执行流与断线补帧；新增 `task_runs.get` / `task_runs.cancel` 与 `runner.jobs.*` RPC，任务详情页按 `runId` 独立展示日志、作业元信息并支持单独取消排队/运行中 Run。
- 新增 `allocateLoopbackPort` / `prepareIsolatedInstance` 支撑临时数据目录与动态隔离端口预览实例（退出/取消自动清理），`src/web/vite.config.ts` 支持 `PIPA_PROXY_TARGET`、`PIPA_WEB_PORT`、`PIPA_WEB_OUT_DIR` 覆盖，避免与控制面 `7421` / `web-dist` 冲突。

## v3.6 隔离写入（ALNI-52）

- 项目配置与协议新增可选 `repoConfig`（`repoRef`、`localPath`、`defaultBranch`、`defaultBaseSha`、`trustedRunners`、`worktreeRoot`），兼容无仓库非研发项目，存量库幂等迁移。
- 新增 `GitWorktreeManager`：绑定仓库的可写任务从固定 `baseSha` 创建或复用独立 `git worktree` 与 `pipa/task-<id>` 分支，并将 `nodeId`、`repoRef`、`worktreePath`、`branch`、`baseSha`、`ownerRunId` 持久化至 `tasks` 与 `task_runs`。
- 新增 SQLite 持久化单写者租约 `write_leases`（`status` 唯一活跃索引 + 禁删触发器）：`tasks.rerun`、`roles.run`、`task.dispatch` Outbox 与断连补跑统一受同一租约与 FIFO 队列互斥约束。
- 远端节点断连时落盘 `disconnectSnapshot` 并锁定原节点；未显式调用 `tasks.reconcile` 对账前禁止 `any_online_node` 自动或手动换机续写。
- 修复 `sandbox_exec` / `dispatch_task` 工作目录透传与受控工具 `PATH` 发现，增加控制面数据目录 `realpath` 越界隔离，统一 Studio 角色表单为「目录别名」口径。

## v3.5 模型管理与对话稳定性

- 对话输入栏可按供应商切换全局默认模型，已打开的总管家和项目主管线程同步生效。角色指定的模型保持优先。
- 「配置 → 模型与节点」可编辑供应商、拉取和筛选多选模型、保留手填项，并直接切换默认模型。留空 API Key 保留已存凭证。新增只读 RPC `llm.fetchModels`。
- 修复首包前仅收到运行状态时的空白。实时与历史轨迹显示 pi 上游重试次数、时间和错误原文，日志仅记录次数和时间。
- 守护进程启动前独占数据目录，冲突时提示 PID 和端口。支持崩溃恢复、优雅退出释放和开发热重载。

## v3.5 原文展示

- Agent Trace 实时流和历史回放保留原始分片、入参、输出、错误和产物 URI。MCP 回显、运行摘要与外溢全文保留原文，工具预览仍限 4096 字符。
- 收件箱保留线索原文与原始载荷，原文链接和 URL 监听目标保留查询参数与片段。已有历史记录保持原样。网络访问校验、凭证配置加密和无密钥角色包导出规则不变。

## v3.5 后端

- 新增收件箱采集源、独立令牌入站、人工投入、延后与归档。支持定时或手动生成规划、勾选批量转化、按来源开启自动主管派发。
- 任务支持两层父子关系、计算式阶段屏障和手动依赖环检测。主管可验收普通子任务，顶层与人工终审任务保留人工确认。
- 增加任务、子任务、URL 条件和单次、周期唤醒。命中与不可变审计、Outbox 同事务提交，支持到期、取消、手动触发与重启补送。
- 扩展 Now 快照和 WS 增量通知。新增 [v3.5 对接契约](docs/v3.5-protocol.md) 与离线故障回归。

## v3.4 后端

- 项目增加主管、说明、指令与详情聚合。全局和项目均支持多个独立持久对话，旧消息和 `concierge.*` 沿用全局默认线程。项目监听命中后回到原线程。
- 人工创建任务默认通过事务 Outbox 交给主管，支持 `direct_worker` 和 `backlog_only`。派工沿用原意与任务，保持人工验收边界。
- 新库取消默认三级汇报周期。提供三级汇总、周报、日报及自定义单周期预设，保留旧项目标识和用户配置。
- 新增只追加的执行轨迹，覆盖总管家、项目主管与 pi、ACP、远端 Worker。支持脱敏工具详情、思考、用量、错误和外溢内容回查，以及按线程、任务或执行订阅实时流。
- 补齐 SPA 深链接回退、静态路径检查、迁移与回环 WS 测试。前端对接见 [v3.4 协议](docs/v3.4-protocol.md)。

## v3.2 Stage D

- 新增 `GET /healthz` 生产健康探针（汇总 DB WAL、Scheduler、Outbox 与 `orch.nodes.list()` 节点在线/离线/撤销状态，零令牌泄露；异常/停机排水返回 `503`）与 `SIGTERM` / `SIGINT` 优雅停机排水流程（`503 SERVICE_DRAINING` 停接新写单、等待在途任务与 `PRAGMA wal_checkpoint(TRUNCATE)` 刷盘）。
- 新增 SQLite WAL 在线热备模块 `src/bun-daemon/src/backup.ts`、独立服务端 CLI `src/bun-daemon/src/backup-cli.ts`（`bun run backup -- --db --out`，与零 SQLite 依赖的 `pipa runner` CLI 严格隔离，`VACUUM INTO` + `PRAGMA integrity_check` + 防覆盖）与定时轮转脚本 `deploy/scripts/backup.sh`。
- 补齐 VPS 部署模板与文档：`deploy/docker/`（健康检查、优雅停机窗口与可选 Caddy 自动 HTTPS）、`deploy/caddy/Caddyfile`、`deploy/nginx/pipa.conf`（保留 `/ws`、`/ws/runner` 与 `/hooks/*` 且防鉴权头落盘日志）、`deploy/systemd/` 守护单元与每日热备定时器、[docs/DEPLOY_VPS.md](docs/DEPLOY_VPS.md)（含 Tailscale / Cloudflare Tunnel 接入）。
- 新增 Web 首次启动 3 步引导流（`OnboardingDialog`，复用 UIArc 语义令牌）并重写精简开源 `README.md`（含无密钥 `role.yaml` / `SKILL.md` 包规范）。
- 新增 `src/bun-daemon/tests/v32-stage-d.test.ts` 离线回归测试（覆盖 `/healthz`、排水停机恢复、WAL 热备、真实子进程 `SIGTERM` 退出与部署模板完整性）。

## v3.2 Stage C

- 新增单轮授权的 PiPa MCP Bridge 和 ACP stdio / 本机 WebSocket 适配器。统一守住黑板写入、人工决定、审批和强制留档，长审批经事务 Outbox 续跑。
- 新增 `runner_nodes`、`RemoteNodeAdapter`、`pipa runner` 与 `runner.nodes.register/list/get/revoke`。独立节点令牌、出站 WSS 心跳和 MCP 隧道配合本机 CLI、环境与目录白名单，离线任务等待重连补跑。
- `roles.run` 可指定 `workspaceDir` 授权别名，`tasks.update` 取消任务时同时中止活跃执行。补充本地假 ACP 服务、节点断连与审批重启离线回归。配置及探针契约见 [架构说明](ARCHITECTURE.md)。

## v3.2 Stage B2

- 基于 UIArc Pro 组件库与语义令牌体系（含亮/暗主题切换与中文排版适配）完成 `src/web/` 工作台信息架构与 UI/UX 升级，零改动后端核心逻辑，完整对接 Stage B1 RPC 与 WebSocket 契约。
- **全局总管家常驻入口（`ConciergeDrawer`）**：顶栏常驻触发与 `⌘J` 快捷键呼出，单共享 `/ws` 连接实时渲染 `AgentStatus`、`ReasoningBlock` 思考轨、`ToolCall` 工具/角色派发卡片、`bb://` 文档直达链接，支持限定项目上下文发送与运行中 `steer` 插话纠偏。
- **Now 今日待决升级**：新增 `pendingTasks`（`waiting` / `in_review`）任务区，支持角色与项目标签展示、直达文档、打开任务抽屉与人工一键 `done`（`tasks.complete`），完整保留待审汇报、Action Gate、口径提议、未知回执与 0-Token 漏档告警。
- **Tasks 轻量任务视图**：新增极简列表 / 4 列板（待办 / 执行中含等待 / 待审 / 已完成，可选显示已取消）、按 Project/Role/状态/关键词多维筛选、新建任务弹窗，以及轻量侧栏抽屉（原始需求、`docUri` 跳转、留备注保存、退回/换角重跑 `tasks.rerun`、人工一键 `done`、取消确认与不可变 `TaskRuns` 留档时间线）。
- **Docs 知识与汇报完整保留**：保持既有 TipTap 块编辑、Markdown 源码切换、中文混合检索、划词批注/口径提议与级联锁版汇报全功能零回退。
- **Studio 配置工作台**：收口为 4 页签——角色与能力（Runtime SPI 健康探测、Roles / Skills / MCP CRUD 与无密钥 YAML + `SKILL.md` 包导入导出）、项目与日程（支持 `roleId` 选择直派 Worker 或唤醒全局总管家）、级联汇报周期与模型/IM 双向通道/一键数据主权导出。

## v3.2 Stage B1

- 编排器收敛为全局唯一常驻 `concierge` 持久会话（`concierge.sqlite`）+ 按需派发自定义 `worker` 角色（`run-*.sqlite`），不再为每个项目维护常驻 `project_lead` 会话；`concierge` 角色配置变更实时热同步至活跃会话，停用或删除即拒绝继续受理消息。
- `schedules` 表增量新增可选 `role_id` 列；定时日程绑定 Worker 角色时经 `RuntimeRunner` 直接派发，省略或为 `concierge` 时唤醒全局总管家。
- 新增飞书（含 URL verification challenge 与 token/签名校验）和钉钉（含时间戳 HMAC-SHA256 校验）入站回调，与 Telegram、通用 Webhook 统一幂等落盘 `bb://inbox/*` 并路由至全局总管家；回复仅经本机已配置的 `im_channels` 异步双向回推。
- 补齐轻量任务流 RPC：`concierge.status` / `concierge.send` / `concierge.messages`、`tasks.list` 多维筛选、`tasks.get`、`tasks.rerun`（三要素交接退回换角重跑，保留原任务 ID 与全量 `task_runs`）、`tasks.complete`（仅人类一键 `done`）；`now.snapshot` 新增 `pendingTasks`；WebSocket `watch.focus` / `steer` 统一路由至全局 `concierge`。
- 新增 `src/bun-daemon/tests/v32-stage-b1.test.ts` 完整离线 E2E 回归（含一句话下单→选角→退回换角重跑→人工 `done`→双周包按 `task_id` 去重计 1 次成果、日程直派 Worker/唤醒总管家、飞书/钉钉/Telegram 双向闭环与 WS 实时流）。契约清单见 [ARCHITECTURE.md](ARCHITECTURE.md)。

## v3.2 Stage A

- 增量迁移角色、技能和 MCP 配置，首次启动播种总管家、调研、写作与巡检角色。任务支持角色和备注，兼容旧状态。新增幂等 CRUD RPC、角色 YAML 与 SKILL.md 导入导出。
- 角色执行接入 Runtime SPI、角色编译器、注册表和默认 pi-durable 适配器。执行开始与终态强制留档，支持取消、时限和费用上限、会话复用、崩溃后审批续接。预留 ACP 与远端节点契约。
- MCP 支持 stdio 和 HTTP 懒连接、超时、空闲回收、白名单、审批与回执、8KB Auto-Spill。环境和请求头复用 AES-GCM，角色包不携带机器授权和连接凭证。
- 收紧 Worker 派生、任务正文写入、只读前缀和人工简报保护，补充权限裁剪、真实进程重启、模拟 MCP 与异常执行回归。详见 [当前架构及 RPC](ARCHITECTURE.md)。
- 将 Bun 默认测试根目录指向 `src/`，使 `bun test` 与 `bun run test` 均能发现各工作区用例。

## v3.0.0-alpha.0

- **架构收敛至单机 VPS Document-First 个人 AI 管家**：落盘 [docs/ARCHITECTURE_V3.md](docs/ARCHITECTURE_V3.md)，彻底裁剪 Cloudflare Workers/D1/DO（`src/cf-worker`、双栖 `cloudflare` 适配）、Pure Go 桌面端（`src/app`）与 Obsidian 双向同步（`src/edge`、`vault-sync.ts`），收敛为单机 Bun + 单文件 SQLite WAL + `pi-durable` + 3 页 Web SPA。
- **修复 ALNI-21 实测复现的 5 个 P0 基线 Bug**：
  1. 全写 RPC 基于 `client_mutations` 持久化 `clientMutationId` 幂等去重（并发/串行重放返回同一 ID，同键改参返回 409 `IDEMPOTENCY_CONFLICT`）；
  2. `PipaLocalOrchestrator` 冷启动自动发现并调度所有活跃日程，无需人工先打开项目；
  3. 引入事务级 `outbox` 表，`schedules.onAlarm` 与 `blackboard.write` 订阅扇出同事务落盘并支持崩溃重启自动补送；
  4. `ActionGateService.resolve` 采用单事务条件 `INSERT ... SELECT ... WHERE EXISTS` + `UPDATE`，并发审批严格产生 1 条 `gate.resolved` 并锁定 `goal_revision`；
  5. `UnifiedBlackboard.search` 升级为 FTS5 + LIKE 并行混合召回，修复中文连续子串漏召回。
- **落地核心领域与 Phase 2 完整闭环**：新增 `task_runs` L1 不可变全量留档（取消重跑记 2 次执行但按 `task_id` 去重仅计 1 次成果，按发生日 `outcome_at` 归期）、项目活简报人手改段落优先、`done` 仅归人拍板、API 层物理禁止 Agent 删除历史档案；落地不可变 `sha256` 版本历史/Diff/回滚与 `doc_comments` 划词锚定审阅；落地可配置级联汇报周期引擎 `report_cadences` & `reports`（默认预置 `双周包 → 季报 → 年报`、0-Token 漏档核对、物理限定只消费已锁版定稿快照）、`review_rules` 两级口径提议回流与自动注入、`execution_receipts` 三段式外部回执（`unknown_halt` 自动重发 0 次 + 迟到回执收敛）及飞书/钉钉/Telegram/Webhook 出站 IM 推送通道。
- **构建 3 页 Document-First Web 工作台与数据主权导出**：在 `src/web/` 实现 React + Tailwind v4 + TipTap 块编辑工作台（默认主视图 Docs / 今日待决 Now / 项目与自动化 Projects & Automation，适配桌面与移动端浏览器），由 `src/bun-daemon` 统一托管 `web-dist/` 静态产物（含防路径穿越/符号链接逃逸校验）并提供 `/api/export` 一键导出 `.tar.gz`（纯 Markdown 文档树 + 全量 JSON 账本）与 `.json`。

## v0.6.15

- **聚焦 macOS App，将旧 `pi-tui`（`src/tui/`）与 Web 一并纳入冻结与退役计划**：更新 [docs/web-retirement.md](docs/web-retirement.md)、[ARCHITECTURE.md](ARCHITECTURE.md) 与 [AGENTS.md](AGENTS.md)，明确产品重心转向 macOS App（含 App 内首次模型登录引导、连续工作日试跑与签名公证分发），旧 `pi-tui` 与 Web 均保持功能冻结直至满足退役条件后移除。
- **保留 NSH 终端适配作为未来可选入口**：为 `src/desktop/` 增加 `platform.idiom === "terminal"` 适配（跳过 macOS `<Window>`/`Tray`/菜单栏与红绿灯留白、收窄侧栏与任务筛选条），为选 Vault 与产物导出补齐文本路径对话框回退；`pipa-native` 的 `write_export_file` 支持 `~/` 展开与自动建父目录，`ensure_daemon_running` 增加同目录 `pipa-daemon` 与 `PATH` 中 `pipa daemon --ensure` 回退；新增 `bun run dev:desktop:tui` 与 `bun run test:desktop:tui`。
- **新增只读健康体检命令 `pipa doctor`**：新增 `src/doctor.ts` 与 `tests/doctor.test.ts`，支持 `pipa doctor [vaultPath] [--json]` 严格只读排查版本与协议兼容、运行目录与锁 PID 存活、Vault 双层配置与权限（`0600`）、`.pipa/outbox/` 积压或损坏文件、孤儿/超时待决、过期活跃派工及 Router 会话 JSONL 损坏行，不创建或修改任何文件且不泄露密钥或笔记正文。
- **内核模块拆分与工程基线收口**：从 `src/kernel.ts` 拆出 `src/kernel/task-graph.ts`、`src/kernel/guard-audit.ts`、`src/kernel/session-events.ts` 与 `src/kernel/outbox-delivery.ts`（保持 `@earendil-works/pi-*` 仅经 `src/host.ts` 引入与既有公开接口不变）；CI（`.github/workflows/ci.yml`）与发布工作流（`.github/workflows/publish.yml`）统一锁定 Bun `1.4.5`；补齐根目录 [README.md](README.md)（含快速上手、健康体检、Vault 结构与 npm/架构双轨版本说明）并清理 `ARCHITECTURE.md` 残留连接器描述。

## v0.6.14

- **daemon 纯无头化，移除 GNU Screen 与 `InteractiveMode` 依赖**：移除 `src/daemon/launch.ts` 的 GNU Screen 拉起/附着逻辑、删除 `src/tui/daemon-view.ts` 与 `terminal.open` / `terminalSession` 协议字段，改为直接以 detached 子进程启动纯无头 daemon；清理 `src/host.ts` 中针对 `InteractiveMode` 私有字段的 monkey-patch 与外部主题 JSON 复制步骤，改为纯内存 `pi-tui` 主题构造器。
- **NDJSON 协议升级至 v2 并明确升级兼容边界**：因移除 `terminal.open` 与 `terminalSession`，`PROTOCOL_VERSION` 升至 `2`；新后台与新客户端（TUI / 启动器 / 桌面端）遇到 v1/v2 混用时在 `hello` 握手阶段即返回 `UNSUPPORTED_VERSION` 与带 PID 的可操作升级/重启提示，不自动停止正在运行的后台；未知协议方法改为携带原请求 `id` 立即返回 `UNKNOWN_METHOD`。
- **`pipa tui` 改造为纯 Unix socket 客户端并统一 Vault 切换收敛**：新增 `src/tui/ui-host.ts`（纯 `pi-tui` 扩展 UI 宿主）、`src/tui/chat-pane.ts`（Router 流式对话与编辑器面板）与 `src/tui/app.ts`（宽屏真左右分栏、窄屏抽屉、鼠标焦点切换、内建 `/model` `/rotate` `/abort` `/vault` `/quit` `/shutdown` 与动态 Router 命令补全），复用全部 `src/tui/extensions/*` 控制室扩展；将 `/vault` 回执、`vaultChanged` 广播与重连汇入同一去重切换函数，确保每端只初始化一次、清理旧侧栏详情并拦截旧 Vault 延迟响应，同时按 Vault 切换代次与提交序号保护输入框草稿不被过期发送失败回执覆盖，退出 TUI 仅断开 socket 而不影响后台 daemon。
- **测试覆盖升级**：重写 `tests/tui.test.ts` 与 `tests/daemon-terminal.test.ts` 并扩展 `tests/daemon.test.ts` 与桌面客户端测试，覆盖无 GNU Screen 真 PTY 后台拉起、v1/v2 双向升级兼容、双客户端 Vault 切换乱序去重与旧响应隔离、跨客户端实时任务同步、`/rotate` 会话轮换与 `/quit` 断连保活。

## v0.6.13

- **统一日程变更服务与 Router 护栏收紧**：将 `boot.ts` 与 `client-api.ts` 重复的日程校验/落盘路径合并为 `src/scheduler.ts` 的 `mutateSchedule()`；Router 经 `schedule` 工具创建的日程打标 `managedBy: router`，禁止 Router 修改、启停或删除人工及系统内置日程，并禁止绑定已结束任务或使用秒级 6 段 cron。
- **父子任务生命周期与授权收口**：`create_task` 禁止 Router 将新子任务挂载到已 `done` / `dropped` 的父任务下，防止借旧父任务继承 `allow_worker_done`；父任务置为 `done` 或 `dropped` 时自动停用绑定到该 `taskId` 的定时日程，置为 `dropped` 时同步中止其运行中或排队中的子任务 Worker。
- **Daemon 队列修复与文档清理**：将 `tasks.setOptions` 纳入 `task:<id>` 同实体串行队列；清理 `ARCHITECTURE.md` 与桌面设置页残留的旧连接器及五工具描述。

## v0.6.12

- **AI-Native 工具面与采集重构**：移除独立连接器子系统（`src/connectors.ts`、`connectors.yaml`、`trustedConnectors`、日程 `intake`），统一改为定时日程 + 角色化 Worker 采集；Router 工具面扩展为七个（新增 `create_task` 与 `schedule`），Worker `set_task` 收窄为 `status` / `tags`；`set_task` 置 `blocked` / `dropped` 自动中止活跃 Worker 并保留目标状态。
- **父子任务与授权继承**：任务 frontmatter 新增不可改挂的 `parent` 字段；`create_task` 支持父任务、指定角色与 `(source, source_id)` 去重；Worker 依然默认禁写 `done`，父任务经人开启 `allow_worker_done` 后子任务自动继承授权；日程支持 `startAt` / `endAt` 绝对起止墙钟和绑定 `taskId`。
- **桌面端补齐**：任务页新增父子任务总览/互跳与 `allow_worker_done` 开关；日程页支持 `startAt` / `endAt` 与关联任务跳转；设置页新增「手动轮换 Router 会话」；「角色管理」升级为完整角色编辑器（继承、工具、skills、MCP、模型、时限、`allow_done` 与本机 `trustedRoles` 授权）。

## v0.6.11

- 桌面任务页支持预览和确认归档；跳过活跃派工和已存在同名归档的笔记，保留产物。
- 桌面设置支持本机 Webhook 启停、级别、换址、清除及手动测试。隐藏完整地址，过滤网络错误中的 URL，不跟随重定向。
- 记录 Web 退役前的能力差异和待验收项；暂保留 Web 兼容入口。

## v0.6.10

- 桌面新增「角色与来源」：普通角色新建、正文及说明编辑、删除与能力查看；来源定义维护、健康状态查看及撤销本机授权。保存来源定义先撤销该来源旧授权，不自动执行命令。高权限角色能力及新增授权仍由既有本机流程维护。
- 新增绑定 Vault 的管理 RPC，校验配置修订、复用请求回执，保留原有模型工具面与守卫。

## v0.6.9

- 桌面新增「规则与审计」：人工编辑 runbook / memory、应用或归档提案、只读搜索最近审计事件。新增绑定 Vault 的 RPC，保存前校验内容修订，回执丢失时仅查询原请求，不自动重放。模型工具面保持不变。

## v0.6.8

- 将共享 DTO 收口至无宿主依赖的 `src/contract.ts`，桌面直接转出契约与协议定义；桌面类型检查纳入实际应用源码，修正测试夹具和 NSH 控件类型漂移。
- 桌面工作区状态支持独立实例和释放；分离应用偏好、真实传输、假传输及传输接口。流式回复在正式转录读取失败时保留，过期响应不清理新轮次；补充状态隔离、离线队列、待决冲突与重连水位回归测试。

## v0.6.7

- 整理 `src/daemon/` 模块边界，统一运行目录默认值；macOS 对端 UID 无法验证时拒绝连接，自定义 socket 要求当前用户的 0700 目录。Linux 兼容入口依赖文件系统权限。
- Web 作为兼容入口冻结功能扩展，优先验证桌面端日常工作路径；保留原生 TUI 与 Screen 的当前行为。

## 早期记录

v0.6.6 变更：桌面聊天、建任务、立即触发日程遇到回执丢失时，仅从原 Vault 查询原请求，不自动重放写入；统一停止后台确认，区分登录时打开 App、后台日程与通知（§15）。
v0.6.5 变更：桌面端先应用订阅快照再消费增量；断线和切换 Vault 时丢弃过期读取，恢复正式 Router 转录。macOS CI 补充真实 Rust socket / daemon 冒烟测试（§15）。
v0.6.4 变更：桌面对话每轮默认折叠工作过程，单行显示耗时、调用数和失败数。展开后按步骤浏览思考和工具操作，正文始终可见（§15）。
v0.6.3 变更：桌面对话中的工具调用以单行列表展示，按模型步骤汇总次数和失败数。参数和输出按需展开，流式记录交接给正式转录时保留展开状态（§15）。
v0.6.2 变更：桌面端与 TUI 启动时自动连接或拉起同一用户的 daemon，原生 pi TUI 与侧栏附着到后台 Router。终端退出后，后台日程和会话继续运行（§15）。
v0.6.1 变更：桌面应用整体迁入 `src/desktop/`，同步打包脚本、忽略规则、独立 TypeScript 检查与 Rust 测试夹具路径；NSH 0.8.1 使用官方 `~/.nsh` 安装布局及 `~/.local/bin/nsh` 命令入口，根目录提供 `dev:desktop` / `check:desktop` / `test:desktop`；对话输入 `/` 自动显示命令补全，支持名称与描述过滤、↑/↓ 选择、Enter/Tab 填入、Esc 关闭，显式使用 Enter 发送与 Shift+Enter 换行并保留中文组合输入保护，移除输入栏命令按钮与交接会话按钮（§15）。
v0.6.0 变更：macOS 桌面端与独立后台服务架构（阶段 1–3）——将共享轻客户端契约从 `src/web/contract.ts` 抽至 `src/contract.ts`（`src/web/contract.ts` 保留兼容转出）；新增 OS 级 `flock` Vault 排他独占锁与 Unix socket 对端 UID（`getpeereid`）校验及 `0700` 本机私有运行目录（`src/lock.ts`），覆写保护覆盖 `bootRuntime`、`pipa daemon` 与 `pipa tui`；新增独立用户级后台服务 `pipa daemon`（`src/daemon.ts` / `src/protocol.ts` / `src/daemon-client.ts`），经本机私有 Unix domain socket 暴露有版本的 NDJSON v1 协议，支持原子订阅水位与事件缓冲、同实体串行裁决队列、持久化 `requestId` 幂等记录、多客户端并发答 `DECISION_ALREADY_RESOLVED` 冲突响应、安全产物只读预览与 Base64 导出；调度器 `src/scheduler.ts` 与 `src/state.ts` 新增一次性 `at` 日程、带 DST 检测与工作日前瞻的本地墙钟预览、取消记录及崩溃安全两段式投递（`planned` -> `delivered`）；新增 NSH v0.8.1 混合模式 macOS 原生桌面应用（`src/desktop/` + Rust 原生扩展 `src/desktop/ext/pipa-native`），提供 Gallery 视觉体系控制台（Vault 初始化、Router 对话与中文 IME 保护、待决作答与冲突刷新、任务工作台与产物导出、定时日程预览与预设、设置与生命周期控制）、菜单栏状态栏图标与通知深链回跳及 `src/desktop/scripts/package-macos.sh` 打包脚本（§9、§10、§15）。
v0.5.8 变更：pipa 自定义斜杠命令统一使用 `pipa:` 命名空间（ask/panel/tasks/workers），Vault 提示模板在 `host.ts` 加载时同样加前缀（如 `/pipa:today`、`/pipa:status`），已带前缀不重复添加，不改写 Vault 文件；移除侧栏 `Alt+]` 焦点切换与提示，改用命令或鼠标聚焦、Esc 返回。pi 原生命令和 Alt+A/Alt+B 保持不变（§15）。
v0.5.7 变更：TUI 补齐只读交付检查——任务详情 `v` 查看全文、`a` 选择全部产物并安全预览、`h` 查看当前 Worker 会话完整转录；Worker 页同样支持 `h`。共用原生 Input/ScrollView 的有界全文查看器支持翻页、首尾、搜索与命中导航，清理外部文本中的终端控制序列，退出回到原详情；新增仅供人类客户端使用的 `tasks.artifact()`，按任务产物根验证路径并拒绝符号链接、硬链接和特殊文件，只预览不超过 512 KiB 的严格 UTF-8 文本，不自动打开或执行产物（§15）。
v0.5.6 变更：TUI 共用会话级 SnapshotFeed，合并状态栏/待决/侧栏的快照请求与事件刷新，串行补拉失效结果、隔离退出后响应，刷新失败保留旧数据并提供重试提示；任务详情增加请求代次与串行合并；Worker 按派工 ID 隔离实时流，步骤完成先暂存再与正式转录交接，限制转录缓存并展示读取错误；插话成功后才清草稿，失败可回车重试，会话切换后旧请求不再触发通知（§15）。
v0.5.5 变更：加固 TUI 动态交互——任务与总览按稳定 ID 保持选择，待决队列重排不切换当前问题或丢草稿，旧回答请求不污染下一题；分栏与抽屉共用原生 ScrollView，修复抽屉翻页回弹，仅键盘导航追选；Worker 输出支持暂停/恢复跟随，向上滚动不抢视口、End 或滚到底部恢复，切换 Worker 默认跟随（§15）。
v0.5.4 变更：TUI 全屏分栏按实际渲染边界处理鼠标焦点。左键按下左栏时聚焦 Router 输入框，按下右栏时聚焦侧边栏，空白区也可切换。原生 pi 继续处理点击、拖选与滚动，活动浮层优先持有焦点（§15）。
v0.5.3 变更：落地 TUI 右侧控制室侧边栏并统一快照投影——抽出 `src/snapshot.ts` 供 `src/client-api.ts` 与 `src/web/server.ts` 复用（消除 `StateSnapshot` / `TaskDetail` 双份拼装），`PipaClientApi` 增量补齐 `tasks.{get,transcript,create,setStatus,dispatch,abort,message}`；`src/host.ts` 新增 `attachInteractiveSidebar()`（全仓库唯一触碰 `InteractiveMode` 全屏布局根的薄适配层），在宽屏（≥110 列 + `fullscreen`）以 `HStack` 挂载不遮挡对话的常驻右侧真分栏，窄屏或 `regular` 模式自动退化为右侧抽屉 overlay；新增 `pipa-sidebar` 扩展（`src/tui/extensions/sidebar/`）提供「总览 / 任务 / Workers 实时盯盘」三页（含 Worker 实时工具与增量输出流、内联插话、任务筛选/详情/新建/改状态/派工/中止、以及经 `AskExtensionBridge` 联动 `pipa-ask` 定位作答），支持 `Alt+B` 开关、`Alt+]` 焦点切换、`/panel` `/tasks` `/workers` 命令与鼠标点击滚动（§15）。
v0.5.2 变更：引入轻客户端薄接口 `src/client-api.ts`（`PipaClientApi` / `createLocalClientApi`）并落地首批两个原生 pi TUI 扩展——`runTuiMode()` 在 `bootRuntime()` 前预创建 `Bus` 并注入 `createLocalClientApi({ bus, getRuntime })`，消除扩展首启订阅竞态，同时设置 `PI_SKIP_VERSION_CHECK=1` 关闭 pi 自带版本升级提示；`PipaClientApi` 复用 `src/web/contract.ts` 公开契约且统一为异步 Promise，功能扩展仅依赖该接口不接触 Kernel/Vault 内部实现；首批扩展含 `pipa-status`（原生 footer 状态条展示 Worker 槽位/待审或活跃任务/待决提醒 + 通知分流转发至 `ctx.ui.notify`）与 `pipa-ask`（有待决时在编辑器上方展示可点击 `aboveEditor` 提示条、无待决时收起为 0 行，提供 `/ask` 命令与 `Alt+A` 快捷键弹出居中 `blocked` 作答浮层，支持单选快答、鼠标点击、自由文本与晨报 triage 滚动多选）；扩展单测全部基于内存假 `PipaClientApi` 运行（§15）。
v0.5.1 变更：TUI 底座切换为 100% 原生 pi `InteractiveMode` + 扩展演进架构——`host.ts` 新增 `Host.openRuntime()`（封装 `createAgentSessionRuntime`）并统一转出 `InteractiveMode` / `AgentSessionRuntime` / `InlineExtension`，支持交互式模式无凭证直入原生 pi `/login`（`allowMissingModel`）并将 pi 设置持久化至 `<VAULT>/.pipa/pi-agent/settings.json`（严格零污染 `~/.pi/agent/`）；`kernel.ts` 与 `boot.ts` 支持 `interactive`、`routerExtensions` 与 `deferBackground` / `startBackground()`，由 `AgentSessionRuntime` 统一承载 Router 会话所有权（`/new`、`/resume`、`rotateRouter()` 与 `runbook.md` 热重开自动同步双向重绑）；`src/tui/` 精简为原生 `InteractiveMode` 入口（`index.ts`）、最小 Vault 首启引导（`onboarding.ts`）与扩展装配点（`extensions/index.ts`，当前仅挂隐藏的 `pipa-core` 生命周期停机钩子），为后续通过 pi 扩展渐进叠加 pipa TUI 能力打好底座（§2、§15）。
v0.5.0 变更：TUI 控制室、Vault 双层配置与 npm 分发包（阶段 1 + 2 + 4）——拆分无头 `src/boot.ts` 与 CLI 入口 `src/cli.ts`（默认进 `pi-tui`，保留 `pipa web` 与 `pipa init`）；配置与运行态迁入 `<VAULT>/90-Meta/pipa.yaml`（可同步）与 `<VAULT>/.pipa/`（本机隔离并自动写 `.gitignore`，全局指针落于 `~/.config/pipa/last-vault`，并兼容旧版 `~/.pipa/` 无损复制迁移）；`host.ts` 实现 `LayeredCredentialStore` 严格零写入 `~/.pi/agent/`、统一转出 `@earendil-works/pi-tui@1.6.1` 并修复 `piVersion()` 查找包根；新增 `src/logger.ts` 日志接管、`src/tui/` 终端控制室（Header / Stream / AskBar / Composer / 首启引导）与 `paths.ts` `findPackageRoot()` 统一解析 `dist/`/`src/` 资源路径；`package.json` 面向 `@pipaio/pipa` 公开包配置 `bin`/`files`/`build`/`prepublishOnly`；`guard.ts` 将 `pipa.yaml` 纳入 `capability_file` 只读保护，`.pipa/` 受隐藏路径守卫保护；`kernel.recover()` 清理重启打断 Worker 遗留的孤儿待决提问（§2、§4、§11–13、§15）。
v0.4.24 变更：内核拆债与「少开 Obsidian」闭环（Phase 3）——从 `src/kernel.ts` 拆出 `src/guard.ts`（纯守卫规则与工具收窄）、`src/transcript.ts`（转录与用量投影）、`src/decisions.ts`（非阻塞问人与筛选状态机），并将全部 `@earendil-works/pi-*` 引用彻底收口至 `src/host.ts` 单文件（兑现 AGENTS.md 硬约束 #2）。新增 `src/proposals.ts`、`src/notify.ts`、`saveConnectors()` 与 `archiveFinishedTasks()`，Web 设置页补齐「规则与提案」审阅/一键应用、`runbook.md`/`memory.md` 在线编辑、采集来源增删与本机一键授权、外部 Webhook 推送通道配置与测试、以及超期已完成任务归档至 `60-Archive/` 与手动轮换 Router 会话；同步修正 §2 与 §15 过时描述。
v0.4.23 变更：解耦长跑瓶颈（Phase 1）——Router 与 Worker 的 `ask()` 改为全面非阻塞：提问立即登记并释放会话与并发槽位，不再阻塞 Outbox 终态验收；Worker 提问结束后任务转入 `blocked`（受阻），人回答后经 `[回答]` 唤醒 Router 决定是否沿用上次 Worker 会话续跑（§11、§14）。Worker 的 `set_task` 默认禁止写入 `done` / `dropped`，并支持人工显式授权（角色 frontmatter `allow_done: true` 或任务 frontmatter `allow_worker_done: true`，均不暴露给模型工具；Web 新建任务/任务工作台/角色编辑页可直接勾选），授权 Worker 写 `done` 后收尾投影保留 `done` 不再覆写回 `review`（§12）。实现 Router 自动会话轮换：空闲时上下文占用 ≥ 65% 或存活 ≥ 14 天（`config.json` 的 `routerRotatePercent` / `routerRotateDays` 可配，带 10 分钟防抖冷却）自动发 `[轮换交接]` 后新建会话并重置 `createdAt`，同时暴露 `POST /api/router/rotate`（§11）。
v0.4.22 变更：长跑止血修复（Phase 0）——Router 恢复 `grep` / `find` 且由 `host.ts` 用 vault 边界安全实现包裹（严格跳过隐藏路径、符号链接与硬链接，不调用带 `--hidden` 的外部 `rg`/`fd`）；`recover()` 补齐重启后孤儿 `pending` 决策的超时清理与重挂定时器（决策记录增加 `timeoutAtMs` 消除时区偏移）；`deliverOutbox()` 消除单条毒消息队头阻塞（连续失败 3 次后退避并告警一次，放行后续终态）；Worker 的 `max_minutes` 与停滞改用墙钟轮询抵抗休眠漂移；`connectors.yaml` 增加热重载、stdout 5MB 上限与 `atomicWrite()` 落盘；修复停机异步清理竞态、畸形 `Origin` 返回 500 及 `/api/tasks/:id` 的 `running` 恒真缺陷（§11–12）。
v0.4.21 变更：对话页升级为 Coding Agent 工作日志范式——每轮过程收进「已工作 Xs · 思考 M 次 · 工具 N 个」折叠轨（工作中自动展开、结束后 450ms 收起），思考用 Arc Pro `ReasoningBlock variant="plain"`、工具用 `ToolCall`/`ToolCallGroup` 的 flush 变体（连续只读合并为「已查阅 N 项」，单次耗时按原始毫秒时间戳计算），结论正文直出，下方按工具计数生成客观回执（已派发/已通知/已更新/无写入）；用户消息改右对齐浅底气泡并在 hover 时显示复制/编辑重发；`formatToolCallData()` 纯结构化适配器根治 `→ {` 原始 JSON 碎片。输入底座恢复 `/` 命令浮层与发送→停止进度环，命令仍只读 `RouterInfo.commands`、模型仍只读 `/api/models`。`GET /api/router` 新增只读 `contextUsage`（pi SDK `session.getContextUsage()` 经 host.ts 投影），输入框显示上下文迷你环；检查器改 Arc `Tabs`（目录 `Timeline` 单行可跳转/只读日程/Worker）并在底部用 Pro `ContextWindow` 显示 100 格紧凑视图，累计用量并排展示，零值遥测不渲染。`POST /api/router/abort` 供人按 Esc/停止键中止当前轮。桌面检查器默认展开并记忆折叠偏好，窄屏为抽屉。
v0.4.20 变更：对话页重塑为 Coding Agent 风格并接入 AI-Native 命令层——命令模板目录 `90-Meta/prompts/*.md`（pi Prompt Template 格式，人在 Obsidian 增删改）经 `SessionSpec.promptTemplatePaths` 传入 pi `DefaultResourceLoader`（仍不加载用户全局模板），`sessionCommands()` 从会话自动发现 `/` 命令，`GET /api/router` 新增 `commands`，对话页输入底座提供 `/` 浮层（模糊过滤、↑↓/Enter/Esc），发送原文由 pi SDK 自动展开 `$ARGUMENTS`；`runGuard` 把 `prompts` 纳入 `capability_file` 只读保护，`90-Meta/prompts` 变更触发 Router 空闲重开（§12、§10.2）。前端：轮次按触发源四象限分类（human/scheduled/idle/event，动态匹配 `schedules.yaml`，零硬编码），聚焦视图把定时/闲时/事件收成单行折叠、连续静默空跑自动合并为 `×N`，思考与工具调用改无外框平铺步骤，用户消息改极简浅底提示块，过滤条改四格（聚焦/全部/定时/闲时），右栏改活动台账（严格日期降序目录、只读日程脉冲、仅非零的累计遥测），根治 `[标签] [标签]` 重复摘要与「更早」混排、去掉 `0 tok` 死遥测。
v0.4.19 变更：对话与任务执行页全面重构为双栏工作台（Orca / Multica 信息密集范式）——`/chat` 抛弃 C 端气泡流，改用共享单轴编排流 `AgentStream`（区分内核 `[晨报]`/`[完成]` 折叠唤醒轨与左对齐人类提示块、保留思考/工具/正文真实步骤穿插顺序、恢复每轮耗时与 token 遥测、正文 `T-编号` 自动渲染为可点击任务芯片），配合长会话默认窗口（今日 / 不足补近 8 轮 + 顶部锚定增量加载 + 全量历史搜索）与右侧可折叠上下文栏（待决提问、按天目录、活跃 Worker、累计遥测）；看板 `/board` 与任务页 `/tasks/:id` 路由解耦，点开卡片直达独立全页 `TaskWorkbench`（可折叠任务说明、实时消费 SSE `worker_delta`/`worker_thinking`/`worker_tool` 的执行对话流、状态感知底栏插话/派工/确认停止、右侧属性/待决/产物/历次派工栏）（§10.2）；纯前端改动，内核与 API 不变。
v0.4.18 变更：前端视觉与交互全面重塑——`styles.css` 收敛中性 oklch 表面层级与字体/圆角令牌，全站共用唯一持久化 `ScreenShell variant="inset"`，接入 `AgentStatus` 顶栏状态胶囊、`AiCommand` 全局 `⌘K` 命令与提问面板、`ConfirmPopover`、`Switch` 与 `RadioCards`；今日页采用紧凑状态条与聚焦待决队列（`j`/`k` 切换、防误触显式提交），看板自动折叠空闲异常列并去除了圆头像，任务详情用 `Tabs` 组织笔记、会话与派工记录，设置、收件箱、对话与审计页补齐中文化、色块选色、等宽排版与骨架屏（§10.2）；纯前端改动，内核与 API 不变。
v0.4.17 变更：设置页去掉侧栏面板改用 Arc `Tabs`，加回 `PageHeader`，消除双层导航；今日页任务分组同时检查活跃派工与任务状态，`running` 状态的任务不再落入「计划中」（§10.2）；纯视觉变更，内核与 API 不变。
v0.4.16 变更：今日页顶部加四格状态条（运行中、等你决定、今日任务、今日交付），今日任务按运行中、验收与等待、计划中分组；任务看板默认折叠完成与放弃两列，顶栏按钮可展开，打开的任务在折叠列里时自动展开；设置的外观模式改用分段控件；审计详情列文字与其他列左缘对齐，手机上排序条不再显示不可排序的列，时间列加宽（§10.2）；纯视觉变更，内核与 API 不变。
v0.4.15 变更：前端页面统一用 `PageContainer` / `PageHeader` / `PageSkeleton`（`web/src/components/Page.tsx`）：一个最大宽度与边距、一个 h1 加说明加主操作，数据未到时显示与最终布局一致的骨架屏而不是空白；收件箱补页内标题并按 Catch Up 的阅读列收窄。应用层补中文字体回退栈，中文下字距归零、行高放宽，`--text-xs` / `--text-sm` 各抬一级；浅色主题补齐 `--surface` 与 `--surface-raised`。清掉任意字号、600 字重、决策卡静止阴影与 em dash 空值占位（§10.2）；纯视觉变更，内核与 API 不变。
v0.4.14 变更：设置采用 UIArc Settings Page 的分区导航；对话工具文本输出用等宽排版；审计表支持在最近记录中搜索、按执行者筛选和打开完整详情（§10.2）。
v0.4.13 变更：任务详情、设置日程和收件箱分别接入 UIArc Pro Agent Run、Agent Routines 与 Catch Up，使用现有派工、日程、待决与通知数据（§10.2–10.3）。
v0.4.12 变更：今日页将待决事项与任务并排，窄屏依次显示，运行信息并入对应任务；共用导航采用平面布局，设置支持跟随系统、亮暗与 Arc 强调色切换（§10.2）。
v0.4.11 变更：Router 对话原位合入正式转录，正文接续思考预览时保留滚动位置；Composer 采用右侧模型菜单。任务看板支持在列内横滑。侧栏预留收件箱入口并撤下顶栏通知（§10.2–10.3）。
v0.4.10 变更：Router 对话接入 UIArc Pro Reasoning Block，流式思考展示两行预览与耗时，正文开始时收起预览，历史思考可按段展开（§10.2）。
v0.4.9 变更：Router 对话与 Worker 详情共用 UIArc Pro 工具调用组。Router 实时工具事件以调用 ID 关联开始和结束，转录提供最终参数与结果。消息输入与模型选择共用 AI Composer（§10.2）。
v0.4.8 变更：前端整体换用 UIArc 官方设计体系——共用导航与任务看板用 Pro Kanban Board（同屏详情面板沿用原深链，拖动经既有接口提交状态），Router 对话换 Pro AI Chat（SSE 经 respond 桥接，历史以服务端转录为准），今日、设置、审计、首次设置全部换 Arc 原件，删除 shadcn/@base-ui 组件层与旧主题令牌；`bun start` 不再自动打开浏览器（§2、§10.2）。
v0.4.7 变更：参考 DeepSeek Harness 的 Web 对话布局重做 Router 对话和 Worker 转录，应用浅色主题改为白底、冷灰和蓝色强调；连续的助手活动可按组展开，转录附有 pi 已记录的本地时间、响应耗时和 token 用量（§10）。
v0.4.6 变更：前端视觉层按 Dracula/Alucard 设计稿重写——色彩 token 从设计稿 hex 精确换算（OKLCh），字体换 Inter/JetBrains Mono，应用壳去掉 shadcn Sidebar 改为自写侧栏，晨报卡/任务卡/看板/对话 composer 逐一对齐设计稿尺寸（§10.2）；纯视觉变更，内核与 API 不变。
v0.4.5 变更：默认低权限，角色和连接器需从本机显式授权；使用真实 pi SDK 与假模型验证文件工具；任务修订保护人的决定；终态按派工 ID 补送和对账；修复 Web 产物鉴权下载（§11–12）；启动时自动重建过期的前端产物（§2）。
对话页沿用 shadcn 聊天组件，区分用户消息、Router 回复和可展开的运行详情；流式回复只在底部自动跟随，待回答问题独立放进抽屉。服务断线时保留历史和草稿，重连后自动刷新（§10.2）。
v0.4.4 变更：审计日志——谁在何时改了哪个任务、跑了什么命令、问过什么，追加进 `~/.pipa/audit/`，守卫每次裁决记规则码，`status()` 汇总今天撞了几次守卫，设置页有只读面板（§11、§12）；前端流式——增量 100ms 合并首帧立即，历史行与写完的块 memo，重连只在真重连时全量重拉并丢掉冻结的半截文本（§10.2）。
v0.4.3 变更：任务之间的阻塞——`blocked_by` 记录在等谁，都结束时内核叫 Router 一声 `[解除]`（§4、§5.2、§11）；用量记账——每次 Worker 尝试的用量进派工账本与任务笔记的 `tokens`，`status()` 汇总今天用了多少（§11）；调度幂等锚写清楚——账本记计划时刻，`every` 锚在固定刻度并只补最近一次（修复两处存量缺陷：没有历史的 `every` 日程此前永远不到点；休眠回来后每 tick 只前进一格，§9）。
v0.4.2 变更：可靠性三件——Worker 失败结构化为 `failure_reason`（§4、§11）；终态 outbox，Worker 结束的汇报崩溃不丢、重启补送（§11）；会话恢复门控，续会话前验证可打开，坏文件进毒名单，Router 的会话坏了不再让内核起不来（§11、§13）。另修复：角色的 `max_minutes` 此前从未生效（roles.ts 误读驼峰键名，时限一直默默用默认 45 分钟）。
v0.4.1 变更：Router 的写与改收在 vault 内（§12）；任务笔记 frontmatter 的重写守卫改为键序无关、整个丢掉 frontmatter 也拦（修复误拦与漏洞，§12）；ask 超时后问题置为 expired、不再挂在待决项（§11）；Worker 的工具面收敛为 set_task / ask / notify，修复此前误带 dispatch 的泄漏（§12）。
v0.4 变更：按 AI native 的理念重新划分分工，凡是 LLM 适合做的判断都交给模型，规则写进 vault 的 runbook，代码只留胶水与硬边界（§1、§14）。运行时与包管理改用 Bun（§2）。
v0.3 变更：交互界面改为 Web（Hono，与 pi SDK 同进程），通知用浏览器通知，dws 降为可选。
v0.2 变更：运行时由"pi 子进程 + RPC"改为"pi SDK 进程内会话"。
前身：dsh-sun-space（DeepSeek Harness 插件，v0.4.3）。
