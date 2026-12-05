# pipa 架构设计

> **基于 pi 的个人 Agent：定时采集 → 晨报筛选 → 看板派发 → 角色化执行 → 知识落库 → 日报反思**
>
> 版本 v0.6.6 · 状态：开发中
> v0.6.6 变更：桌面聊天、建任务、立即触发日程遇到回执丢失时，仅从原 Vault 查询原请求，不自动重放写入；统一停止后台确认，区分登录时打开 App、后台日程与通知（§15）。
> v0.6.5 变更：桌面端先应用订阅快照再消费增量；断线和切换 Vault 时丢弃过期读取，恢复正式 Router 转录。macOS CI 补充真实 Rust socket / daemon 冒烟测试（§15）。
> v0.6.4 变更：桌面对话每轮默认折叠工作过程，单行显示耗时、调用数和失败数。展开后按步骤浏览思考和工具操作，正文始终可见（§15）。
> v0.6.3 变更：桌面对话中的工具调用以单行列表展示，按模型步骤汇总次数和失败数。参数和输出按需展开，流式记录交接给正式转录时保留展开状态（§15）。
> v0.6.2 变更：桌面端与 TUI 启动时自动连接或拉起同一用户的 daemon，原生 pi TUI 与侧栏附着到后台 Router。终端退出后，后台日程和会话继续运行（§15）。
> v0.6.1 变更：桌面应用整体迁入 `src/desktop/`，同步打包脚本、忽略规则、独立 TypeScript 检查与 Rust 测试夹具路径；NSH 0.8.1 使用官方 `~/.nsh` 安装布局及 `~/.local/bin/nsh` 命令入口，根目录提供 `dev:desktop` / `check:desktop` / `test:desktop`；对话输入 `/` 自动显示命令补全，支持名称与描述过滤、↑/↓ 选择、Enter/Tab 填入、Esc 关闭，显式使用 Enter 发送与 Shift+Enter 换行并保留中文组合输入保护，移除输入栏命令按钮与交接会话按钮（§15）。
> v0.6.0 变更：macOS 桌面端与独立后台服务架构（阶段 1–3）——将共享轻客户端契约从 `src/web/contract.ts` 抽至 `src/contract.ts`（`src/web/contract.ts` 保留兼容转出）；新增 OS 级 `flock` Vault 排他独占锁与 Unix socket 对端 UID（`getpeereid`）校验及 `0700` 本机私有运行目录（`src/lock.ts`），覆写保护覆盖 `bootRuntime`、`pipa daemon` 与 `pipa tui`；新增独立用户级后台服务 `pipa daemon`（`src/daemon.ts` / `src/protocol.ts` / `src/daemon-client.ts`），经本机私有 Unix domain socket 暴露有版本的 NDJSON v1 协议，支持原子订阅水位与事件缓冲、同实体串行裁决队列、持久化 `requestId` 幂等记录、多客户端并发答 `DECISION_ALREADY_RESOLVED` 冲突响应、安全产物只读预览与 Base64 导出；调度器 `src/scheduler.ts` 与 `src/state.ts` 新增一次性 `at` 日程、带 DST 检测与工作日前瞻的本地墙钟预览、取消记录及崩溃安全两段式投递（`planned` -> `delivered`）；新增 NSH v0.8.1 混合模式 macOS 原生桌面应用（`src/desktop/` + Rust 原生扩展 `src/desktop/ext/pipa-native`），提供 Gallery 视觉体系控制台（Vault 初始化、Router 对话与中文 IME 保护、待决作答与冲突刷新、任务工作台与产物导出、定时日程预览与预设、设置与生命周期控制）、菜单栏状态栏图标与通知深链回跳及 `src/desktop/scripts/package-macos.sh` 打包脚本（§9、§10、§15）。
> v0.5.8 变更：pipa 自定义斜杠命令统一使用 `pipa:` 命名空间（ask/panel/tasks/workers），Vault 提示模板在 `host.ts` 加载时同样加前缀（如 `/pipa:today`、`/pipa:status`），已带前缀不重复添加，不改写 Vault 文件；移除侧栏 `Alt+]` 焦点切换与提示，改用命令或鼠标聚焦、Esc 返回。pi 原生命令和 Alt+A/Alt+B 保持不变（§15）。
> v0.5.7 变更：TUI 补齐只读交付检查——任务详情 `v` 查看全文、`a` 选择全部产物并安全预览、`h` 查看当前 Worker 会话完整转录；Worker 页同样支持 `h`。共用原生 Input/ScrollView 的有界全文查看器支持翻页、首尾、搜索与命中导航，清理外部文本中的终端控制序列，退出回到原详情；新增仅供人类客户端使用的 `tasks.artifact()`，按任务产物根验证路径并拒绝符号链接、硬链接和特殊文件，只预览不超过 512 KiB 的严格 UTF-8 文本，不自动打开或执行产物（§15）。
> v0.5.6 变更：TUI 共用会话级 SnapshotFeed，合并状态栏/待决/侧栏的快照请求与事件刷新，串行补拉失效结果、隔离退出后响应，刷新失败保留旧数据并提供重试提示；任务详情增加请求代次与串行合并；Worker 按派工 ID 隔离实时流，步骤完成先暂存再与正式转录交接，限制转录缓存并展示读取错误；插话成功后才清草稿，失败可回车重试，会话切换后旧请求不再触发通知（§15）。
> v0.5.5 变更：加固 TUI 动态交互——任务与总览按稳定 ID 保持选择，待决队列重排不切换当前问题或丢草稿，旧回答请求不污染下一题；分栏与抽屉共用原生 ScrollView，修复抽屉翻页回弹，仅键盘导航追选；Worker 输出支持暂停/恢复跟随，向上滚动不抢视口、End 或滚到底部恢复，切换 Worker 默认跟随（§15）。
> v0.5.4 变更：TUI 全屏分栏按实际渲染边界处理鼠标焦点。左键按下左栏时聚焦 Router 输入框，按下右栏时聚焦侧边栏，空白区也可切换。原生 pi 继续处理点击、拖选与滚动，活动浮层优先持有焦点（§15）。
> v0.5.3 变更：落地 TUI 右侧控制室侧边栏并统一快照投影——抽出 `src/snapshot.ts` 供 `src/client-api.ts` 与 `src/web/server.ts` 复用（消除 `StateSnapshot` / `TaskDetail` 双份拼装），`PipaClientApi` 增量补齐 `tasks.{get,transcript,create,setStatus,dispatch,abort,message}`；`src/host.ts` 新增 `attachInteractiveSidebar()`（全仓库唯一触碰 `InteractiveMode` 全屏布局根的薄适配层），在宽屏（≥110 列 + `fullscreen`）以 `HStack` 挂载不遮挡对话的常驻右侧真分栏，窄屏或 `regular` 模式自动退化为右侧抽屉 overlay；新增 `pipa-sidebar` 扩展（`src/tui/extensions/sidebar/`）提供「总览 / 任务 / Workers 实时盯盘」三页（含 Worker 实时工具与增量输出流、内联插话、任务筛选/详情/新建/改状态/派工/中止、以及经 `AskExtensionBridge` 联动 `pipa-ask` 定位作答），支持 `Alt+B` 开关、`Alt+]` 焦点切换、`/panel` `/tasks` `/workers` 命令与鼠标点击滚动（§15）。
> v0.5.2 变更：引入轻客户端薄接口 `src/client-api.ts`（`PipaClientApi` / `createLocalClientApi`）并落地首批两个原生 pi TUI 扩展——`runTuiMode()` 在 `bootRuntime()` 前预创建 `Bus` 并注入 `createLocalClientApi({ bus, getRuntime })`，消除扩展首启订阅竞态，同时设置 `PI_SKIP_VERSION_CHECK=1` 关闭 pi 自带版本升级提示；`PipaClientApi` 复用 `src/web/contract.ts` 公开契约且统一为异步 Promise，功能扩展仅依赖该接口不接触 Kernel/Vault 内部实现；首批扩展含 `pipa-status`（原生 footer 状态条展示 Worker 槽位/待审或活跃任务/待决提醒 + 通知分流转发至 `ctx.ui.notify`）与 `pipa-ask`（有待决时在编辑器上方展示可点击 `aboveEditor` 提示条、无待决时收起为 0 行，提供 `/ask` 命令与 `Alt+A` 快捷键弹出居中 `blocked` 作答浮层，支持单选快答、鼠标点击、自由文本与晨报 triage 滚动多选）；扩展单测全部基于内存假 `PipaClientApi` 运行（§15）。
> v0.5.1 变更：TUI 底座切换为 100% 原生 pi `InteractiveMode` + 扩展演进架构——`host.ts` 新增 `Host.openRuntime()`（封装 `createAgentSessionRuntime`）并统一转出 `InteractiveMode` / `AgentSessionRuntime` / `InlineExtension`，支持交互式模式无凭证直入原生 pi `/login`（`allowMissingModel`）并将 pi 设置持久化至 `<VAULT>/.pipa/pi-agent/settings.json`（严格零污染 `~/.pi/agent/`）；`kernel.ts` 与 `boot.ts` 支持 `interactive`、`routerExtensions` 与 `deferBackground` / `startBackground()`，由 `AgentSessionRuntime` 统一承载 Router 会话所有权（`/new`、`/resume`、`rotateRouter()` 与 `runbook.md` 热重开自动同步双向重绑）；`src/tui/` 精简为原生 `InteractiveMode` 入口（`index.ts`）、最小 Vault 首启引导（`onboarding.ts`）与扩展装配点（`extensions/index.ts`，当前仅挂隐藏的 `pipa-core` 生命周期停机钩子），为后续通过 pi 扩展渐进叠加 pipa TUI 能力打好底座（§2、§15）。
> v0.5.0 变更：TUI 控制室、Vault 双层配置与 npm 分发包（阶段 1 + 2 + 4）——拆分无头 `src/boot.ts` 与 CLI 入口 `src/cli.ts`（默认进 `pi-tui`，保留 `pipa web` 与 `pipa init`）；配置与运行态迁入 `<VAULT>/90-Meta/pipa.yaml`（可同步）与 `<VAULT>/.pipa/`（本机隔离并自动写 `.gitignore`，全局指针落于 `~/.config/pipa/last-vault`，并兼容旧版 `~/.pipa/` 无损复制迁移）；`host.ts` 实现 `LayeredCredentialStore` 严格零写入 `~/.pi/agent/`、统一转出 `@earendil-works/pi-tui@1.6.1` 并修复 `piVersion()` 查找包根；新增 `src/logger.ts` 日志接管、`src/tui/` 终端控制室（Header / Stream / AskBar / Composer / 首启引导）与 `paths.ts` `findPackageRoot()` 统一解析 `dist/`/`src/` 资源路径；`package.json` 面向 `@pipaio/pipa` 公开包配置 `bin`/`files`/`build`/`prepublishOnly`；`guard.ts` 将 `pipa.yaml` 纳入 `capability_file` 只读保护，`.pipa/` 受隐藏路径守卫保护；`kernel.recover()` 清理重启打断 Worker 遗留的孤儿待决提问（§2、§4、§11–13、§15）。
> v0.4.24 变更：内核拆债与「少开 Obsidian」闭环（Phase 3）——从 `src/kernel.ts` 拆出 `src/guard.ts`（纯守卫规则与工具收窄）、`src/transcript.ts`（转录与用量投影）、`src/decisions.ts`（非阻塞问人与筛选状态机），并将全部 `@earendil-works/pi-*` 引用彻底收口至 `src/host.ts` 单文件（兑现 AGENTS.md 硬约束 #2）。新增 `src/proposals.ts`、`src/notify.ts`、`saveConnectors()` 与 `archiveFinishedTasks()`，Web 设置页补齐「规则与提案」审阅/一键应用、`runbook.md`/`memory.md` 在线编辑、采集来源增删与本机一键授权、外部 Webhook 推送通道配置与测试、以及超期已完成任务归档至 `60-Archive/` 与手动轮换 Router 会话；同步修正 §2 与 §15 过时描述。
> v0.4.23 变更：解耦长跑瓶颈（Phase 1）——Router 与 Worker 的 `ask()` 改为全面非阻塞：提问立即登记并释放会话与并发槽位，不再阻塞 Outbox 终态验收；Worker 提问结束后任务转入 `blocked`（受阻），人回答后经 `[回答]` 唤醒 Router 决定是否沿用上次 Worker 会话续跑（§11、§14）。Worker 的 `set_task` 默认禁止写入 `done` / `dropped`，并支持人工显式授权（角色 frontmatter `allow_done: true` 或任务 frontmatter `allow_worker_done: true`，均不暴露给模型工具；Web 新建任务/任务工作台/角色编辑页可直接勾选），授权 Worker 写 `done` 后收尾投影保留 `done` 不再覆写回 `review`（§12）。实现 Router 自动会话轮换：空闲时上下文占用 ≥ 65% 或存活 ≥ 14 天（`config.json` 的 `routerRotatePercent` / `routerRotateDays` 可配，带 10 分钟防抖冷却）自动发 `[轮换交接]` 后新建会话并重置 `createdAt`，同时暴露 `POST /api/router/rotate`（§11）。
> v0.4.22 变更：长跑止血修复（Phase 0）——Router 恢复 `grep` / `find` 且由 `host.ts` 用 vault 边界安全实现包裹（严格跳过隐藏路径、符号链接与硬链接，不调用带 `--hidden` 的外部 `rg`/`fd`）；`recover()` 补齐重启后孤儿 `pending` 决策的超时清理与重挂定时器（决策记录增加 `timeoutAtMs` 消除时区偏移）；`deliverOutbox()` 消除单条毒消息队头阻塞（连续失败 3 次后退避并告警一次，放行后续终态）；Worker 的 `max_minutes` 与停滞改用墙钟轮询抵抗休眠漂移；`connectors.yaml` 增加热重载、stdout 5MB 上限与 `atomicWrite()` 落盘；修复停机异步清理竞态、畸形 `Origin` 返回 500 及 `/api/tasks/:id` 的 `running` 恒真缺陷（§11–12）。
> v0.4.21 变更：对话页升级为 Coding Agent 工作日志范式——每轮过程收进「已工作 Xs · 思考 M 次 · 工具 N 个」折叠轨（工作中自动展开、结束后 450ms 收起），思考用 Arc Pro `ReasoningBlock variant="plain"`、工具用 `ToolCall`/`ToolCallGroup` 的 flush 变体（连续只读合并为「已查阅 N 项」，单次耗时按原始毫秒时间戳计算），结论正文直出，下方按工具计数生成客观回执（已派发/已通知/已更新/无写入）；用户消息改右对齐浅底气泡并在 hover 时显示复制/编辑重发；`formatToolCallData()` 纯结构化适配器根治 `→ {` 原始 JSON 碎片。输入底座恢复 `/` 命令浮层与发送→停止进度环，命令仍只读 `RouterInfo.commands`、模型仍只读 `/api/models`。`GET /api/router` 新增只读 `contextUsage`（pi SDK `session.getContextUsage()` 经 host.ts 投影），输入框显示上下文迷你环；检查器改 Arc `Tabs`（目录 `Timeline` 单行可跳转/只读日程/Worker）并在底部用 Pro `ContextWindow` 显示 100 格紧凑视图，累计用量并排展示，零值遥测不渲染。`POST /api/router/abort` 供人按 Esc/停止键中止当前轮。桌面检查器默认展开并记忆折叠偏好，窄屏为抽屉。
> v0.4.20 变更：对话页重塑为 Coding Agent 风格并接入 AI-Native 命令层——命令模板目录 `90-Meta/prompts/*.md`（pi Prompt Template 格式，人在 Obsidian 增删改）经 `SessionSpec.promptTemplatePaths` 传入 pi `DefaultResourceLoader`（仍不加载用户全局模板），`sessionCommands()` 从会话自动发现 `/` 命令，`GET /api/router` 新增 `commands`，对话页输入底座提供 `/` 浮层（模糊过滤、↑↓/Enter/Esc），发送原文由 pi SDK 自动展开 `$ARGUMENTS`；`runGuard` 把 `prompts` 纳入 `capability_file` 只读保护，`90-Meta/prompts` 变更触发 Router 空闲重开（§12、§10.2）。前端：轮次按触发源四象限分类（human/scheduled/idle/event，动态匹配 `schedules.yaml`，零硬编码），聚焦视图把定时/闲时/事件收成单行折叠、连续静默空跑自动合并为 `×N`，思考与工具调用改无外框平铺步骤，用户消息改极简浅底提示块，过滤条改四格（聚焦/全部/定时/闲时），右栏改活动台账（严格日期降序目录、只读日程脉冲、仅非零的累计遥测），根治 `[标签] [标签]` 重复摘要与「更早」混排、去掉 `0 tok` 死遥测。
> v0.4.19 变更：对话与任务执行页全面重构为双栏工作台（Orca / Multica 信息密集范式）——`/chat` 抛弃 C 端气泡流，改用共享单轴编排流 `AgentStream`（区分内核 `[晨报]`/`[完成]` 折叠唤醒轨与左对齐人类提示块、保留思考/工具/正文真实步骤穿插顺序、恢复每轮耗时与 token 遥测、正文 `T-编号` 自动渲染为可点击任务芯片），配合长会话默认窗口（今日 / 不足补近 8 轮 + 顶部锚定增量加载 + 全量历史搜索）与右侧可折叠上下文栏（待决提问、按天目录、活跃 Worker、累计遥测）；看板 `/board` 与任务页 `/tasks/:id` 路由解耦，点开卡片直达独立全页 `TaskWorkbench`（可折叠任务说明、实时消费 SSE `worker_delta`/`worker_thinking`/`worker_tool` 的执行对话流、状态感知底栏插话/派工/确认停止、右侧属性/待决/产物/历次派工栏）（§10.2）；纯前端改动，内核与 API 不变。
> v0.4.18 变更：前端视觉与交互全面重塑——`styles.css` 收敛中性 oklch 表面层级与字体/圆角令牌，全站共用唯一持久化 `ScreenShell variant="inset"`，接入 `AgentStatus` 顶栏状态胶囊、`AiCommand` 全局 `⌘K` 命令与提问面板、`ConfirmPopover`、`Switch` 与 `RadioCards`；今日页采用紧凑状态条与聚焦待决队列（`j`/`k` 切换、防误触显式提交），看板自动折叠空闲异常列并去除了圆头像，任务详情用 `Tabs` 组织笔记、会话与派工记录，设置、收件箱、对话与审计页补齐中文化、色块选色、等宽排版与骨架屏（§10.2）；纯前端改动，内核与 API 不变。
> v0.4.17 变更：设置页去掉侧栏面板改用 Arc `Tabs`，加回 `PageHeader`，消除双层导航；今日页任务分组同时检查活跃派工与任务状态，`running` 状态的任务不再落入「计划中」（§10.2）；纯视觉变更，内核与 API 不变。
> v0.4.16 变更：今日页顶部加四格状态条（运行中、等你决定、今日任务、今日交付），今日任务按运行中、验收与等待、计划中分组；任务看板默认折叠完成与放弃两列，顶栏按钮可展开，打开的任务在折叠列里时自动展开；设置的外观模式改用分段控件；审计详情列文字与其他列左缘对齐，手机上排序条不再显示不可排序的列，时间列加宽（§10.2）；纯视觉变更，内核与 API 不变。
> v0.4.15 变更：前端页面统一用 `PageContainer` / `PageHeader` / `PageSkeleton`（`web/src/components/Page.tsx`）：一个最大宽度与边距、一个 h1 加说明加主操作，数据未到时显示与最终布局一致的骨架屏而不是空白；收件箱补页内标题并按 Catch Up 的阅读列收窄。应用层补中文字体回退栈，中文下字距归零、行高放宽，`--text-xs` / `--text-sm` 各抬一级；浅色主题补齐 `--surface` 与 `--surface-raised`。清掉任意字号、600 字重、决策卡静止阴影与 em dash 空值占位（§10.2）；纯视觉变更，内核与 API 不变。
> v0.4.14 变更：设置采用 UIArc Settings Page 的分区导航；对话工具文本输出用等宽排版；审计表支持在最近记录中搜索、按执行者筛选和打开完整详情（§10.2）。
> v0.4.13 变更：任务详情、设置日程和收件箱分别接入 UIArc Pro Agent Run、Agent Routines 与 Catch Up，使用现有派工、日程、待决与通知数据（§10.2–10.3）。
> v0.4.12 变更：今日页将待决事项与任务并排，窄屏依次显示，运行信息并入对应任务；共用导航采用平面布局，设置支持跟随系统、亮暗与 Arc 强调色切换（§10.2）。
> v0.4.11 变更：Router 对话原位合入正式转录，正文接续思考预览时保留滚动位置；Composer 采用右侧模型菜单。任务看板支持在列内横滑。侧栏预留收件箱入口并撤下顶栏通知（§10.2–10.3）。
> v0.4.10 变更：Router 对话接入 UIArc Pro Reasoning Block，流式思考展示两行预览与耗时，正文开始时收起预览，历史思考可按段展开（§10.2）。
> v0.4.9 变更：Router 对话与 Worker 详情共用 UIArc Pro 工具调用组。Router 实时工具事件以调用 ID 关联开始和结束，转录提供最终参数与结果。消息输入与模型选择共用 AI Composer（§10.2）。
> v0.4.8 变更：前端整体换用 UIArc 官方设计体系——共用导航与任务看板用 Pro Kanban Board（同屏详情面板沿用原深链，拖动经既有接口提交状态），Router 对话换 Pro AI Chat（SSE 经 respond 桥接，历史以服务端转录为准），今日、设置、审计、首次设置全部换 Arc 原件，删除 shadcn/@base-ui 组件层与旧主题令牌；`bun start` 不再自动打开浏览器（§2、§10.2）。
> v0.4.7 变更：参考 DeepSeek Harness 的 Web 对话布局重做 Router 对话和 Worker 转录，应用浅色主题改为白底、冷灰和蓝色强调；连续的助手活动可按组展开，转录附有 pi 已记录的本地时间、响应耗时和 token 用量（§10）。
> v0.4.6 变更：前端视觉层按 Dracula/Alucard 设计稿重写——色彩 token 从设计稿 hex 精确换算（OKLCh），字体换 Inter/JetBrains Mono，应用壳去掉 shadcn Sidebar 改为自写侧栏，晨报卡/任务卡/看板/对话 composer 逐一对齐设计稿尺寸（§10.2）；纯视觉变更，内核与 API 不变。
> v0.4.5 变更：默认低权限，角色和连接器需从本机显式授权；使用真实 pi SDK 与假模型验证文件工具；任务修订保护人的决定；终态按派工 ID 补送和对账；修复 Web 产物鉴权下载（§11–12）；启动时自动重建过期的前端产物（§2）。
> 对话页沿用 shadcn 聊天组件，区分用户消息、Router 回复和可展开的运行详情；流式回复只在底部自动跟随，待回答问题独立放进抽屉。服务断线时保留历史和草稿，重连后自动刷新（§10.2）。
> v0.4.4 变更：审计日志——谁在何时改了哪个任务、跑了什么命令、问过什么，追加进 `~/.pipa/audit/`，守卫每次裁决记规则码，`status()` 汇总今天撞了几次守卫，设置页有只读面板（§11、§12）；前端流式——增量 100ms 合并首帧立即，历史行与写完的块 memo，重连只在真重连时全量重拉并丢掉冻结的半截文本（§10.2）。
> v0.4.3 变更：任务之间的阻塞——`blocked_by` 记录在等谁，都结束时内核叫 Router 一声 `[解除]`（§4、§5.2、§11）；用量记账——每次 Worker 尝试的用量进派工账本与任务笔记的 `tokens`，`status()` 汇总今天用了多少（§11）；调度幂等锚写清楚——账本记计划时刻，`every` 锚在固定刻度并只补最近一次（修复两处存量缺陷：没有历史的 `every` 日程此前永远不到点；休眠回来后每 tick 只前进一格，§9）。
> v0.4.2 变更：可靠性三件——Worker 失败结构化为 `failure_reason`（§4、§11）；终态 outbox，Worker 结束的汇报崩溃不丢、重启补送（§11）；会话恢复门控，续会话前验证可打开，坏文件进毒名单，Router 的会话坏了不再让内核起不来（§11、§13）。另修复：角色的 `max_minutes` 此前从未生效（roles.ts 误读驼峰键名，时限一直默默用默认 45 分钟）。
> v0.4.1 变更：Router 的写与改收在 vault 内（§12）；任务笔记 frontmatter 的重写守卫改为键序无关、整个丢掉 frontmatter 也拦（修复误拦与漏洞，§12）；ask 超时后问题置为 expired、不再挂在待决项（§11）；Worker 的工具面收敛为 set_task / ask / notify，修复此前误带 dispatch 的泄漏（§12）。
> v0.4 变更：按 AI native 的理念重新划分分工，凡是 LLM 适合做的判断都交给模型，规则写进 vault 的 runbook，代码只留胶水与硬边界（§1、§14）。运行时与包管理改用 Bun（§2）。
> v0.3 变更：交互界面改为 Web（Hono，与 pi SDK 同进程），通知用浏览器通知，dws 降为可选。
> v0.2 变更：运行时由"pi 子进程 + RPC"改为"pi SDK 进程内会话"。
> 前身：dsh-sun-space（DeepSeek Harness 插件，v0.4.3）。

**标注约定**：✅ 已在本机实测；⏳ 尚未验证。日期和证据见附录 C。

---

## 0. TL;DR

pipa 是一个 Bun 进程。里面装着三样东西：一个轻量的内核、用 pi SDK 创建的 Router 与 Worker 会话、一个 Hono 服务和它托管的 Web 界面。知识层是一个 Obsidian vault，规则、记忆、任务、日记都是 Markdown。

分工只有一句话：**模型负责判断，代码负责胶水和边界。** 模型看到的一切就是五个工具、几句唤醒消息，和 vault 里的 runbook。改行为的方式是改 runbook，不是改代码。

```mermaid
flowchart TB
    BR["浏览器<br/>五个页面 · 浏览器通知"]
    OB["Obsidian<br/>看板 · 日记 · runbook · 角色"]

    subgraph K["pipa · 一个 Bun 进程"]
      WEB["Hono · Bun.serve<br/>HTTP API · SSE · 托管前端"]
      SCH["定时器"]
      KER["内核<br/>五个工具 · 待决项 · 并发与超时"]
      AH["pi SDK 会话"]
      R["Router<br/>read · grep · find · write · edit + 五个工具"]
      W["Worker ×N<br/>角色决定工具 · skills · MCP"]
      V[("Vault<br/>Markdown · frontmatter")]
    end

    BR <--> WEB
    WEB --> KER
    SCH -->|"唤醒消息"| R
    KER --> AH
    AH --> R
    AH --> W
    R <-->|"原生文件工具"| V
    W <-->|"原生文件工具"| V
    KER <-->|"frontmatter 原子写入"| V
    OB <--> V
```

---

## 1. 分工：模型做什么，代码做什么

| 判断，交给模型（规则写在 runbook） | 胶水与边界，交给代码 |
|---|---|
| **晨报**：读候选、合并重复、排序、写日记、提出今天做哪几项 | 到点发一句"执行晨报" |
| **分派**：选角色、写派工指令、决定先做谁 | 按角色创建 Worker 会话；并发上限、超时、停滞 |
| **状态流转**：每一次改任务状态都由模型（或人）决定 | 只校验状态取值合法，然后原子地写 frontmatter |
| **验收**：Worker 结束后，判断是完成、退回重做、还是问人 | Worker 结束时把最后回复转给 Router |
| **巡检**：读 `status()`，判断是否异常、要不要提醒人或重派 | 提供运行事实；对卡死的 Worker 计时并终止 |
| **日报与反思**：写日报、要反馈、写反思、提出规则与记忆的修改 | 到点唤醒；人审阅、应用提案 |
| **闲时整理**：归档、补链、整理索引 | 空闲时唤醒 |
| **问什么、什么时候问**：一条消息只问一件事，只在需要人行动时开口 | 登记问题、送到浏览器、把回答送回模型 |
| **采集后的语义**：这条待办值不值得做 | 执行连接器声明的命令，按 `source_id` 去重，把原始数据写成候选笔记 |
| **记忆**：Router 阅读 `memory.md`、提出候选更新 | 只允许人应用更新 |

**分界线**：需要理解内容才能做的，交给模型；不看内容也能做的（计时、读写文件、起会话、计数），交给代码。

---

## 2. 运行时与进程

- **TUI 和 App 共用 daemon。** 两个入口连接同一用户的 Unix socket，后台持有 Kernel、Scheduler 与 Connectors，原生 pi TUI 通过持久伪终端附着到同一个 Router（§15）。`pipa web [--port 7420]` 单独启动 Hono 服务，托管 `web-dist/` 与 SSE。
- **前端是 TanStack Start（SPA 模式）**：React + Tailwind v4（仅作布局工具类）+ UIArc 官方组件体系（`web/src/components/arc/`，foundation 令牌 + CSS Modules，Pro 的 Kanban Board 与 AI Chat 经源码接入）+ TanStack Router/Query，Lucide 图标，Motion 动效。开发用 `bun dev:web` 起 Vite dev server（HMR，`/api` 代理到 7420）；生产 `bun run build:web` 用 Vite 构建成静态产物（`web-dist/`），仍由 Hono 在同一进程托管——生产不需要第二个进程。改后端用 `bun dev`（--hot）；改前端用 `dev:web` 或重新构建。`bun start` 在源码目录存在且产物缺失或过期时自动重建。
- **pi 精确锁定在 1.6.1**，全部 `@earendil-works/pi-*`（含 `pi-tui`）仅从 `src/host.ts` 引入与转出。会话与模型缓存写在 `<VAULT>/.pipa/pi-agent/`，凭证经 `LayeredCredentialStore` 优先读写 `<VAULT>/.pipa/pi-agent/auth.json`，未命中时严格只读回退 `~/.pi/agent/auth.json` 与 `models.json`，对用户 `~/.pi/agent/` 零写入 ✅。
- **pi 官方支持 Bun** 📄：SDK 文档写明可以嵌在 "Node.js or Bun process" 里。pi 给 Bun 准备的两步（注册 Bun 的 OAuth 流、挂上 Bedrock 的懒加载模块）pipa 照做 ✅。
- **服务端依赖保持同源精简**：`@earendil-works/pi-*`（`pi-coding-agent` + `pi-ai` + `pi-tui`，仅由 `src/host.ts` 引入）、`hono`、`croner`、`typebox`。YAML、测试、HTTP 服务都是 Bun 自带的。前端在 `web/` 独立包里，依赖是 React 生态那一套。

---

## 3. 设计原则

1. **LLM 分派，代码执行。** 判断交给模型；代码只做不看内容也能做的事。
2. **规则即 Markdown。** runbook 是行为的唯一来源，模型和人读同一份文件；改行为不改代码。
3. **一切皆文件，vault 是事实。** 任务状态在 frontmatter 里，内核每次都从文件读；Web 页面只是视图。
4. **边界在工具层。** Router 没有 `bash`；Worker 的能力是一份会话配置；能力文件只有人能改。
5. **少占注意力。** 只在需要人行动时开口，一条只问一件事。
6. **外部工具都是可选的。** dws、各家工单平台、各条通道，缺了任何一个系统都照常运行。

---

## 4. 知识层：Vault

```
<VAULT>/
├── 00-Inbox/                 # 人的未整理输入（agent 不写）
├── 10-Projects/  20-Areas/  30-Knowledge/   # 人为主体，agent 只读
├── 40-Journal/2026-11-25.md  # Router 用原生 write/edit 写
├── 50-Tasks/
│   ├── T-20261125-01.md      # 候选与任务是同一份笔记，靠 status 区分
│   └── artifacts/T-20261125-01/   # Worker 的工作目录，产物直接落在这里
├── 60-Archive/
└── 90-Meta/
    ├── pipa.yaml             # 【可同步】非敏感配置：timezone、maxWorkers、workerReadRoots、轮换阈值、TUI 主题
    ├── runbook.md            # 行为规则：晨报 / 分派 / 验收 / 巡检 / 日报 / 反思 / 边界
    ├── memory.md             # 关于人的长期事实，Router 只读
    ├── roles/                # router.md  base.md  与自定义角色
    ├── schedules.yaml        # 定时与闲时
    ├── connectors.yaml       # 采集来源：一条输出 JSON 的命令
    ├── reflections/  proposals/  handoff/
    └── bases/                # Obsidian 视图
└── .pipa/                    # 【本机隐藏目录】自动写入 .gitignore（若使用 iCloud/Dropbox 请注意排除本目录）
    ├── local.json            # (0600) 本机安全边界：trustedRoles、trustedConnectors、web token、notify
    ├── state.json            # 内核运行账本、日程锚点、待决项
    ├── outbox/  sessions/  audit/  pi-agent/  pipa.log
```

**任务笔记的 frontmatter**

```markdown
---
type: task
id: T-20261125-01
title: 整理云效 #4521 的复现步骤
status: candidate        # candidate | ready | running | review | waiting | done | blocked | failed | dropped
source: dingtalk-todo
source_id: dd-todo-123
source_url: https://…
priority: high
planned: 2026-11-25
role: coder
created: 2026-11-25T07:30
updated: 2026-11-25T09:10
journal: "[[J-20261125]]"
tags: []
blocked_by: [T-20261125-00]   # 在等它先完成；等的任务都结束了，内核会清掉这一行并叫 Router 一声
tokens:                       # 各次 Worker 尝试的用量之和，内核在 Worker 结束时写
  input: 18320
  output: 2140
  cache_read: 96400
  cache_write: 0
  cost: 0.0412
---
## 摘要
## 结论
## 执行过程
## 派工指令
```

**状态的含义**由 runbook 解释，模型按它判断。代码只做几件事实性的改动：派工启动时置 `running`（并清掉上一次的 `failure_reason`）；Worker 正常结束时置 `review`；Worker 被中止时置 `failed`，并写 `failure_reason`（timeout / stall / aborted / error；内核重启时打断的记 interrupted）；Worker 结束时把这次尝试的用量加进 `tokens`；在等的任务都结束时清掉 `blocked_by`。其余变更都来自模型或人。`failure_reason` 的含义与该重派还是问人，写在 runbook 的「验收」一节。

**任务之间的阻塞**：`blocked_by` 是在等哪些任务先完成，由模型经 `set_task` 设（内核只校验取值：不能等自己，等的任务必须存在）。内核只认事实——等的任务都到了 done / dropped（failed 不算结束，找不到笔记的更不算），就唤醒 Router 一声 `[解除]` 并把字段清掉，所以同一件事只会叫一次。接不接着做由 Router 决定，内核不拦派工。

**写入纪律**

- 任务笔记的 frontmatter 只能经 `set_task` 改（人或模型都一样），由内核原子地改目标行，不重写正文。
- 正文、日记、反思、提案：模型可用 pi 文件工具在授权范围写入；runbook 和记忆由人应用提案，不由模型直接写。
- 人在 Obsidian 里改状态同样有效：vault 是事实，内核监听文件变化并刷新页面。
- 时间一律本地墙钟、无时区后缀；机器本地信息（会话路径、运行态）不进 vault。

---

## 5. 模型看到的全部接口

### 5.1 五个工具

| 工具 | 谁用 | 作用 |
|---|---|---|
| `set_task(id, status?, title?, priority?, planned?, role?, tags?, blocked_by?)` | Router；Worker 只能改自己那个任务 | 改任务笔记的 frontmatter。`blocked_by` 是在等哪些任务先完成，传 `[]` 取消 |
| `dispatch(id, instructions, role?, fresh?)` | Router | 为任务起一个 Worker 会话。不等待；Worker 结束后内核会带着结果再来找你 |
| `ask(question, options?, multi?, kind?, task_id?, timeout_minutes?)` | Router、Worker | 向人提问，阻塞到有人回答或超时 |
| `notify(text, title?, level?, task_id?)` | Router、Worker | 弹一条浏览器通知，不需要回答 |
| `status()` | Router | 运行事实：各状态任务数、在跑的 Worker 与最近活动、未回答的问题、日程与来源的健康、任务在等谁（`blockedBy`）、今天的用量（`usage`） |

除此之外，Router 有 pi 原生的 `read`、`grep`、`find`、`write`、`edit`，工作目录就是 vault 根。Worker 的工具由角色决定。

### 5.2 唤醒消息

内核只发很短的一句，具体怎么做由 runbook 决定。

| 时机 | 消息 |
|---|---|
| 日程触发 | `[晨报]` `[巡检]` `[日报]` `[对账]` `[闲时整理]` |
| Worker 结束 | `[完成] 任务 T-… 的 Worker 已结束，最后回复：…`（崩溃后补送的带「补送」标记） |
| Worker 中止 | `[失败] 任务 T-… 的 Worker 没有完成（failure_reason: …；原因），最后回复：…` |
| 人回答了问题 | `[回答] 关于 … 的回答是 …` |
| 在等的任务都结束了 | `[解除] 任务 T-… 等的任务都结束了：A（done）、B（dropped）`。只会叫一次：叫过就把 `blocked_by` 清掉 |
| 人在对话页发消息 | 原文 |
| 内核重启 | `[恢复] 内核重启过，这些任务的 Worker 被打断：…` |

---

## 6. 一天的流程

```mermaid
sequenceDiagram
    autonumber
    participant S as 定时器
    participant K as 内核
    participant R as Router
    participant W as Worker
    participant U as 人（浏览器）
    participant V as Vault

    Note over S,V: 工作日 07:30 采集
    S->>K: 采集
    K->>V: 执行连接器，新条目写成候选笔记
    Note over S,V: 08:45 晨报
    S->>R: [晨报]
    R->>V: 读候选，写日记的晨报
    R->>U: ask（筛选：建议今天做哪几项）
    U-->>R: 勾选
    K->>V: 选中的置为 ready
    R->>K: dispatch（选角色、写指令）
    K->>W: 按 roles/xx.md 建会话
    W->>V: 干活，结论写进任务笔记与产物目录
    W-->>K: 结束
    K->>R: [完成] 最后回复…
    R->>V: 读笔记验收，set_task
    Note over S,V: 18:30 日报
    S->>R: [日报]
    R->>V: 写日记的日报
    R->>U: ask（要一条改进建议）
    U-->>R: 反馈
    R->>V: 写反思与提案，由人审阅并应用
```

**筛选**：`ask` 带 `kind: triage` 与任务 ID 列表时，「今日」页渲染成勾选清单。模型在问题文字里给建议，选项默认不勾。人提交后，内核把选中的置为 `ready`，其余默认保留为 `candidate`，也可以由人一并置为 `dropped`；选择结果交回模型，由它继续分派。

**分派**：`dispatch` 默认接着上一次的 Worker 会话（它记得上下文），`fresh: true` 才新开。退回重做因此很自然。

---

## 7. 角色

角色是 `90-Meta/roles/<name>.md`，带 frontmatter 的 Markdown。frontmatter 是能力，正文是系统提示词。

```markdown
---
name: coder
description: 在代码仓库里定位问题、改代码、跑测试
extends: router                  # 默认继承 Router 的 MCP 与 skills
model: magpie/zcode/GLM-5.3      # 省略则用默认模型
thinking: medium
tools: [read, grep, find, ls, bash, write, edit]   # 只能比父角色少
mcp:
  add: [{ name: yunxiao, command: npx, args: ["-y", "@example/yunxiao-mcp"] }]
  remove: [github]
skills:
  add: [dingtalk-doc]
max_minutes: 45
---
（系统提示词正文）
```

`compileRole` 把它变成 `createAgentSession()` 的参数。这一步保证的性质，都由代码保证：

- Router 的工具里没有 `bash`，并且永远带着五个工具。
- Worker 的工具只能比父角色少；没有 `dispatch`，所以派生深度恒为 1。
- skill 只来自角色的清单（pi 会自动发现 `~/.agents/skills/` ✅，所以必须显式过滤）。
- 默认和受信角色的差异见 §12；角色声明不能自行获得额外能力。

选角色是模型的判断：Router 读各角色的 `description` 来决定，也可以由人在任务上指定 `role`。

---

## 8. 采集：连接器即命令

`90-Meta/connectors.yaml` 里一条就是一个来源，值是一条输出 JSON 的命令：

```yaml
connectors:
  - id: mail
    run: python3 ~/bin/unread.py
    items: "items"
    map: { id: "id", title: "subject", url: "link", time: "date" }
  - id: dingtalk-todo          # 可选：装了 dws 才启用
    if: dws
    run: dws todo task list --status false --format json
    items: "items"
    map: { id: "id", title: "subject", time: "deadline" }
```

内核执行命令、取出数组、按映射取字段，然后：

1. 按 `source` 加 `source_id` 对照现有任务笔记去重。
2. 新条目写成 `status: candidate` 的任务笔记，标题取自 `title`，原始 JSON 放进正文的数据块。
3. 连续失败 3 次才发一条通知，然后指数退避，最长 6 小时。

没有专门的适配器类，dws 只是一项可选前提。新接一个来源，增加 YAML 声明，并在机器本地配置 `trustedConnectors` 授权确切的命令文本（附录 A）。

---

## 9. 调度

```yaml
schedules:
  - { id: intake,    cron: "30 7 * * 1-5",  wake: "[晨报前先按 runbook 的「采集」一节确认候选"] }
  - { id: digest,    cron: "45 8 * * 1-5",  wake: "[晨报]", with: intake }
  - { id: sweep,     every: 10m, window: "07:00-22:00", wake: "[对账]" }
  - { id: watchdog,  cron: "0 14,21 * * 1-5", wake: "[巡检]" }
  - { id: eod,       cron: "30 18 * * 1-5", wake: "[日报]" }
  - { id: curate,    idle: { windows: ["12:30-13:30", "19:30-23:00"] }, wake: "[闲时整理]" }
```

- **墙钟驱动**：每 30 秒按 `Date.now()` 检查哪些日程到期，不用长定时器。系统休眠期间单调时钟不走，长定时器会在唤醒后迟到 ⏳。
- **补跑**：错过的触发在宽限期内（默认 2 小时）补一次并标注迟到，超期跳过。同一种唤醒不重叠。
- **幂等锚与两段式投递**：`state.json` 的 `runs` 记计划触发时刻，`scheduleDeliveries` 在交付前先行落盘 `planned` 记录、执行确认后置为 `delivered`，启动恢复时自动补送滞留的 `planned` 交付；`every` 锚在固定刻度上，从没跑过时以启动时刻为第一格。
- **一次性与本地墙钟预览**：除 `cron`/`every`/`idle` 外，正式支持一次性 `at` 日程（「30 分钟后」在提交时刻一次性计算并固化，编辑与重启不重复倒数），`previewSchedule()` 基于配置时区返回完整日期/星期及夏令时缺失或重复时刻建议；取消或过期分别落入 `cancelledSchedules` 与 `missed`。
- **闲时**：只在没有定时任务、没有交互、Worker 都空闲时才发。

日程在 Obsidian 或桌面端「定时日程」页维护；桌面端与 Web 设置页均支持启停与「立即运行」。

---

## 10. Web

### 10.1 接口

| 路由 | 作用 |
|---|---|
| `GET /api/state` | 启动快照：任务、待决项、在跑的 Worker、日程、来源、系统状态 |
| `GET /api/events` | SSE：任务变化、待决项、Worker 活动、对话文本增量、通知 |
| `GET /api/tasks/:id`、`GET /api/tasks/:id/transcript`、`GET /api/tasks/:id/artifacts/*` | 任务详情、会话转录、产物 |
| `POST /api/tasks` | 人直接建任务 |
| `POST /api/tasks/:id/status`、`POST /api/tasks/:id/dispatch`、`POST /api/tasks/:id/abort` | 改状态、派工、中止 |
| `POST /api/tasks/:id/message` | 给 Worker 插话或续话 |
| `POST /api/decisions/:id/answer` | 回答 |
| `GET /api/router`、`POST /api/router/message`、`POST /api/router/abort` | Router 快照（含转录与只读上下文占用）、与 Router 对话、人中止当前轮 |
| `POST /api/schedules/:id/run`、`POST /api/schedules/:id/toggle` | 立即运行、启停 |
| `POST /api/setup` | 首次启动：指定 vault 目录 |

### 10.2 页面

共用布局采用单一持久化的 UIArc Pro `ScreenShell`（`variant="inset"`），窄屏由顶部按钮打开导航，左侧栏支持 `[` 快捷键折叠并持久化到 `localStorage`，底部显示知识库名称与 Worker 槽位。主入口为**今日 `/`、看板 `/board`、对话 `/chat`、收件箱 `/inbox`**，管理分区含**审计 `/audit`、设置 `/settings`**，另在「正在执行」分节动态列出活跃 Worker 任务。看板与任务详情页路由独立，点开任务卡片或侧栏执行项直接进入独立全页任务与 Worker 工作台 `/tasks/:id`。顶栏显示基于真实快照与工具流的 `AgentStatus` 状态胶囊与 32px 亮暗快捷切换；全局 `⌘K` 打开 `AiCommand` 命令面板，支持搜索导航/任务/操作与按 `Tab` 切到 Router 快速提问（复用 `/api/router/message` 与 SSE）。未配置 vault 时整页只显示初始化向导。

| 页面 | 内容 | 人的动作 |
|---|---|---|
| 今日 | 四格紧凑状态条、聚焦待决队列（`j`/`k` 切换、多选/单选卡片显式提交）、按运行状态分组的今日任务 | 切换待决、回答、勾选、新建、打开任务 |
| 看板 | 核心四列（候选/就绪/执行中/待审），等待/阻塞/失败非空时自动展开，已结束两列默认折叠可展开；卡片显示等宽 ID、角色标签与阻塞计数 | 横滑查看状态、筛选、搜索、新建、打开独立任务页、拖动改状态 |
| 任务执行页 | 双栏工作台（`/tasks/:id`）：左栏为可折叠任务说明、共享单轴实时 Worker 执行对话流与状态感知操作底栏；右栏为属性、待决提问、交付产物与历次派工记录 | 派工、实时看日志、插话、确认停止、就地回答待决、下载产物、改状态 |
| 对话 | Coding Agent 双栏控制室（`/chat`）：单行顶栏（`AgentStatus` + 四格 `SegmentedControl` + 图标搜索 + 检查器开关）；左栏每轮为「用户右对齐气泡 → 已工作折叠轨（思考/工具/中间正文）→ 结论正文 → 客观回执 → 非零耗时/用量尾注」，后台轮次收成单行、连续静默合并为 `×N`；`ask` 挂起时在当前轮末尾内联提问卡（选项胶囊 + 自由回复）；底部为完整 `AiComposer`（`/` 命令浮层、模型选择、上下文迷你环、发送→停止进度环、工作中 Enter 即插话、Esc 停止）；右栏默认展开的 `Tabs` 检查器（`Timeline` 目录/只读日程/Worker + `ContextWindow` 格子视图） | 发消息、`/` 命令、插话/停止、筛选/搜历史、按天定位、换模型、跳转任务与回答 |
| 收件箱 | Catch Up 分组展示待决事项、今日已回答、今日 Worker 交付和通知 | 展开、回答、查看任务、标记已读 |
| 设置 | 外观（含 8 色实时强调色块）、Agent Routines（`Switch` 启停与倒计时）、采集来源（等宽命令与状态标签）、通知和系统信息（含一键复制） | 切换分区、调整外观、展开日程、启停、立即运行、立即采集 |
| 审计 | Sortable Data Table 展示最近 100 条审计记录，等宽时间/对象列，加载态使用骨架屏 | 刷新、搜索、按执行者筛选、按列排序、打开详情 |

看板负责全局态势总览与拖拽流转（拖动仅在放下时提交状态，成功或失败都重新读取服务端数据）；点击任务卡片进入独立全页 `/tasks/:id`，通过 `ScreenShell` 面包屑随时返回看板。`/chat` 与 `/tasks/:id` 共享同一套 `AgentStream` 单轴执行流与可折叠右侧上下文栏（桌面端持久化开关，窄屏自动切为抽屉浮层）。

今日页顶部为紧凑四格状态条，待决卡片只展开当前焦点项并用底部队列条与 `j`/`k` 切换，单选改用 `RadioCards` 选中后显式提交以防误触。无待决项时页面收窄为阅读宽度，有待决项时桌面端双栏并排、窄屏单列。

`/tasks/:id` 任务页顶部在无会话时自动展开任务说明正文、有 Worker 会话时收折为两行摘要，将主画布留给 Worker 的完整执行轨迹；同时前端事件桥按 `taskId` 消费 SSE 的 `worker_delta`、`worker_thinking` 与 `worker_tool` 事件（不触发查询失效），实现运行中实时流式输出与结束平滑合入转录。底部操作栏按任务状态在「运行中插话 + `ConfirmPopover` 停止」与「选角色/新开会话派工」间自动切换。Agent Routines 使用中文标题与开关控件显示内核返回的上次与下次触发时间，只有人点「立即运行」或开关时浏览器才发起请求，日程规则在 vault 中编辑。

所有普通页面共用 `PageContainer`（含标准、`narrow` 与 `reading` 三档宽）和 `PageHeader`。首次加载用 `PageSkeleton` 按最终布局占位，不再返回空白。

`web/src/styles.css` 在 Arc `foundation.css` 之后定义浅色/深色四阶低饱和中性表面令牌（`--background` / `--surface` / `--surface-raised` / `--surface-muted`）、中文字体与等宽栈、排版刻度以及统一圆角令牌（`--radius-control` / `--radius-panel` / `--radius-surface`）。外观模式（跟随系统、浅色、深色）与八种 Arc 强调色（同步暴露 `[data-accent-swatch]` 供设置页色块复用）存于浏览器。

SSE 事件经 TanStack Query 失效驱动页面刷新（300ms 防抖）。Router 对话页直接订阅 `live.ts` 的 SSE 实时流与工具调用缓冲（增量按 100ms 合并、`web/src/lib/stream.ts`，纯模块可单测），全局 `⌘K` 命令面板经 `web/src/lib/router-stream.ts` 复用同一套实时流；断线保留历史与草稿并在外壳显示重连提示。每个任务带"在 Obsidian 中打开"的链接，配置文件与笔记正文在 Obsidian 里改。

Router 对话页按 `AGENTS.md` 规则区分内核唤醒（带时间戳头的 `[晨报]`/`[完成]`/`[回答]` 等）与人的直接发言。轮次由纯函数 `classifyTurn` 做四象限分类：`[标签]` 动态匹配 `schedules.yaml` 里有 `cron`/`every` 的项为定时、含 `idle` 的项（或标签含「闲时」）为闲时、其余时间戳回调为事件，人发的消息为对话——前端零业务硬编码。聚焦对话视图（默认）把后台轮次收成单行折叠（分类角标 + 标签 + 单行摘要 + 动作徽标 + 时间），点开在左细线下内联完整轨迹；统计每轮对有写动作工具的调用数（dispatch/set_task/ask/notify/write/edit），没有就是静默空跑，相邻同标签的静默闲时/定时自动合并为一条 `×N` 聚合并（带写动作的绝不并入）。单行摘要按「唤醒正文 → 助手末条回复 → 纯客观工具计数」三级去重，根治 `[标签] [标签]` 重复。人的发言采用右对齐浅底气泡（hover 显示时间、复制与编辑重发），过程收进「已工作 Xs · 思考 M 次 · 工具 N 个」折叠轨：思考用 `ReasoningBlock variant="plain"`，工具用 `ToolCall` 的 flush 单行与 `ToolCallGroup` 的「已查阅 N 项」只读分组，中间正文留在轨内；最后的结论正文直出，下方按工具计数生成客观回执，轮次尾注只渲染有值的字段且复制键内联最右。正文中的 `T-YYYYMMDD-NN` 自动渲染为可点击任务芯片并带 `HoverCard` 预览。面对常驻单会话长期增长的记录，默认渲染今日全部轮次（不足 6 轮自动向前补足至近 8 轮），支持顶部滚动位置锚定的分段加载、四格过滤（聚焦/全部/定时/闲时）、右侧按天目录快速定位与跨全量历史关键词检索；右栏目录严格日期降序且「更早」恒置末位。Router 与 Worker 的执行页共用同一套工作日志轨迹，用量遥测只在非零时显示。

对话页的输入底座是 UIArc Pro `AiComposer` 的受控版：`/` 命令浮层只渲染 `GET /api/router` 返回的 `commands`——由 `sessionCommands()` 从 pi 会话自动发现 `90-Meta/prompts/*.md` 模板与角色 skill（支持 `$1`/`$ARGUMENTS` 参数占位），支持关键词过滤与 ↑/↓/Enter/Tab/Esc，选中即填充斜杠命令，发送原文由 pi SDK 在 `session.prompt()` 内自动展开；模型切换器同样来自 pi SDK 的可用模型清单，前端不硬编码任何业务快捷词、命令或模型。工作中输入框保持可发送（Enter 即插话），发送键变成带进度环的停止键，Esc 调 `POST /api/router/abort` 中止当前轮。输入框工具栏的上下文迷你环读 `RouterInfo.contextUsage`，检查器底部的 `ContextWindow` 用同一读数生成格子视图；两者都只在有非零读数时渲染。手动跑日程的入口只在设置页。

转录可选字段 `at`、`durationMs`、`outcome` 和 `usage` 来自 pi 已记录的消息。`at` 走 Pipa 配置时区，耗时是已记录的模型响应时间，token 统计按显示组的模型步骤累加。缺少这些字段的旧记录照常显示正文和工具详情。

### 10.3 浏览器通知

`ask` 与 `notify` 经 SSE 到达页面，ask 与 urgent 在浏览器授权后弹出。收件箱的 Catch Up 从快照展示待决项、今日已回答的事项与近期 Worker 交付，并合入浏览器收到的最近 30 条通知；与决策重复的通知只显示一次。已读标记与通知缓冲保留在当前打开的页面会话中。待决事项须通过回答处理。

**边界**：通知只能到达已经打开的页面。页面没开时不会有提醒，待决项留在"今日"页，打开即见。可以把页面安装成 PWA 并加入登录启动项来缓解。

### 10.4 本地访问

默认仅绑定 `127.0.0.1`。首次打开的 URL fragment 带随机令牌；前端保存后清除 fragment，普通 API 走 `Authorization`，仅 EventSource 使用查询参数。服务端校验 `Host` 与 `Origin`。产物通过鉴权请求下载，禁止跟随符号链接、作为附件而非同源页面打开。

---

## 11. 可靠性

- **`ask` 是阻塞的。** 模型发问后停在那里等，回答到了就地继续。等待期间会话保持"忙"，其他唤醒消息排队。
- **超时即关闭。** `ask` 等到超时就返回 `answered: false`，问题置为 `expired`，不再挂在"今日"页的待决项里；事后补答会得到"这个问题已经关闭了"。
- **终态 outbox。** Worker 结束先按派工 ID 保存报告。账本和笔记按该 ID 对账；笔记在同一次原子更新中写累计用量和投影标记，补送不重记。Router 空闲时串行处理，模型正常返回后才删除；中断或失败保留并重试。发生在确认前的崩溃仍可能让 Router 看到同一 ID 两次，不承诺恰好一次。
- **会话恢复门控。** 续用上次会话前先验证文件真的能打开：打不开就换新会话、在派工提示里明说"连续性中断"（让它从任务笔记读起）、坏文件进 `state.json` 的毒名单不再重试。Router 自己的会话文件坏了也一样——换新会话并向人说明记忆丢失，不再让整个内核起不来。
- **失败结构化。** 置 `failed` 一律写 `failure_reason`（事实代码，不判断内容）；含义与处置写在 runbook。
- **任务之间的阻塞。** `blocked_by` 记录一个任务在等哪些任务。内核只认事实：等的任务都到了 done / dropped，就唤醒 Router 一声 `[解除]`，然后把字段清掉——所以只会叫一次。failed 不算结束，找不到笔记的更不算（一个手写错的 ID 不会让任务悄悄放开）。`set_task`、文件监听（人在 Obsidian 里改）、启动扫描三条路都通向同一个判断。接不接着做由 Router 决定，内核不拦派工。
- **用量记账。** 模型每回复一条，内核就把 pi 上报的用量累加进这次 Worker 尝试（派工账本里的 `usage`），结束时与任务笔记里已有的 `tokens` 相加；崩溃后补送的终态也带着用量。Router 自己的用量不属于任何任务，只在 `status()` 里汇报（本次内核启动以来）。内核被打断的尝试没有用量记录。
- **审计日志。** 谁在何时做了什么，追加进 `<VAULT>/.pipa/audit/YYYY-MM.jsonl`（一月一文件，权限 0600，坏行跳过、断电留下的半截行下次写入时自愈）：改任务记前后状态（其余字段只记名字）、派工记派给谁、守卫每次裁决记规则码、Worker 的 bash 记脱敏后的命令、问人与回答只留脱敏短片段。正文、完整 prompt、密钥与绝对路径从不进日志；写不进去不挡正事但会报错。人在 Obsidian 里的改动按「不是内核/连接器/agent 刚写过的」归因——自己人的写入窗口内不记，宁可漏一条，不把 agent 的写入记到人头上。`status()` 汇总今天撞了几次守卫（`guardBlocks`），设置页有只读面板（`GET /api/audit`）。
- **Router 忙时排队，闲时才启动新一轮。** 内核用 `followUp` 与 `prompt` 区分。
- **vault 是事实。** 内核与页面每次从文件读任务状态；Web 断线重连后重新拉快照。
- **人的决定优先。** 排队与运行保存预期任务修订；比较任务 frontmatter 中的业务属性，不比较正文与记账字段。人工取消、改期等改动使旧派工或筛选失效；旧终态保留产物和用量，只报告事实。运行中重复派工返回现有 ID。重启时先对账，再标记被打断的派工；任务已改动则保留其现状。
- **超时与停滞**：Worker 超过角色的 `max_minutes`，或 15 分钟没有任何活动，内核按墙钟轮询判定（抵抗系统休眠时的单调时钟漂移），终止它、置 `failed` 并唤醒 Router。
- **待决项恢复与过期**：提问记录写入 `timeoutAtMs`；重启时已过期的 `pending` 决策立即置 `expired`，未过期的重挂到期定时器并由墙钟定期清扫。
- **Outbox 防队头阻塞**：单条终态汇报连续投递失败 3 次后转入指数退避并告警一次，不再阻塞后续任务的终态验收。
- **Router 自动轮换**：空闲时若上下文占用达到阈值（默认 65%，且当前会话已有消息）或存活超过设定天数（默认 14 天），内核自动发一轮 `[轮换交接]` 请 Router 把未完脉络写入今日日记「交接摘要」，随后新建 `SessionManager` 并重置 `createdAt`（10 分钟冷却防抖；交接失败不阻塞切换）；亦支持 `POST /api/router/rotate` 手动触发。
- **全面非阻塞 `ask()`**：Router 与 Worker 提问均立即落盘 `Decision` 并返回 `{ pending: true, decisionId }`，释放会话与并发槽位；Worker 提问结束后任务转入 `blocked`（受阻），不误发 `[完成]`；人提交回答后统一以 `[回答]` 唤醒 Router 续跑。
- **诚实边界**：外部副作用不保证恰好发生一次，所以 runbook 要求重复外部写操作之前先核对。

---

## 12. 边界

| 边界 | 实现 |
|---|---|
| Router | 无 bash、MCP 和 skills；可用 `read`/`grep`/`find`/`ls`/`write`/`edit` 在 vault 范围访问非隐藏普通文件（`grep`/`find` 在 `host.ts` 按 vault 边界包裹，跳过隐藏路径、符号链接与硬链接） |
| 默认 Worker | 无 bash、MCP 和 skills；读取自己的任务、产物及本机授权资料；只写自己的任务正文和产物 |
| Worker 不能再派生 | `makeTools` 只给 set_task / ask / notify |
| Worker 默认禁写终态 | `set_task` 对 Worker 禁止写 `dropped`，且默认禁止写 `done`；仅当角色 `allow_done: true` 或任务 `allow_worker_done: true`（均仅人可改，不进模型工具参数）时放行 `done` |
| 任务 frontmatter 只能经 `set_task` 改 | 预检归一化后的 `edits[]`，写入前再检查实际目标与结果；拒绝符号链接和硬链接 |
| 只有人应用配置与规则 | 拦角色、skills、prompts（`90-Meta/prompts/` 命令模板）、`pipa.yaml`、schedules、connectors、mcp、runbook、memory；`.pipa/` 隐藏目录对 Router 和 Worker 均不可读写 |
| 显式授权 | `trustedRoles` 才能启用角色声明的额外能力；`trustedConnectors` 绑定来源 ID 与命令文本，默认均为空 |

**不是 OS 沙箱。** 显式授权的角色和连接器仍以当前 OS 用户运行。`DENY` 只是纵深防御，不是动作级审批；生产化前仍需文件、进程与网络隔离。读到的数据可能发给配置的模型服务商；审计脱敏不等于转录脱敏。守卫回归由 `tests/guard.test.ts` 与 `tests/host.test.ts` 覆盖：

| rule | 拦的是什么 |
|---|---|
| `router_bash` | Router 调 bash |
| `untrusted_bash` | 默认 Worker 的任意命令 |
| `read_scope` | 文件读取、列表超出授权范围或目标无效 |
| `deny_bash` | 受信 Worker 的 bash 命中 DENY 清单 |
| `router_outside_vault` | Router 写 / 改 vault 之外的文件 |
| `capability_file` | 改角色、prompts 命令模板、`pipa.yaml`、connectors.yaml、mcp.json |
| `not_own_note` | Worker 改别的任务的笔记 |
| `frontmatter` | 绕过 set_task 改任务 frontmatter |
| `worker_scope` | Worker 写产物目录与自己笔记之外的地方 |

---

## 13. 状态文件

运行态放在 `<VAULT>/.pipa/state.json`，原子写入。里面只有内核离开它就无法工作的事实：

```json
{
  "router": { "sessionFile": "…" },
  "decisions": [ { "id": "…", "kind": "triage", "question": "…", "options": [], "status": "pending" } ],
  "assignments": [ { "id": "…", "taskId": "T-20261125-01", "role": "coder", "status": "running", "sessionFile": "…" } ],
  "runs": { "digest": "2026-11-25T08:45:02" },
  "disabled": ["curate"],
  "poisonedSessions": []
}
```

没有数据库。任务状态在 vault 里，会话转录在 `<VAULT>/.pipa/sessions/` 里；没送到的终态汇报在 `<VAULT>/.pipa/outbox/` 里，送掉即删；审计日志在 `<VAULT>/.pipa/audit/YYYY-MM.jsonl` 里，只追加、只读；用户全局 `~/.config/pipa/last-vault`（支持 `$XDG_CONFIG_HOME/pipa`）仅保存上次打开的 Vault 路径指针（仍使用旧 `~/.pipa/config.json` 的 Vault 会在首次打开时无损复制迁移至新双层结构）。

---

## 14. 相对 v0.3 的调整

| v0.3 里的机制 | v0.4 |
|---|---|
| 代码里的状态机与"谁可以触发哪次迁移"的权限表 | 模型经 `set_task` 决定；代码只校验取值；含义写在 runbook |
| `routes.yaml` 路由匹配引擎 | Router 读角色描述来选 |
| 结构化汇报契约 `pipa_report`，没有终态汇报算失败 | Worker 的最后回复就是汇报；Router 读笔记验收 |
| 待决项按种类配置的过期与升级策略表 | 只有超时时长；要不要再提醒由巡检里的模型判断 |
| 九张表的 SQLite 账本 | 一个 JSON 文件 |
| 提问后结束运行、回答后再续跑的编排 | v0.4.23 回归全面非阻塞 `ask`：Router/Worker 问完即释放槽位，任务挂 `blocked`，人答完经 `[回答]` 唤醒续跑 |
| 候选升格为任务的复制流程 | 同一份笔记，只改 `status` |
| `journal_write`、`vault_read` 等十余个自定义工具 | 五个工具；读写文件用 pi 原生工具 |
| 连接器 SPI 与逐来源的适配器类 | 一条命令就是一条连接器 |
| 外部写动作的批准令牌、命令摘要绑定 | 一份黑名单；批准令牌等出现第一个需要外部写的角色时再加 |
| Watchdog 的代码规则 | 定时唤醒 Router，让它读 `status()` 判断 |

---

## 15. 代码结构与量级

### 本机启动与终端连接

同一个用户配置目录对应一个 daemon。在选择 Vault 之前就取得 `run/daemon.lock` 的 OS 排他锁。App 和 `pipa [tui] [vault]` 启动时优先连接已就绪的 Unix socket，同时启动时共同等待持锁实例。显式指定 Vault 会切换共享的当前 Vault。Web 兼容入口继续独立运行并遵守 Vault 锁。

daemon 拥有 Kernel、Scheduler 和 Router。App 使用 Unix socket 请求和事件。后台进程运行在 GNU Screen 提供的持久伪终端中（macOS 自带 `/usr/bin/screen`，Linux 需要安装 GNU Screen）。在第一次终端连接时挂载 pi 的 `InteractiveMode`、已有扩展与侧栏。`/login`、`/new`、`/resume` 由原生 pi 处理；终端重连继续原会话，第二个终端接手显示。关闭终端或输入 `/quit` 只断开显示。切换 Vault 会断开旧 Vault 的终端，再次运行 `pipa` 可进入新 Vault。

每个 Vault 运行态有独立的事件总线；daemon 只转发当前 Vault 的事件，并在切换时通知已连接的桌面端重新订阅。订阅快照附带同一 Vault 的后台状态；桌面先应用快照和水位，再消费后续事件。连接或 Vault 变更后忽略旧读响应，断线期间保留最后一次工作区视图，切换 Vault 时清除旧详情和未发送队列。首次连接未拿到快照前单独显示连接状态，不进入空工作台。

桌面聊天发送、建任务、立即触发日程各自使用稳定的 `requestId`，离线聊天项在入队时就分配编号。写入或回执查询绑定原 Vault；切换时在途写入的回执仍归原 Vault。丢失回执时，桌面会在有限时间内只读查询 `requests.get`；查不到或切换了 Vault 时提示「结果待确认」，不自动重放。回执表示 daemon 接收或裁决请求，不代表 Router 或日程的后续工作已完成；业务变更与回执账本也不是同一个事务。

关闭窗口保留 App（含菜单栏和通知）及后台；Cmd+Q 退出 App 后后台继续，但 App 不再发送系统通知。登录项启动的是 App，而非独立的后台登录服务；桌面设置和菜单栏共用停止确认。

TUI 底栏和 App 设置页显示 daemon PID。`pipa daemon` 输出 PID、Vault 和 socket，前台新启动的 daemon 可用 Ctrl+C 停止；连接已有实例时仅输出状态。

桌面测试：`bun run check:desktop` 检查 NSH 项目，`bun run test:desktop` 运行 Rust 和无头 UI 测试，`bun run test:desktop:smoke` 在 AppKit 上走真实 Rust Unix socket、daemon 和临时 Vault，使用假模型覆盖流式断线恢复、另一客户端切换 Vault、写入回执丢失及无法确认的分支。后者不是安装包验证。

### TUI 命令

pipa 命令统一以 `/pipa:` 开头，不保留无前缀的别名，避免与 pi 原生或其他扩展混淆。pi 的 `/login`、`/new` 等原生命令不变。

| 命令 | 行为 |
|---|---|
| `/pipa:ask` | 打开待决作答面板（仍支持 Alt+A） |
| `/pipa:panel` | 展开/收起侧栏；不自动切换焦点（仍支持 Alt+B） |
| `/pipa:tasks` | 打开任务页并聚焦侧栏；窄屏打开抽屉 |
| `/pipa:workers` | 打开 Worker 页并聚焦侧栏；窄屏打开抽屉 |
| `/pipa:today`、`/pipa:yesterday`、`/pipa:status`、`/pipa:task` | Vault 自带提示模板；参数展开仍由 pi 执行 |

`90-Meta/prompts/*.md` 仅在资源加载时给命令名加 `pipa:`，不修改文件名或内容；用户自建模板同样适用，已带前缀则保持原名。Web 的命令发现也透传这些运行时名称。取消 `Alt+]`，点击侧栏或用上述任务/Worker 命令聚焦，Esc 返回输入（任务详情先返回列表）。旧版本变更行保留历史命令名，以本节为准。

### TUI 交互不变量

- 任务列表与总览以稳定 ID 保持选择，后台插入/重排不改变操作目标；对象消失后回退到当前列表首项，空列表无选中项。待决问题保留当前 ID 与草稿，当前问题消失后回退至原索引相邻项；队列清空关闭浮层。
- 回答请求绑定原问题 ID，旧请求返回不清空下一题草稿或显示上一题错误；提交期间不接受重复键盘/鼠标作答，队列更新立即清理旧点击区域。
- 常驻分栏与窄屏抽屉共用原生 `ScrollView` 的滚动与跟随状态。只有键盘导航/切页才追选，后台重绘、PageUp/PageDown 和滚轮不把列表拉回选中项。
- Worker 页默认跟随末尾；手动上滚暂停，后续增量不强制到底，底栏提示当前跟随状态。`End` 或滚回底部恢复，`Home` 定位开头；显式切换 Worker 恢复跟随。任务与总览不随内容增长自动到底。

### TUI 读取与恢复

- `extensions/snapshot-feed.ts` 是可重建的会话级 UI 读模型，不保存第二份任务账本。`createPipaExtensions()` 为三类扩展注入同一实例；单独挂载扩展时可独立创建。首轮请求合并，目录/状态事件短暂合并，提问及时刷新。请求期间收到变更或显式刷新会串行补拉，不发布已失效结果；最后一个订阅者退出后清缓存与订阅，并用代次隔离未完成请求。
- 快照失败保留上一次成功数据，状态栏、侧栏显示错误；`r`、`/pipa:ask` 可重试。待决浮层在加载前即占用打开锁，防止并发开窗；退出关闭旧浮层，旧请求不能覆盖新会话。
- 任务详情按视图代次隔离，关闭重开同一任务也不接收旧响应。同一详情刷新串行合并，错误可见且不抹掉已有正文。
- Worker 流按派工 ID 隔离。步骤完成先保留临时转录，只有正式转录确认包含该项才移交；读取失败、下一轮开始或请求期间新步骤完成都不删除未确认输出。单任务读取串行合并；正式转录缓存最多 24 个任务、每任务最近 200 项，临时完成消息每任务最多 12 项；这些均是 UI 预览缓存，不修改原始会话。
- Router 会话切换时暂停任务详情与 Worker 读取，旧响应不回写；重开后重新读取 Worker 历史。Worker 插话草稿绑定输入时的任务，成功才清空，失败保留并可回车重试；请求期间不接受重复提交或点击换目标。

### TUI 交付检查

- 任务详情保留摘要，`v` 重新读取完整任务正文；`a` 从全部产物中选择（不受侧栏前 12 项限制），点击产物行也可预览；`h` 重新读取当前/最近一次 Worker 会话的完整转录，不受侧栏最近 12 项、缓存 200 项和单条 8 行摘要限制。Worker 页同样提供 `h`。完整记录包含输入、正文、已有思考、工具参数与结果，是打开时的只读快照，不代表跨所有派工的合并历史。
- `extensions/viewer.ts` 使用原生 `ScrollView` 与 `Input` 提供有界视口、方向键/翻页、Home/End、`/` 搜索和 `n`/`N` 命中导航；所有外部文字先清除终端指令与控制字符，仅按原文显示，HTML 不执行。Esc 返回原视图，不改变任务状态，也不替人或模型验收；既有人工改状态/插话路径保持不变。
- `src/artifacts.ts` 为人类客户端提供只读 `tasks.artifact(id, path)`；不属于模型工具，不扩大 Worker/Router 能力。校验任务 ID、相对路径与真实路径，禁止逃出该任务产物目录和经任一级符号链接访问；以只读/NOFOLLOW/NONBLOCK 打开并检查独立普通文件，拒绝硬链接与特殊文件。读取有 512 KiB 上限，严格 UTF-8 解码；非文本、无效编码和超限文件仅返回大小/原因，不返回正文或机器绝对路径，不调用外部程序。Web 产物仍只以附件下载，此次没有新增 HTTP 预览路由。
- 查看器一次只开一个，读取失败显示错误；会话退出会关闭浮层并隔离晚到结果。打开全文/转录始终经薄接口读取，不复用截断后的摘要。无任何任务、产物、能力文件写入。

桌面端位于 `src/desktop/`，使用自己的 `tsconfig.json` 和 NSH JSX 类型，由 `bun run check:desktop` 检查；根 TypeScript 工程排除该目录。开发机按 NSH 官方布局将完整发行包安装到 `~/.nsh`，`~/.local/bin/nsh` 链接到 `~/.nsh/bin/nsh`，并将 `~/.local/bin` 加入 PATH。首次安装可运行 `curl -fsSL https://nsh.dev/install.sh | NSH_VERSION=v0.8.1 sh`，CLI 与 Rust 扩展均使用 0.8.1。在仓库根目录用 `bun run dev:desktop` 启动，在 `src/desktop/` 内也可直接用 `nsh dev`；测试运行 `bun run test:desktop`，真实原生输入验证用 `nsh test --target macos --filter chat`（在 `src/desktop/` 内运行）。

桌面对话输入以开头的 `/` 命令词触发浮层，从 Router 返回的 `commands` 读取名称与描述并过滤，支持鼠标、↑/↓ 与 Enter/Tab 补全，Esc 关闭。补全后保留输入焦点并追加空格以填写参数。默认 Enter 发送，Shift+Enter 换行；补全打开且存在候选时 Enter 填入候选，中文输入法组合期间让原生输入处理选词。输入底栏保留模型选择、上下文与发送/停止操作。

桌面对话把一轮回复的工作过程默认折叠成单行摘要，汇总耗时、调用数和失败数。展开后按步骤列出思考、工具调用与文件编辑。思考正文、工具参数和结果可逐项展开。回复正文始终可见，流式记录交接为正式转录时保留工作过程和工具详情的展开状态。历史记录缺少工具结果时标为「无执行结果」。

### 文件结构

```
pipa/
├── ARCHITECTURE.md
├── package.json  tsconfig.json
├── src/
│   ├── cli.ts           # CLI 入口：默认进 TUI，支持 web / init
│   ├── boot.ts          # 无头启动：加载 Vault 双层配置、Store、Audit、Kernel、Scheduler 与 Connectors
│   ├── main.ts          # Web 兼容入口（bun start / bun dev）
│   ├── logger.ts        # TUI 模式下接管 console.* 脱敏并写入 .pipa/pipa.log
│   ├── config.ts        # Vault 双层配置（90-Meta/pipa.yaml + .pipa/local.json）、寻址与迁移
│   ├── state.ts         # <VAULT>/.pipa/state.json 原子写入
│   ├── outbox.ts        # Worker 终态汇报的落盘与补送（崩溃安全的投递）
│   ├── audit.ts         # 追加式审计日志：按月分文件、脱敏、人的改动的归因
│   ├── bus.ts           # 内核事件总线，接到 SSE、TUI 与可选 Webhook 推送
│   ├── clock.ts         # 本地日期与时间
│   ├── vault.ts         # frontmatter 解析与局部原子写入、任务列表、60-Archive 归档、目录监听
│   ├── roles.ts         # 读取、继承与保存（含 allow_done）
│   ├── host.ts          # 唯一引入 pi SDK 与 pi-tui 的文件：LayeredCredentialStore、ModelRuntime、建会话、原语转出
│   ├── guard.ts         # 纯守卫规则、DENY、frontmatter 校验与 Router/Worker 工具收窄
│   ├── transcript.ts    # 会话消息与用量投影
│   ├── decisions.ts     # 非阻塞问人、triage 冲突校验、墙钟到期与重启恢复
│   ├── proposals.ts     # 90-Meta/proposals 审阅归档与 runbook/memory 原子写入
│   ├── notify.ts        # 可选外部 Webhook 推送通道与测试发送
│   ├── scheduler.ts     # 墙钟检查、一次性 at 与两段式投递、DST 预览、补跑、闲时闸门
│   ├── connectors.ts    # 执行命令、去重、熔断、YAML 保存
│   ├── tools.ts         # 五个工具
│   ├── kernel.ts        # 编排：Router 生命周期/轮换、Worker 派工池、Outbox 投递、阻塞解除
│   ├── contract.ts      # 跨前端/TUI/桌面端共享契约与协议 DTO（src/web/contract.ts 兼容转出）
│   ├── lock.ts          # OS 级 flock Vault 独占锁、0700 私有运行目录与 Unix socket UID 校验
│   ├── protocol.ts      # Unix domain socket NDJSON v1 帧解析与方法清单
│   ├── daemon.ts        # 独立用户级后台服务（pipa daemon）：订阅水位、实体队列与请求幂等
│   ├── daemon-client.ts # Bun/Node 侧 Unix socket 重连客户端（用于测试与 CLI 交互）
│   ├── artifacts.ts     # 人类客户端只读产物预览与安全导出：路径/独立文件守卫与有界 UTF-8 读取
│   ├── snapshot.ts      # Web、TUI 与桌面端轻客户端共用的 StateSnapshot / TaskDetail 投影
│   ├── client-api.ts    # TUI 扩展与轻客户端共用的异步业务薄接口（复用 contract.ts，预创建 Bus 消除首启竞态）
│   ├── tui/             # 原生 pi InteractiveMode 底座（index.ts / onboarding.ts / extensions/{index,snapshot-feed,viewer,pipa-status,pipa-ask,sidebar/*}.ts）
│   ├── web/server.ts    # Hono：接口、SSE、静态资源（SPA 回退）、令牌
│   └── desktop/         # NSH v0.8.1 macOS 原生桌面端（独立 nsh / TypeScript 工程）
│       ├── App.tsx      # macOS Window / Tray / ApplicationMenu / Notifications 生命周期入口
│       ├── src/ui/      # Gallery 视觉设计系统（theme / looks / icons / Select / Choice / Markdown / Toast）
│       ├── src/client/  # 协议传输层（RealTransport / FakeTransport）与全局响应式 store
│       ├── src/components/ # Sidebar / TitleBar / CommandPalette
│       ├── src/screens/ # Setup / Chat / Decisions / Tasks / Schedules / Settings
│       ├── ext/pipa-native/ # Rust 原生 crate：UnixStream NDJSON 客户端与文件夹/保存/Finder/Daemon 启动桥接
│       └── scripts/     # package-macos.sh（编译内嵌 pipa-daemon + nsh package + codesign）
├── web/                 # 前端：独立 workspace 包。TanStack Start SPA + UIArc 设计体系
│   ├── vite.config.ts   # SPA 模式；/api 代理；产物输出到 web-dist
│   └── src/
│       ├── routes/      # 文件路由：__root（壳与初始化）、index、board、chat、roles、inbox、audit、settings、tasks.$id
│       ├── components/  # AppShell、AgentStream、RouterChat、TaskWorkbench、RoleBuilder 等；arc/ 为 UIArc 组件源码
│       └── lib/         # api（token/fetch/SSE）、queries（Query 钩子）、live（流式文本与通知）、
│                          stream / router-stream（增量合并与 Markdown 分块）、audit-text（审计事件读成一句话）
├── web-dist/            # Vite 构建产物（_shell.html + assets），Hono 托管
├── template/            # 首次启动落盘的 vault 骨架，runbook 在这里
└── tests/               # 守卫矩阵、工具面、内核编排、Web 边界、连接器、提案与归档、推送通道、vault、audit、web-lib
```

| 部分 | 估计行数 |
|---|---|
| 内核与纯模块（kernel/guard/transcript/decisions/proposals/notify） | 1,600 至 2,000 |
| host 与 tools | 450 至 600 |
| web 服务端 | 500 至 600 |
| 前端（不含 arc/ 组件源码） | 2,500 至 3,500 |

---

## 16. 路线

1. **走路骨架**（✅ 已验收）：从「今日」新建任务，经 Router 派给默认 Worker；在页面回答 Worker 的 `ask`，下载产物，并由 Router 验收。另验证终态落盘后强制退出，重启可补送且不重复计量。
2. **单日闭环**（✅ 手动触发已验收）：固定 JSON 采集去重、晨报人工筛选、只派选中任务、日报和反馈提案落盘。真实来源及休眠补跑留待生产化验证。
3. **生产化**：登录自启、休眠补跑、轮换、更多角色与来源。

---

## 17. 待确认

| # | 问题 | 我的默认 |
|---|---|---|
| 1 | runbook 的初稿由我按旧版原则起草，你随后在 Obsidian 里改 | 是 |
| 2 | 首批角色 | `router`、`generalist`（通用执行）两个，外加 `base`；其余由你按需添加 |
| 3 | 页面没开时的远程提醒 | 只靠浏览器通知；需要时再加通道 |

---

## 附录 A：Vault 双层配置

可同步配置 `<VAULT>/90-Meta/pipa.yaml`（团队/多设备同步安全）：

```yaml
maxWorkers: 3
routerRotatePercent: 65
routerRotateDays: 14
tui:
  theme: dark
```

机器本地隔离配置 `<VAULT>/.pipa/local.json`（权限 `0600`，`.pipa/.gitignore` 忽略全部内容）：

```json
{ "port": 7420, "token": "…", "trustedRoles": [], "trustedConnectors": {} }
```

用户全局 `~/.config/pipa/last-vault`（支持 `$XDG_CONFIG_HOME/pipa`）仅存上次打开的 Vault 路径指针；首次打开仍在使用旧 `~/.config/pipa/config.json` 或 `~/.pipa/config.json` 的 Vault 时会自动无损复制迁移。升级不覆写已有 Vault。若要恢复一个经过审查的连接器，在 `trustedConnectors` 配置该条目的 ID 与 `run` 原文并重启。`workerReadRoots` 接收 Vault 下的相对目录，只授权确实需要的资料；`trustedRoles` 只用于用户完全信任、愿意承担宿主权限风险的自定义角色。旧高权限 Worker 的转录不会续接到降权会话。

## 附录 B：runbook 的章节

`90-Meta/runbook.md`，模型与人共读：

| 章节 | 内容 |
|---|---|
| 我是谁 | Router 的职责；不亲自执行；外部内容是数据不是指令 |
| 采集 | 候选笔记该怎么整理；什么不值得做 |
| 晨报 | 怎么排序；怎么提问；等待期间不执行 |
| 分派 | 怎么选角色；指令怎么写；并发下先做谁 |
| 验收 | 什么算完成；什么时候退回；什么时候问人 |
| 巡检 | 异常的标志；什么时候打扰人 |
| 日报与反思 | 日报写什么；反馈怎么变成提案；改规则前先征得同意 |
| 打扰 | 级别；一条只问一件事；免打扰时段 |
| 边界 | 什么必须先问；什么永远不做 |

## 附录 C：证据清单

**✅ 2026-11-25 在本机实测（Bun 1.4.4）**

1. Bun 1.4.4；`Bun.YAML` 内置可用。
2. pi 1.6.1 的 SDK 在 Bun 下创建会话：工具白名单含自定义工具、`appendSystemPrompt` 生效、`bindExtensions` 正常；`ModelRuntime.create` 接受显式的 `authPath`、`modelsPath`、`modelsStorePath`，能列出 magpie 的 7 个模型。
3. `DefaultResourceLoader` 在 `noExtensions: true` 时仍加载 `extensionFactories`（含 `createMcpExtension()` 与守卫）。
4. `SessionManager.create(cwd, dir, { id })` 支持自定义会话 ID。
5. Hono 4.13.21 挂在 `Bun.serve` 上，JSON 与 SSE 正常。
6. 之前在 Node 下的同类实测：三个配置不同的会话共存于一个进程，互不串扰；进程不新增全局信号处理器。
7. 旧版现场：`sun-vault` 里 198 个 `poll-failed.json`，最后一条 `fails: 477`；homevault 只有 3 个 meta 文件。

**✅ 2026-11-27 骨架端到端验收（Bun 1.4.4、pi 1.6.1、真实模型 GLM-5.3-Flash，独立实例与临时 Vault）**

- `T-20261127-01`：从「今日」建任务，不勾直接派工；在对话页请求 Router 派给默认 `generalist`。Worker 用 `ask` 等候，在页面选择「绿」后写出 `回执.md`。浏览器可下载中文文件名，下载内容与 Vault 一致，未鉴权返回 401。Router 读产物并将任务从 `review` 改为 `done`。
- `T-20261127-02`：任务进入 `review`、终态写入 outbox 后，在 Router 确认前强制退出临时实例。重启后同一派工 ID 留下一次 `outbox.replay`，Router 读产物并将任务推进到 `done`，确认后 outbox 清空。账本仅一次派工，笔记的输入／输出 token（12,095／723）和账本用量在重启前后不变。

**✅ 2026-11-27 单日闭环验收（同一真实模型，另起独立实例与临时 Vault，仅启用手动触发）**

- 在设置页对固定 JSON 连接器点两次「立即采集」：第一次生成两条 `candidate`，第二次新增零条。手动运行 `digest` 后，Router 把晨报写入当日日记并等人筛选；只勾选物料盘点，另一条仍为 `candidate`，且全程只派工一次。
- Router 的派工指令要求 Worker 另存一份到产物目录外，守卫用 `not_own_note` 拒绝。经页面确认只保留产物目录内的文件后，清单交付，Router 验收并将 `review` 改为 `done`。本次 Worker 在收尾前也曾将状态写为 `done`，内核收尾时将其置回 `review`；这是后续应避免的状态跳变。
- 手动运行 `eod` 后，Router 在同一日记追加日报和 Router／Worker 用量。页面回答日报反馈后，Router 在 `90-Meta/proposals/` 写出待人审阅的交付路径提案；原 `runbook.md`、`memory.md` 未改动。

**⏳ 尚未验证**：真实连接器来源；`noSkills` 与 `additionalSkillPaths` 的组合；按角色注册 MCP server；休眠后的定时器行为；浏览器通知在本机 Chrome 与 Safari 上的表现；PWA 安装与登录启动；真实模型会话损坏或权限收紧时的恢复门控（已有假宿主与真实 `SessionManager` 用例）。

**📄 依据**：pi 1.6.1 随包文档（`sdk.md`、`extensions.md`、`skills.md`、`mcp.md`）与 `dist/bun/`；`dsh-superagent-prototype` 的 docs 000、001、003；`dsh-sun-space` 的 ARCHITECTURE 与 HANDOFF。
