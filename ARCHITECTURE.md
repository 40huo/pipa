# pipa 架构设计

> **面向个人常驻 VPS 的 AI 管家**
>
> 版本 v3.9-2（项目工作区授权与命令分级） · [工作流与交付协议](docs/v3.5-protocol.md) · 设计基线 [ARCHITECTURE_V3.md](docs/ARCHITECTURE_V3.md) · [变更历史](CHANGELOG.md)

## 当前实现（v3.9-2）

单进程 Bun 通过 Hono 提供鉴权 RPC、实时流与 SPA 静态托管。控制面 SQLite WAL 保存项目、原意、会话索引、消息、执行记录与 Outbox。pi 的会话存储只用于模型上下文与运行恢复。前端按 [v3.4 协议](docs/v3.4-protocol.md) 和 [v3.5 工作流契约](docs/v3.5-protocol.md) 读取控制面，协议类型从 `@pipa/protocol` 导出。

### 项目仓库绑定

新建项目和项目概览共用仓库表单。人通过主密钥鉴权后可用 `projects.inspectRepo` 只读探测服务所在机器的 Git 目录，获取本机 `acp.workdirs` 别名和在线 Runner ID。探测只查 Git 元数据，不扫描代码、不拉取远端，不向模型增加工具。

`WorkspaceService` 在创建或更新项目时使用与派工相同的 `GitWorktreeManager`，保存时重新校验真实路径、仓库根目录和 Git 元数据目录。源仓库不能与控制面数据目录重叠，只有任务工作树可以使用托管沙箱。未填标识时优先从 `origin` 提取主机和仓库路径，丢弃凭据、查询和片段，无法提取时回退到 `local:<目录名或别名>`。未在本机登记的远端别名可直接保存。省略 `repoConfig` 的更新保留原绑定，只有显式 `null` 解除绑定。

### 角色与项目权限

`@pipa/core` 的 `normalizeRolePolicy` 统一校验四维档位、目录别名、时限和费用。旧角色的 `allowShell: true` 对应隔离工作树写入和研发命令，`allowExternalActions: true` 对应可审批的外部写入。旧版只读 HTTP 与黑板写入仍受原工具清单限制。显式档位优先，反向同步旧开关。新建角色省略工具清单时，按显式档位配给工具。显式空清单和每轮工具限制都能继续收窄权限。

| 内置 Worker | 绑定仓库时的代码权限 | 命令 | 外部 | 黑板 |
|---|---|---|---|---|
| `developer` 研发工程师 | 隔离工作树可写 | 研发命令 | 只读 HTTP | 读写 |
| `researcher` 调研分析员 | 只读 | 禁用 | 只读 HTTP | 读写 |
| `monitor` 巡检采集员 | 只读 | 仅只读检查 | 只读 HTTP | 读写 |
| `writer` 写作与汇报专员 | 只读 | 禁用 | 禁用 | 读写 |

`roles_v39_seeded` 与升级同事务提交。只更新与旧默认行完整匹配的三个 Worker，跳过已删除或定制的角色。研发工程师的 ID 或 slug 已占用时保留原角色。全局总管家的默认工具不包含代码工具。

`projects.permission_mode` 默认 `standard`。只有经主密钥鉴权的人能在 `projects.create` 或 `projects.update` 中指定 `permissionMode`。`projects.detail` 实时返回 `permissionSummary`，包含主管和所有启用中的 Worker 的四维档位、工具、审批要求、摘要和原因。矩阵、角色目录和运行编译均经 `resolveEffectiveRolePermissions` 计算 Worker 权限，`RoleCompiler` 再应用当轮工具限制。

- 未绑定仓库时关闭代码工具。独立授权的旧沙箱、ACP 和远端目录别名保留原有用途。
- `read_only` 将项目代码和命令分别限制在 `read_only` 和 `readonly_checks` 以内，拒绝写命令。黑板和外部访问仍由各自档位控制。
- `strict` 保留隔离写能力，项目下的任务生效自主度均为 `manual`，包括已有任务。自动派工、重试和阶段解锁遵守同一限制。只有人能派发，沙箱写命令逐次等待 ActionGate 审批。排队启动、恢复和本机代码工具执行前均复核项目模式与仓库绑定，待审批期间变更后须重新派发。

项目主管仅在本机受信且 Git 仓库可用时获得 `repo_list`、`repo_read`、`repo_search`。即使选用研发工程师担任主管，主管会话也没有代码写入工具和 Shell。每轮同步工具清单，读取时重新核对绑定。静态 `pipa-frame` 展示仓库标识、目录就绪状态、分支与基线配置、受信节点、安全模式及各 Worker 的能力标签，不注入本机目录和随提交变动的 HEAD。

### 代码文件工具与隔离目录

本机 pi-durable Worker 派工默认继承项目仓库。`workspace_dir` 匹配已登记路径、真实路径或同目录别名时，Runner 使用项目授权。角色无代码权限和外部目录未授权分别报错。ACP 与远端节点继续凭 `allowedWorkdirs` 执行，只接收显式授权的别名。

文件工具只接受仓库相对路径，模型参数不能指定授权根。只读执行通过 `resolveLocalRepoRoot` 读取主检出，不创建工作树、不占写租约。隔离写执行复用或创建固定基线的任务工作树和 `pipa/task-<id>` 分支，文件与命令共用同一授权根。仓库标识没有对应的本机目录时不挂载代码工具。

| 工具 | 参数与边界 |
|---|---|
| `repo_list` | `path`、`max_depth`、`limit` 可选。默认列一层、200 项，跳过 Git 元数据、依赖目录和软链。 |
| `repo_read` | 必填 `path`。`offset` 从 0 开始跳过行，`limit` 默认 500，结果行号从 1 开始。 |
| `repo_search` | 必填 `query`，可选 `regex`、`path`、`glob` 和 `limit`。默认按字面匹配，最多返回 100 条，显式上限 500 条。独立 Worker 可取消，超时 10 秒，扫描上限 2 万项和 64 MiB。 |
| `repo_write` | `path` 与 `content` 创建或覆盖文件，逐级创建父目录，返回字节数和行数。 |
| `repo_edit` | `path`、`old_text` 与 `new_text` 精确替换，多个匹配必须显式指定 `replace_all`，返回差异片段。 |

文件操作不经 Shell。文本上限 1 MiB，超过 8192 字节的工具结果经 `maybeSpillOutput` 归档。拒绝绝对路径、`..`、符号链接、硬链接文件、`.git` 元数据和与控制面数据目录双向重叠的根。写入只接受独立工作树。通过 Bun FFI 调用系统 libc，基于目录描述符逐层打开父目录，用同目录临时文件和 `renameat` 原子替换。

项目设置的 `worktreeRoot` 优先。默认沙箱位于控制面数据目录内时，使用代码工具的新写任务放在同级的 `<PIPA_DATA_DIR>-worktrees/<项目>/<任务>`。部署时需保证该同级目录可写并持久化，也可指定独立的 `worktreeRoot`。旧命令沙箱和已有任务路径不会自动迁移。重派和恢复要向主仓库核对工作树及任务分支的归属，路径不符时拒绝续写。

### 项目命令沙箱

`sandbox_exec` 按生效的 `shellAccess` 执行。禁用档位不挂载命令工具。只读检查仅允许 `readonly`，写命令直接拒绝。隔离工作树内的研发档位允许常规本地检查、测试、构建、格式化脚本，受限的相对路径文件操作和本地 Git 暂存与提交。Git 写入和仓库脚本混用需审批。任一高风险命令段都能触发整条命令审批，`checkCommandSafety` 硬拦截优先于任何审批和范围授权。

本机项目命令须有可用的 macOS `sandbox-exec` 或 Linux `bwrap`。命令使用临时 HOME，默认禁止网络访问。主检出始终只读，写入限已核验工作树。只有 Git 写命令能额外写入任务管理目录、对象和任务分支引用目录。缺少可用 OS 沙箱时拒绝启动，独立旧沙箱的降级策略保持不变。

### 研发任务与按提交验收

1. 在项目登记 `repoConfig`，可写 Worker 使用固定 `baseSha` 的独立 Git 工作树。SQLite 写租约按任务和目录互斥。断连保留 `disconnectSnapshot`，未对账的现场不能换机续写或验收。手动运行、重派与作业先持久化 Run，再脱离 HTTP 连接执行，日志与取消按 Run 定位。
2. 创建任务时可选 `requiredChecks`，取值为 `check`、`test`、`build`。清单固定，旧任务默认空清单。集成阶段沿用独立任务分支。Worker 成功结束时，控制面从干净的本机任务分支读取完整 HEAD。人整理提交或解决冲突后可用 `tasks.deliver` 登记新版本。每次交付都有独立的 Run，`tasks.delivery_run_id` 指向当前版本。重新派工开始、取消或从完成态重开时撤销当前关联，保留历史。
3. 必需检查只采信控制面在受信本机工作树上启动的预设 Runner 作业。运行前后校验分支、干净状态与提交，作业 Run 记录交付 Run、基线、候选 SHA、清单与 PR。差异引用按 `baseSha..headSha` 生成，固定基线即回退点。远端节点目前无法证明检出的提交，须在本机集成后复核。普通作业、Shell 文本、模型自报、PR 链接不能提供通过证据。
4. 主管两种验收动作与人工完成 RPC 共用 `TaskGraph`。在 SQLite 事务外核实 Git 现场，随后在同一个 IMMEDIATE 事务内复核权限、阻塞、写者和交付编号。每项取最后入队的检查 Run，关联 `runner_jobs` 核对任务、作业、`checkedSha`、成功终态和退出码 0。缺失、未结束、失败、取消和旧版本都拒绝放行。按入队顺序取证，迟到的旧回执只能更新自己的记录。检查通过后仍需验收动作。顶层任务、人工终审子任务、Git 合并和发布由人确认。
5. `task_blockers` 同时约束手动依赖、阶段、派发与 Run 启动。取消带必需检查的任务仍阻塞后续任务和父任务验收，条件唤醒将其视为受阻。恢复路径为重开、重新交付、重新检查和验收。普通任务的取消语义保持不变。

CI 在 `main`、`feature/v3` 的 push 和以这两个分支为目标的 PR 上执行类型检查、Web 构建和全量测试。发布工作流在发布提交上执行 `bun run verify:publish`，三项全部成功才执行 npm 发布。

### 人工派发、重复失败与回退

任务的 `autonomy_mode` 为空时保留原派发策略。`supervised` 允许主管按既有规则派发和验收普通子任务。`manual_tasks` 视图按任务与父任务的当前设置计算人工范围，任一方为 `manual` 都要求人工派发和验收。工作流事务解锁、Outbox 补送、主管工具、Run 入队与启动、断线重试均复核。阶段依赖解除后，人工任务留在待办，人通过详情页选定 Worker 并确认派发。运行中的 Worker 可交卷，不能自行推进下一阶段。顶层任务、高风险子任务和 Git 合并保留人工终审。

检查 Run 首次写入失败终态时，同事务按入队顺序取任务最近两次绑定候选的本机预设检查。两次基线、检查项和退出码相同且都失败时，写入 `check_pause_json`、`task.check_paused` 和一次性 `task_lead` 唤醒。Now 显示 `waiting / needs_human`，任务详情展示两次 HEAD、日志尾部和引用，主管唤醒只带结构化事实。成功、取消或不同指纹会打断连续计数。人用 `tasks.confirmRetry` 确认，或换角色、补充指令后重新派发，以 Run ID 标记新的计数起点。检查证据仍须通过原门禁。

人工 `tasks.rollback` 检查写者、排队 Run、独立作业和断连现场，同时占用任务与工作树写租约。在本机核对登记仓库、真实目录、Git 关联检出、任务专属分支与基线后，先建立 `refs/pipa/rollbacks/<id>` 保存原提交。Git 写入前用事务记录 `task.rollback_started`、撤销候选和旧派发，再按原 SHA 比较并更新任务引用，重置索引和文件，清理普通未跟踪文件。校验干净后在同一事务写入 `task.rollback` 与幂等回执。中途失败时旧交付保持无效，同键不能再次清理文件。已取消任务保持已取消，其他任务转入等待人工处理。全程不推送远端，不改主检出，保留运行、检查和 Trace 历史。

### 数据目录单实例

`bun-daemon` 在打开控制面和 pi 会话库前，通过 Bun FFI 调用系统 `flock`，对 `PIPA_DATA_DIR` 的目录描述符申请非阻塞排他锁。独立目录可以并行使用。锁持有者原子更新 `.pipa-daemon.lock`，记录 PID、监听端口和启动时间。竞争者检查 PID 存活情况并报错退出。崩溃后内核自动释放描述符，下一次成功加锁即可覆盖残留的记录，即使 PID 被复用也能恢复。

`SIGTERM` 和 `SIGINT` 排水、关闭会话和数据库后才释放锁。启动失败和正常退出走同步清理。开发模式 `bun --hot` 串行清理旧实例和重启。独立备份命令仍可在线读取 SQLite。

### 工作流事务与投递

- `WorkflowStore` 在同一个 Bun SQLite 连接上同步执行 IMMEDIATE 事务。任务更新、执行起止、审批与 URL 监听造成的任务变化共用提交路径。任务、依赖和已提交的规划条目是事实来源。工作流先写完一批变更，再求值屏障和唤醒条件，最后写入幂等回执。模型调用、网络与 WS 广播在事务外进行。
- `TaskGraph` 只存手动依赖，同父较小编号的阶段边由视图生成。递归查询检查两种边组成的图，保留已终结的边参与环检测。派活只考虑未终结阻塞。受阻待办保留路由和投递键，放行时以该键创建一次 Outbox 记录。执行器建 Run 前与对话轮到提交时复查阻塞。旧库没有派发键的存量任务不会因升级重新派发。
- 同项目任务最多两层。普通 Worker 没有派生和验收权限。总管家或所属项目主管只能通过专用验收动作完成已交付、无阻塞且无需人工终审的子任务。顶层任务和人工终审子任务由人确认。
- `InboxService` 将定时采集、独立令牌入站和人工投入按来源去重。采集执行复用不可变 Run 账本，排除在正式任务和待验收列表外。外部来源保留不可信标记。规划轮次仅可保存草案。人工勾选后原意、主子任务、条目回填和派发同事务提交。只有显式开启自动转化的采集源可跳过草案，归属及主管由本地配置确定。
- `WakeupService` 在任务变化和 Tick 时检查条件。单次与周期时间使用注入的毫秒墙钟，Cron 按 IANA 时区计算。命中后原子写规则、只追加的 `wakeup_events` 与 Outbox。目标收到 `[WAKEUP]`、事实 JSON 和原指令。按规则 ID 和触发次数去重，重启时复用原轮次或执行记录。默认 48 小时过期，上限 168 小时。
- 浏览器通过全局 SSE `/api/events` 接收提交后带事件序号的 `inbox.updated`、`task.updated` 和 `wakeup.fired`。断线后以快照和列表重建视图。远端节点沿用 `/ws/runner`。

### 项目与对话

- `projects.lead_role_id` 存已启用角色的 ID，空值和 `concierge` 由总管家承接。`description`、`instructions_md` 与活简报分别保存。修改主管或指令保留历史及人工锁定段落。
- `chat_threads` 为每个 `global`、`project:<id>` 范围建立一个默认线程，支持继续新建。迁移将旧消息归入 `concierge`，保留 `concierge.sqlite`。其余线程按需打开各自的 `chat-<hash>.sqlite`。消息、原意、投递与轨迹均按线程绑定。项目发起的 URL 监听命中后回到原线程。
- 总管家与项目主管使用 pi-durable 持久对话。项目主管采用所选角色的提示词、模型、思考级别与成本配置，额外注入项目资料、文档索引、全局及本项目生效的审阅规则。统筹工具限定在当前项目，文档写入沿用 OCC 与人工锁。主管权限仅对该次身份生效，派出的 Worker 仍使用角色原有运行时与权限，禁止递归派发和确认任务完成。
- 对话附件经受控 HTTP 端点（`POST /api/attachments`、`GET /api/attachments/:id`、`DELETE /api/attachments/:id`）独立传输，不经 `/rpc` 传 Base64。守护进程持久化使用原子写入与防目录穿越/符号链接校验的 `FsBlobStore`，元数据落 `chat_attachments` 并冗余摘要至 `concierge_messages.attachments_json` 与 `origin_messages.attachment_refs_json`。服务端按文件头魔数与 UTF-8 合法性识别真实 MIME：PNG/JPEG/WebP/GIF 作为原生 `ImageContent` 入模（受最长边 ≤ 1920px、≤ 1.5 MiB 与模型视觉能力硬校验，并仅在 `?inline=1` 时返回 `inline`）；UTF-8 文本自动归档只读副本到 `bb://scratch/uploads/<id>-<safeName>`（≤ 16 KiB 带边界标记内联，超限仅附 URI）；其余文件（含 SVG/HTML/PDF 等）强制 `attachment` 下载并加 `nosniff` 与 `sandbox` CSP 防 XSS。发送前严格校验线程与项目隔离、未重复绑定及单消息上限（5 个 / 20 MiB），绑定后触发器禁止物理删除或改绑，仅允许清理超过 24 小时的未发送孤儿草稿。

### 供应商与默认模型

- `LlmConfigService` 为 `llm.fetchModels` 和 `llm.test` 共用端点校验、协议鉴权与模型列表解析。拉取时未输入新密钥才按供应商 ID 复用原端点凭证，禁止跟随重定向。请求含正文读取默认最多 10 秒。列表拉取不修改配置。编辑保存时密钥留空沿用原值，快照只包含密钥提示。
- 配置变更后 `reloadLlmProviders()` 重建动态模型目录，并向全局总管家及各已打开或正在打开的对话线程同步默认模型。角色的显式 `modelRef` 优先。对话输入栏展示当前角色生效的模型。切换会更新后续请求使用的默认值，已经发出的上游请求由用户按需中止。

### 下单与汇报

人经 `tasks.create` 下单时，原意、任务、幂等回执与需要派发时的 `task.dispatch` 事件同事务提交。默认由主管判断直接处理或派给一层 Worker，也可直派或仅存待办。主管派工沿用原任务和原意。自动补送按稳定投递键去重，并复核任务终态和角色。冷启动时异步恢复派活，允许人通过 RPC 响应审批，关机排水跟踪未完成投递。模型工具内部创建顶层任务不会触发第二次自动派活，主管创建的子任务按阶段和派发方式启动。

新库的默认项目显示为「通用项目」，保留 `personal-ops` 标识与既有 URI。启动时不写入汇报周期。预设按需整组安装，同 ID 已有配置保留，其他唯一约束冲突会回滚整组。自定义周期仍走 `cadences.upsert`。

### 执行留档与传输

`ExecutionTraceService` 将运行时公开的思考和文本按原始分片追加到 `execution_traces`，保留工具入参、输出、报错、产物 URI 和终态原文。每条事件写入成功后，以同一 `seq` 发布至订阅连接。会话按 `(thread_id, turn_id)` 关联同轮所有消息，Worker 按 `(task_id, run_id)` 关联执行。数据库触发器禁止更新和删除轨迹，并阻止物理删除会话、原意、消息、任务执行及 URL 订阅历史。旧记录保留，未采集的轨迹不作推断。

pi 适配器观察 `pi.live.generation.retry`，在同一轮运行中按 `attempt` 与 `retry.at` 去重。每次退避写一条 `retry` 轨迹，实时流与历史均保留上游错误原文。守护进程日志仅记重试次数和时间。对话首包到达前，只有运行状态或用量帧时仍展示等待提示。出现可见轨迹行或正文后再切换展示。

工具输出预览最多 4096 字符。超出部分可通过 `trace://` 回查全文。运行时已经外溢到 `bb://scratch/spill-…` 的输出沿用该引用，Blob 和黑板保存同一份原文。MCP 回显、运行摘要、收件箱标题、正文和原始载荷均保留原值。收件箱链接和 URL 监听目标保留查询串与片段。监听请求仍校验协议、内嵌账号、域名白名单和解析地址。

工作台、轨迹、外溢文件和备份可能包含明文凭证。LLM 与 IM 配置仍加密保存，角色包导出仍按无密钥白名单执行。

Hono 优先匹配服务端路由。前端无扩展名的深链接可回退至 `web-dist/index.html`，服务端保留路径和缺失资源返回对应错误。静态文件逐段排除符号链接并校验真实路径。

## v3.2 Stage D 基线（历史）

Bun 控制面已收敛为 **1 个全局常驻 `concierge` 持久会话（`concierge.sqlite`）+ 按需派发 `worker` 角色（内置引擎使用 `run-*.sqlite`，也可显式绑定 ACP）**；Project 回归纯粹的知识、活简报与口径容器，不再为每个项目维护常驻 `project_lead` 会话。`schedules` 表增量新增可选 `role_id` 列（未指定或为 `concierge` 时唤醒全局总管家，指定 Worker 角色时经 `RuntimeRunner` 直接派发）。`agent_roles`、`skills`、`mcp_servers` 第 9 组表与 Stage A 物理红线保持不变。

- **全局总管家 `concierge`**：启动时通过 `PiDurableAdapter.openConciergeSession` 按当前启用且 `kind='concierge'` 的角色配置加载（无 Shell；默认无 `external_action`，需人显式启用后仍强制过 `ActionGate`）。每次构建系统提示词时自动注入活跃项目目录、可派发 Worker 目录及全局/活跃项目生效的 `review_rules`。通过 `roles.upsert` / `roles.delete` 修改总管家配置会立即热同步到活跃会话（停用或删除则关闭现有会话并拒绝新消息）。
- **跨项目工具与日程直派**：总管家内置 `dispatch_task`（仅限派发启用中的 Worker，派生深度恒为 1）、`manage_task`、`manage_project`、`schedule`（支持可选 `project_id` 与 `role_id`）、`watch_bb` 与 `notify`。冷启动仅武装轻量 `AlarmMultiplexer`，不再预开每项目会话。
- **IM 入站双向路由**：新增 `/hooks/feishu`（支持 `url_verification` challenge、可选 `feishuVerificationToken` / `feishuEncryptKey` 验签）与 `/hooks/dingtalk`（可选 `dingtalkSecret` HMAC 时间戳加签校验），与 `/hooks/telegram` 及通用 `/hooks/:source` 统一幂等落盘 `bb://inbox/*` 并路由至全局总管家。带回复目标的 IM 消息在总管家完工后**仅经本机已配置的 `im_channels` 异步双向回推**（绝不盲调入站载荷中的未受信 URL），且回推任务纳入 `waitAllIdle()`。
- **轻量任务流闭环**：支持按 `projectId` / `roleId` / `status`（兼容 `open/running` 归一及数组）筛选；`tasks.rerun` 保留原 `taskId`、落盘备注与目标角色，并按三要素交接（原需求 + `docUri` + 人工备注/补充指令与上轮 `task_run` 摘要）发起新 `TaskRun`；`tasks.complete` 仅允许人类置 `done`（拒绝 Agent 返回 403 `FORBIDDEN_AGENT_DONE`），首次人工完工自动填充 `outcomeAt` 并关闭关联活跃日程。`now.snapshot` 新增 `pendingTasks`（`waiting` / `in_review` 任务）。

### Stage D 运维、部署与开箱体验

- **健康探针 `GET /healthz`**：调用 `orch.healthReport()` 汇总 `db`（WAL 状态）、`scheduler`（活跃日程计数与下次触发时间）、`outbox`（`pending`/`failed`）、`nodes`（通过 `orch.nodes.list()` 汇总 `online`/`offline`/`revoked`/`total`，不泄露令牌摘要或路径）与 `draining`。正常返回 `200`，数据库不可达或停机排水态返回 `503`。原有 `/health` 兼容保留。
- **优雅停机（`SIGTERM` / `SIGINT`）**：`orch.beginDrain()` 标记排水态，`/healthz` 立即转 `503`，`/rpc` 对写操作与 `schedules.runNow` 返回 `503 SERVICE_DRAINING`（只读查询仍可用）；`orch.gracefulShutdown()` 等待在途回复与执行（受 `PIPA_SHUTDOWN_TIMEOUT_MS` 限制，默认 15s），关闭 `runner` / `nodes` / `concierge`，对磁盘 SQLite 执行 `PRAGMA wal_checkpoint(TRUNCATE)` 后安全关库。
- **SQLite WAL 在线热备（`VACUUM INTO`）**：新增 `src/bun-daemon/src/backup.ts` 与独立服务端 CLI `src/bun-daemon/src/backup-cli.ts`（`bun run backup -- --db <path> --out <dir-or-file>`，与零 SQLite 依赖的 `pipa runner` CLI 严格隔离），在不中断读写情况下生成一致快照并自动执行 `PRAGMA integrity_check`，拒绝覆盖已存在文件。配套 `deploy/scripts/backup.sh` 与 `systemd` 每日定时器。
- **部署与反代模板**：完善 `deploy/docker/`（`HEALTHCHECK`、`stop_grace_period: 30s`、可选 `caddy` profile）、`deploy/caddy/Caddyfile`、`deploy/nginx/pipa.conf`（保留 `/ws`、`/ws/runner` WebSocket Upgrade 与 `/hooks/*`，脱敏/关闭鉴权头日志）、`deploy/systemd/` 与 [docs/DEPLOY_VPS.md](docs/DEPLOY_VPS.md)（含 Tailscale Serve 与 Cloudflare Tunnel 接入）。
- **开箱体验与开源文档**：Web 新增 `OnboardingDialog`（基于 UIArc 语义令牌，检测无模型配置时引导完成「连接模型 → 确认内置角色 → 发起总管家首条对话」）；重写精简开源 `README.md`（含无密钥 `role.yaml` / `SKILL.md` 包规范）。

### Stage C 执行器与节点运维

`RuntimeRunner` 先写入 `task_runs` 的 `running` 记录，再给本次执行签发随机令牌。`AcpRuntimeAdapter` 与 `RemoteNodeAdapter` 共用 [ACP 初始化](https://agentclientprotocol.com/protocol/initialization)、`session/new` 或已有会话的 `session/load`、`session/prompt`、`session/update` 和 `session/cancel`。标准 stdio 使用逐行 JSON-RPC 2.0，本机 WS 兼容通道每帧一个 JSON 对象。服务端按会话归一化文本、思考、工具和可用的累计用量。仅 `end_turn` 表示正常结束。异常、断流、超时和人工取消均保留部分文本、已提交的产物与用量，执行成功时任务停在 `in_review`，只有人能标 `done`。`tasks.update` 将任务取消时同时中止活跃执行。

**授权边界**。外部 CLI 是人显式信任的执行器，目录和环境变量白名单不提供 OS 沙箱隔离。用独立低权限账号运行，避免授权控制面数据目录、配置目录与主密钥。默认不开启 ACP。主服务配置 `PIPA_MASTER_SECRET` 后，通过 `PIPA_ACP_CONFIG` 指向本机 `acp.yaml`。远端只需节点自己的 `runner.yaml`。两者的 `workdirs` 和 `runtimes` 格式一致，下面配置中的前三行仅适用于节点。

```yaml
id: laptop
url: wss://pipa.example.org/ws/runner
nodeToken: "<仅保存在节点本机的独立令牌>"
workdirs:
  repo: /srv/work/project
runtimes:
  "acp:local":
    command: /opt/bin/my-acp
    args: ["--acp"]
    env: ["LANG", "PATH"]
  "acp:loopback":
    url: ws://127.0.0.1:9000/acp
```

- `command` 为绝对路径，参数固定为数组，`env` 只列可继承的变量名，禁止 `PIPA_*`。本机 WS 端点需与代理共用文件系统和 Bun。角色配置 `runtimeId=acp:local`、`policy.allowShell=true`、`policy.allowedWorkdirs=["repo"]`，`executionTarget` 可填 `server`、`node:laptop` 或 `any_online_node`。`roles.run` 接受可选 `workspaceDir` 别名，默认取角色首个授权别名。节点从本地配置选取命令并复核目录真实路径，VPS 不能指定命令、环境值或任意路径。
- `src/runtime/src/mcp-bridge.ts` 把本轮提交绑定到角色工具交集。`bb_read`、`bb_search`、`bb_write`、`skill_read` 仅在角色授权后提供。`bb_write` 同时开放 `submit_artifact({uri})`，仅收本项目现存文档。禁止删除、改任务终态、派生子任务或覆盖审计身份。写入统一经过规范化 URI、只读前缀与活简报手改优先的版本校验。ACP 原生文件、终端和授权请求均拒绝。令牌止于本轮时限，在结束或取消时立即失效。
- `external_action` 和 `allowExternalActions` 同时启用时开放 `request_gate({title,payload})`。需审批的上游 MCP 工具由控制面单独锁定参数、版本与回执。短等待最多 30 秒，并受本轮剩余时限的一半限制。长等待时终止 CLI，保留待决审批，同事务写 `retried`、任务 `waiting` 和 `runtime.retry`。批准后重验目标版本、参数哈希和角色权限，携 `verifiedPayload` 新建一次执行。拒绝或失效不续跑。上游写操作按原 `gateId` 领权，`unknown_halt` 不自动重发。
- ACP 侧用 stdio MCP 代理经本机 Unix socket 回调。远端回调复用出站 WSS，节点不加载 SQLite、模型 SDK 或主服务密钥。角色提示词、项目简报、输入与授权工具结果会交给所选执行器，部署前须确认该节点可信。

#### 节点配对与健康检查

1. 在节点执行 `pipa runner token`（源码运行 `bun run pipa runner token`）。只将 `tokenHash` 交给管理员登记。将 `nodeToken` 写入本机权限 `0600` 的 `runner.yaml`，不要提交、记录或转发令牌。
2. 控制面以主密钥 Bearer 访问 `/rpc`。写操作带 `clientMutationId`。第 10 组表 `runner_nodes` 仅保存 SHA-256 摘要、标识、名称、状态、能力和心跳/撤销时间。单机模式该表为空。
3. 在节点执行 `pipa runner [runner.yaml]`（源码运行 `bun run pipa runner ./runner.yaml`）。TLS 反代为 `/ws/runner` 保留 Upgrade、`Authorization: Bearer <nodeToken>` 和 `X-Pipa-Node: <id>` 请求头，禁止记录鉴权头。节点通道拒绝浏览器 Origin 和 URL 参数，与人类 `/ws` 通道隔离。配置变更后重启节点。

| 入口 | 参数与返回 |
|---|---|
| `runner.nodes.register` | `{ id, name?, tokenHash }`。登记为 `offline`，重复标识或摘要拒绝注册。 |
| `runner.nodes.list` / `runner.nodes.get` | 列表或按 `{ id }` 取单项，未找到返回 `null`。每项含 `id, name, status, capabilities, lastHeartbeatAt, revokedAt`，时间为毫秒或 `null`。`capabilities` 仅含上报的 `runtimes, workdirs, mcp` 名称。 |
| `runner.nodes.revoke` | `{ id }`。断开连接并永久撤销，重新配对时使用新标识和新令牌。 |
| `runtimes.list` | 内置运行时、本机启用的 `acp:*` 与在线 `remote:*`。本机检查配置和可执行文件，不启动外部 CLI。 |
| `orch.nodes.list()` | Stage D 的服务端探针可直接汇总 `online / offline / revoked` 数量，无需暴露令牌或路径。 |

首次心跳后节点才上线，之后每 15 秒心跳，45 秒无心跳或连接断开即离线。节点丢线后指数退避重连，最长 30 秒。冷启动将旧在线状态清空。指定节点离线或中途失联时，当前执行记为 `retried`，任务进入 `waiting` 并出现在 Now，同时触发提醒。等待节点或审批期间不消耗 Outbox 失败次数。上线时按目标、引擎和授权别名匹配，固定节点的别名由该节点最终校验。续跑幂等键绑定旧执行，入账时再次核对任务仍在等待、未改派且无更新执行。用户取消或改派优先，禁止自动回退到 VPS。

### Stage B2 对接契约（RPC & WS）

| 接口 | 契约 |
|---|---|
| `concierge.status` | 返回 `{ roleId, roleName, sessionId, model, hasRealModel, availableWorkerRoles }` |
| `concierge.send` / `concierge.messages` | 前者接受 `{ text, mode?: "queue" \| "steer", wait?: boolean, projectId?: string }`（写操作传 `clientMutationId`）；后者接受 `{ limit?: number }` 返回 `{ messages }`。旧 `projects.send` / `projects.messages` 保留为转发别名。 |
| `tasks.list` / `tasks.get` | `tasks.list` 支持 `{ projectId?, roleId?, status?: TaskStatusInput \| TaskStatusInput[], limit? }`；`tasks.get` 接受 `{ id }` 返回 `{ task, runs }`（未找到返回 `null`）。 |
| `tasks.create` / `tasks.update` | 支持 `roleId`、`note`、`requestText`，旧 `open/running` 输入归一为 `todo/doing`；执行等待审批为 `waiting`，结束待人确认停在 `in_review`。 |
| `tasks.rerun` | `{ id, roleId?, note?, instruction? }`（需开启主密钥鉴权且传 `clientMutationId`）；更新备注与角色、追加新 `TaskRun`（三要素交接），返回 `{ task, runs }`。禁止重跑终态任务或派给非 Worker 角色。 |
| `tasks.complete` | `{ id, note?, outcomeAt?, actor? }`；人类一键置 `done`（Agent 调用返回 403），自动填充 `outcomeAt` 并关闭绑定活跃日程。 |
| `now.snapshot` | 新增 `pendingTasks: Task[]`（`waiting` / `in_review` 任务）；`activeSchedules` 每项新增 `roleId: string \| null`。 |
| `schedules.create` | `spec` 新增可选 `roleId?: string \| null`（省略或 `concierge` 唤醒全局总管家，指定 Worker 角色时直派）。 |
| `/hooks/feishu` · `/hooks/dingtalk` · `/hooks/telegram` | 均支持验签、去重、落盘 `bb://inbox/*`、路由全局总管家并经匹配 `im_channels` 双向回推。 |
| WS `/ws` | `watch.focus` / `steer` 统一路由至全局 `concierge` 会话（支持 `projectId: "concierge"`，同时兼容原有 `projectId`）。 |
| `roles` / `skills` / `mcp` / `agents.*` / `runtimes.list` / `roles.run` | 沿用 Stage A 契约（类型见 `src/protocol/src/agents.ts` 与 `src/protocol/src/index.ts`）。 |

Web 工作台（`src/web/`）已于 Stage B2 基于 **UIArc Pro** 组件体系（`src/web/src/components/arc/` 语义令牌、`Drawer`、`Dialog`、`Tabs`、`SegmentedControl`、`Switch`、`ConfirmPopover`、`ThemeSwitch`、`AgentStatus`、`ReasoningBlock`、`ToolCall` 等）完成 UI/UX 升级，实现「**全局总管家常驻入口（`⌘J` 唤起 + WS `focus.stream` 实时思考/工具/派发流与插话纠偏）** + **Now**（新增 `pendingTasks` 待审/等待中任务一键确认 `done` 与详情跳转）· **Tasks**（极简列表 / 4 列看板 + Project/Role/状态多维筛选 + 轻量抽屉留备注/换角重跑/人工一键 `done` 与不可变 `TaskRuns` 时间线）· **Docs**（完整保留 TipTap 块编辑 + 划词批注 + 级联锁版汇报不回退）· **Studio**（Roles / Skills / MCP / Runtime SPI 探测与无密钥包导入导出 · Projects & Schedules 含 `roleId` · Cadences · Models / IM / 一键导出）」。

---

## 历史架构（v0.6.15，以下仅供旧版本参考）

**标注约定**：✅ 已在本机实测；⏳ 尚未验证。日期和证据见附录 C。

---

## 0. TL;DR

pipa 的内核、pi SDK 会话和日程由本机无头 Bun daemon 持有；**macOS App（`src/desktop/`）是当前聚焦的主客户端**，通过 Unix socket 连接后台，并保留 NSH `--target tui` 终端适配作为未来可选入口。Web 与旧 `pi-tui`（`src/tui/`）均已冻结为兼容回滚入口，按退役清单逐步移除。知识层是一个 Obsidian vault，规则、记忆、任务、日记都是 Markdown。

分工只有一句话：**模型负责判断，代码负责胶水和边界。** 模型看到的一切就是七个工具、几句唤醒消息，和 vault 里的 runbook。改行为的方式是改 runbook，不是改代码。

```mermaid
flowchart TB
    APP["macOS App"]
    TUI["pipa TUI · pi-tui"]
    OB["Obsidian<br/>看板 · 日记 · runbook · 角色"]

    subgraph K["pipa daemon · Bun"]
      RPC["Unix socket · NDJSON"]
      SCH["定时器"]
      KER["内核<br/>七个工具 · 待决项 · 并发与超时"]
      AH["pi SDK 会话"]
      R["Router<br/>read · grep · find · write · edit + 七个工具"]
      W["Worker ×N<br/>角色决定工具 · skills · MCP"]
      V[("Vault<br/>Markdown · frontmatter")]
    end

    APP <--> RPC
    TUI <--> RPC
    RPC --> KER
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
| **采集后的语义**：这条待办值不值得做 | 按日程定时唤醒并派角色化 Worker 抓取，经 `create_task` 按 `(source, source_id)` 去重落盘 |
| **记忆**：Router 阅读 `memory.md`、提出候选更新 | 只允许人应用更新 |

**分界线**：需要理解内容才能做的，交给模型；不看内容也能做的（计时、读写文件、起会话、计数），交给代码。

---

## 2. 运行时与进程

- **TUI 和 App 共用同一个无头 daemon。** 两个入口均作为客户端连接同一用户的 Unix socket，后台纯无头持有 Kernel 与 Scheduler，不依赖 GNU Screen 或伪终端（§15）。`pipa web [--port 7420]` 单独启动 Hono 服务，托管 `web-dist/` 与 SSE。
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
    ├── reflections/  proposals/  handoff/
    └── bases/                # Obsidian 视图
└── .pipa/                    # 【本机隐藏目录】自动写入 .gitignore（若使用 iCloud/Dropbox 请注意排除本目录）
    ├── local.json            # (0600) 本机安全边界：trustedRoles、web token、notify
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

### 5.1 七个工具

| 工具 | 谁用 | 作用 |
|---|---|---|
| `create_task(title, status?, priority?, planned?, role?, tags?, parent?, blocked_by?, body?, source?, source_id?)` | Router | 新建任务笔记（初始状态限 `candidate`/`ready`/`blocked`）；支持父子任务（禁止挂载到已结束父任务）、指定角色与 `(source, source_id)` 幂等去重 |
| `set_task(id, status?, title?, priority?, planned?, role?, tags?, blocked_by?)` | Router；Worker 仅限自己任务且收窄为 `status`/`tags` | 改任务笔记的 frontmatter。`blocked_by` 是在等哪些任务先完成，传 `[]` 取消；置 `blocked`/`dropped` 自动中止活跃 Worker，父任务置终态自动停用绑定日程（`dropped` 同步中止活跃子任务） |
| `dispatch(id, instructions, role?, fresh?)` | Router | 为任务起一个 Worker 会话。不等待；Worker 结束后内核会带着结果再来找你 |
| `schedule(action, id, ...)` | Router | 维护由 Router 创建的定时/周期/一次性/闲时日程（`managedBy: router`），支持 `start_at`/`end_at` 与 `task_id` 绑定；受最小 1m 间隔、五段标准 cron 与上限 50 条约束，禁止修改/启停/删除人工或系统内置日程 |
| `ask(question, options?, multi?, kind?, task_id?, timeout_minutes?)` | Router、Worker | 向人提问，登记待决后立即返回 decisionId |
| `notify(text, title?, level?, task_id?)` | Router、Worker | 发送系统/桌面通知（按配置转发 Webhook），不需要回答 |
| `status()` | Router | 运行事实：各状态任务数、未结束任务（含父子进度）、在跑的 Worker 与最近活动、未回答的问题、日程、任务在等谁（`blockedBy`）、今日守卫拦截与用量（`usage`） |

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
    S->>R: [采集]
    R->>K: create_task + dispatch（采集角色 Worker）
    K->>W: 拉取外部数据写入笔记/产物
    W-->>K: 结束
    K->>R: [完成]
    R->>V: create_task（按 source/source_id 去重落为 candidate）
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

- Router 的工具里没有 `bash`，并且永远带着七个工具。
- Worker 的工具只能比父角色少；没有 `dispatch`，所以派生深度恒为 1。
- skill 只来自角色的清单（pi 会自动发现 `~/.agents/skills/` ✅，所以必须显式过滤）。
- 默认和受信角色的差异见 §12；角色声明不能自行获得额外能力。

选角色是模型的判断：Router 读各角色的 `description` 来决定，也可以由人在任务上指定 `role`。

---

## 8. 采集：AI-Native 定时派工

pipa 不再维护独立的代码式连接器（`connectors.yaml` / `trustedConnectors` 已移除）。外部待办、审批、邮件、金融行情等采集均统一走**定时日程 + 角色化 Worker** 机制：

1. 在日程（`90-Meta/schedules.yaml`，可由人或在对话中让 Router 通过 `schedule` 工具维护）配置触发时间与可选的 `startAt` / `endAt` 绝对起止边界和关联 `taskId`；
2. 到点唤醒 Router，Router 调用 `create_task`（可指定 `parent` 与具备相应 skills/MCP/工具的角色 `role`）并 `dispatch` 给 Worker；
3. Worker 完成后，Router 读子任务结果，按 `(source, source_id)` 幂等去重创建 `candidate` 或将结果汇总到父任务笔记。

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
- **幂等锚与两段式投递**：`state.json` 的 `runs` 记计划触发时刻，`scheduleDeliveries` 在交付前先行落盘 `planned` 记录、执行 hook 返回或 resolve 后置为 `delivered`，启动恢复时自动补送滞留的 `planned` 交付。此标记不保证 Router 已持久接收或外部动作恰好执行一次；`every` 锚在固定刻度上，从没跑过时以启动时刻为第一格。
- **一次性与本地墙钟预览**：除 `cron`/`every`/`idle` 外，正式支持一次性 `at` 日程（「30 分钟后」在提交时刻一次性计算并固化，编辑与重启不重复倒数），`previewSchedule()` 基于配置时区返回完整日期/星期及夏令时缺失或重复时刻建议；取消或过期分别落入 `cancelledSchedules` 与 `missed`。
- **闲时**：只在没有定时任务、没有交互、Worker 都空闲时才发。

日程在 Obsidian 或桌面端「定时日程」页维护；桌面端与 Web 设置页均支持启停与「立即运行」。

---

## 10. Web（冻结的兼容入口）

保留现有行为与修复，不新增独立业务能力。优先验证桌面端的日常闭环再决定退役；若正式支持浏览器客户端，应先迁移为 daemon 客户端。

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

- **超时即关闭。** 待决项到期置为 `expired`，不再挂在待决队列里；事后补答会被拒绝。
- **终态 outbox。** Worker 结束先按派工 ID 保存报告。账本和笔记按该 ID 对账；笔记在同一次原子更新中写累计用量和投影标记，补送不重记。Router 空闲时串行处理，模型正常返回后才删除；中断或失败保留并重试。发生在确认前的崩溃仍可能让 Router 看到同一 ID 两次，不承诺恰好一次。
- **会话恢复门控。** 续用上次会话前先验证文件真的能打开：打不开就换新会话、在派工提示里明说"连续性中断"（让它从任务笔记读起）、坏文件进 `state.json` 的毒名单不再重试。Router 自己的会话文件坏了也一样——换新会话并向人说明记忆丢失，不再让整个内核起不来。
- **失败结构化。** 置 `failed` 一律写 `failure_reason`（事实代码，不判断内容）；含义与处置写在 runbook。
- **任务之间的阻塞。** `blocked_by` 记录一个任务在等哪些任务。内核只认事实：等的任务都到了 done / dropped，就唤醒 Router 一声 `[解除]`，然后把字段清掉——所以只会叫一次。failed 不算结束，找不到笔记的更不算（一个手写错的 ID 不会让任务悄悄放开）。`set_task`、文件监听（人在 Obsidian 里改）、启动扫描三条路都通向同一个判断。接不接着做由 Router 决定，内核不拦派工。
- **用量记账。** 模型每回复一条，内核就把 pi 上报的用量累加进这次 Worker 尝试（派工账本里的 `usage`），结束时与任务笔记里已有的 `tokens` 相加；崩溃后补送的终态也带着用量。Router 自己的用量不属于任何任务，只在 `status()` 里汇报（本次内核启动以来）。内核被打断的尝试没有用量记录。
- **审计日志。** 谁在何时做了什么，追加进 `<VAULT>/.pipa/audit/YYYY-MM.jsonl`（一月一文件，权限 0600，坏行跳过、断电留下的半截行下次写入时自愈）：改任务记前后状态（其余字段只记名字）、派工记派给谁、守卫每次裁决记规则码、Worker 的 bash 记脱敏后的命令、问人与回答只留脱敏短片段。正文、完整 prompt、密钥与绝对路径从不进日志；写不进去不挡正事但会报错。人在 Obsidian 里的改动按「不是内核/agent 刚写过的」归因——自己人的写入窗口内不记，宁可漏一条，不把 agent 的写入记到人头上。`status()` 汇总今天撞了几次守卫（`guardBlocks`），设置页有只读面板（`GET /api/audit`）。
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
| Worker 默认禁写终态 | `set_task` 对 Worker 禁止写 `dropped`，且默认禁止写 `done`；仅当角色 `allow_done: true` 或本任务/未结束父任务 `allow_worker_done: true`（均仅人可改，不进模型工具参数）时放行 `done`；`create_task` 禁止将新子任务挂到已 `done`/`dropped` 的父任务下 |
| 任务 frontmatter 只能经 `create_task` / `set_task` 改 | 预检归一化后的 `edits[]`，写入前再检查实际目标与结果；拒绝符号链接和硬链接 |
| 日程变更护栏 | 直接写 `schedules.yaml` 由 `capability_file` 拦截；Router 仅能经 `schedule` 工具维护自己创建的日程（`managedBy: router`），禁止修改/启停/删除人工或系统内置日程，且受五段标准 cron、最小 1m 间隔和 50 条上限约束 |
| 只有人应用配置与规则 | 拦角色、skills、prompts（`90-Meta/prompts/` 命令模板）、`pipa.yaml`、`schedules.yaml`、mcp、runbook、memory；`.pipa/` 隐藏目录对 Router 和 Worker 均不可读写 |
| 显式授权 | 仅本机 `trustedRoles` 才能启用角色声明的额外能力（bash / MCP / skills），默认为空 |

**不是 OS 沙箱。** 显式授权的角色仍以当前 OS 用户运行。`DENY` 只是纵深防御，不是动作级审批；生产化前仍需文件、进程与网络隔离。读到的数据可能发给配置的模型服务商；审计脱敏不等于转录脱敏。守卫回归由 `tests/guard.test.ts` 与 `tests/host.test.ts` 覆盖：

| rule | 拦的是什么 |
|---|---|
| `router_bash` | Router 调 bash |
| `untrusted_bash` | 默认 Worker 的任意命令 |
| `read_scope` | 文件读取、列表超出授权范围或目标无效 |
| `deny_bash` | 受信 Worker 的 bash 命中 DENY 清单 |
| `router_outside_vault` | Router 写 / 改 vault 之外的文件 |
| `capability_file` | 改角色、prompts 命令模板、`pipa.yaml`、`schedules.yaml`、mcp.json、runbook、memory |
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

运行目录统一为 `$PIPA_HOME/run`、`$XDG_CONFIG_HOME/pipa/run` 或 `~/.config/pipa/run`（按优先级）。默认目录与长路径回退目录归当前用户且权限为 0700；socket 权限为 0600。自定义 `--socket` 的父目录须已经存在、不是符号链接且归当前用户、权限 0700。macOS 在接入时必须验证对端 UID，无法取得凭据即拒绝；Linux 兼容模式依赖私有文件系统权限，不声称已经校验对端 UID。升级前先停止旧进程，特别是使用过旧 Caches 默认锁目录的调用方。

daemon 纯无头运行，拥有 Kernel、Scheduler 和 Router，不再依赖 GNU Screen、伪终端或 `InteractiveMode`。App 和 `pipa tui` 均通过 NDJSON v2 Unix socket 请求与事件订阅连接到同一个后台，支持多终端并发连接与实时同步；升级混用 v1/v2 时在 `hello` 握手阶段直接以 `UNSUPPORTED_VERSION` 拒绝并给出可操作的升级或重启提示（不自动强杀正在工作的后台），已移除的旧方法（如 `terminal.open`）按原请求 `id` 返回 `UNKNOWN_METHOD`。关闭终端、按 `Ctrl+D` 或输入 `/quit` 只断开当前 socket 客户端，后台 daemon 保持存活，如需停止后台使用 `/shutdown`。TUI 进程内用纯 `pi-tui` 原语（`TuiAltScreen`、`HStack`、`VStack`、`ScrollView`、`Editor`）实现 Router 对话面板、扩展 UI 宿主与右侧控制室分栏；`/vault` 回执、`vaultChanged` 广播与断线重连汇入同一去重切换入口，无论广播与回执谁先到每端只初始化一次，并在切换时清理旧任务详情与 Worker 视图、作废旧 Vault 的延迟读响应。

每个 Vault 运行态有独立的事件总线；daemon 只转发当前 Vault 的事件，并在切换时通知已连接的桌面端重新订阅。订阅快照附带同一 Vault 的后台状态；桌面先应用快照和水位，再消费后续事件。连接或 Vault 变更后忽略旧读响应，断线期间保留最后一次工作区视图，切换 Vault 时清除旧详情和未发送队列。首次连接未拿到快照前单独显示连接状态，不进入空工作台。

桌面聊天发送、建任务、立即触发日程各自使用稳定的 `requestId`，离线聊天项在入队时就分配编号。写入或回执查询绑定原 Vault；切换时在途写入的回执仍归原 Vault。丢失回执时，桌面会在有限时间内只读查询 `requests.get`；查不到或切换了 Vault 时提示「结果待确认」，不自动重放。回执表示 daemon 接收或裁决请求，不代表 Router 或日程的后续工作已完成；业务变更与回执账本也不是同一个事务。

关闭窗口保留 App（含菜单栏和通知）及后台；Cmd+Q 退出 App 后后台继续，但 App 不再发送系统通知。登录项启动的是 App，而非独立的后台登录服务；桌面设置和菜单栏共用停止确认。

TUI 底栏和 App 设置页显示 daemon PID。`pipa daemon` 输出 PID、Vault 和 socket，前台新启动的 daemon 可用 Ctrl+C 停止；连接已有实例时仅输出状态。排查运行环境与 Vault 异常可使用只读命令 `pipa doctor [vaultPath] [--json]`（零写入、零密钥与正文泄露，覆盖版本/协议探测、锁 PID 存活、配置权限、outbox 积压、孤儿待决、活跃派工与 Router 毒会话行）。CI 与发布工作流统一锁定 Bun `1.4.5`。

桌面端直接复用 `src/contract.ts` 的纯数据类型、状态标签及 `src/daemon/protocol.ts` 的帧定义和版本号，不维护 DTO 副本。内核模块原有类型导入路径保留兼容转出。`createAppStore(transport)` 独立持有每个实例的工作区、读取代次、实时缓冲和离线队列；`store.ts` 只装配 App 使用的实例，外观与草稿偏好由 `preferences.ts` 管理。释放实例时取消订阅、断开传输并清理工作区及刷新定时器。Router 结束时，正式转录读取失败不会立即抹掉临时回复；成功读取且仍属同一轮时才完成交接。

桌面测试：`bun run check:desktop` 检查 NSH 项目及实际 TS/TSX 源码，`bun run test:desktop` 运行 Rust、客户端状态与水位回归和无头 UI 测试，`bun run test:desktop:tui` 在 NSH 真实终端宿主（`--target tui`）下验证终端模式布局与对话框文本路径回退（交互体验用 `bun run dev:desktop:tui`），`bun run test:desktop:smoke` 在 AppKit 上走真实 Rust Unix socket、daemon 和临时 Vault，使用假模型覆盖流式断线恢复、另一客户端切换 Vault、写入回执丢失及无法确认的分支。后者不是安装包验证。

### 桌面归档与 Webhook 设置

任务页先预览后确认归档：候选仅包含 30 天前未更新的已完成／已取消任务，排除活跃派工及同名已归档笔记；只移动笔记到 `60-Archive/`，不移动或删除产物。确认时重新计算候选；列表变化须重新预览。每个移动独立执行，不是跨文件事务，也不与外部编辑器锁步。

设置页可启停 Webhook、选择级别、替换或清除本机地址，以及手动发送固定测试消息。地址仅落在 `.pipa/local.json`，读取只返回主机名和不透明修订；完整 URL 不进回执或日志。只向已配置地址发送，不跟随重定向，不读取响应正文。归档、通知设置与测试发送均绑定 Vault，写请求携带 requestId，回执丢失时只查询，不重放。

### 桌面角色管理与父子任务

侧栏「角色管理」（Cmd+7）支持在 App 内完成完整角色配置：新建/编辑/删除角色、设置继承（`extends`）、工具白名单、skills、MCP JSON、覆盖模型、思考深度、时限、提示词合并模式、角色级直接完成授权（`allow_done`），以及在本机 `.pipa/local.json` 中显式授予或撤销 `trustedRoles`（带二次确认，立即生效于内核）。

任务页支持展示与互跳父子任务（子任务汇总计数、列表和返回父任务入口），并在新建任务弹窗与任务详情中提供 `allow_worker_done` 开关（落盘至任务笔记 frontmatter；开启于父任务时子任务自动继承直接完成授权，默认仍为关闭需人工验收）。日程页支持设置和展示 `startAt` / `endAt` 绝对起止时间、已结束标记及关联父任务跳转；设置页提供低频维护操作「手动轮换 Router 会话」。

`management.get` 与 `management.change` 绑定 Vault，写入携带 requestId，与 Vault 切换串行裁决；已有角色以内容修订检查冲突。桌面在切换 Vault 时清除编辑上下文，断线禁止保存。

### 桌面规则与审计

侧栏「规则与审计」（Cmd+6）提供 runbook / memory 原文查看与完整文档编辑、提案原文审阅及应用或归档、最近 200 条审计记录的只读搜索。`review.get`、`review.save`、`review.resolve`、`audit.tail` 均绑定当前 Vault；写请求携带 requestId，与 Vault 切换共用串行裁决队列。保存前比较读取时的内容修订，提案应用同时校验提案与目标文档的修订，冲突时要求重新读取，不自动合并或覆盖。修订检查不构成与外部编辑器之间的文件事务。应用时目标文档原子写入后归档提案，两文件操作不是事务，异常时核对实际文件。回执丢失只查询原 Vault，不重放写入。审计记录不新增正文内容。界面在切换 Vault 时清空旧编辑上下文，断线保留本页草稿并禁止保存；离开页面不持久化草稿。模型工具面不变。

### TUI 命令

pipa 控制室扩展命令统一以 `/pipa:` 开头，不保留无前缀的别名。TUI 自身内置 `/model`、`/rotate`（别名 `/new`）、`/abort`、`/vault`、`/quit`（别名 `/exit`）、`/shutdown` 等会话与连接控制命令。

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
├── README.md
├── ARCHITECTURE.md
├── package.json  tsconfig.json
├── src/
│   ├── cli.ts           # CLI 入口：默认进 TUI，支持 daemon / doctor / web / init
│   ├── doctor.ts        # 只读环境与 Vault 健康体检（版本/协议、锁、权限、outbox、待决、毒会话）
│   ├── boot.ts          # 无头启动：加载 Vault 双层配置、Store、Audit、Kernel 与 Scheduler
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
│   ├── scheduler.ts     # 墙钟检查、一次性 at 与两段式投递、起止边界、DST 预览、统一日程变更服务、补跑、闲时闸门
│   ├── tools.ts         # 七个工具
│   ├── kernel.ts        # 编排：Router 生命周期/轮换、Worker 派工池、恢复与阻塞解除
│   ├── kernel/          # 内核子模块：task-graph.ts / guard-audit.ts / session-events.ts / outbox-delivery.ts
│   ├── contract.ts      # 跨前端/TUI/桌面端共享契约与协议 DTO（src/web/contract.ts 兼容转出）
│   ├── daemon/
│   │   ├── server.ts   # 后台服务、订阅水位、实体队列与请求回执
│   │   ├── client.ts   # Bun/Node Unix socket 客户端
│   │   ├── protocol.ts # NDJSON v2 帧与方法清单
│   │   ├── lock.ts     # flock、运行目录、安全边界
│   │   ├── management.ts # 人类客户端角色与来源配置管理
│   │   └── launch.ts   # 无头后台拉起与就绪探测（脱离父进程组）
│   ├── artifacts.ts     # 人类客户端只读产物预览与安全导出：路径/独立文件守卫与有界 UTF-8 读取
│   ├── snapshot.ts      # Web、TUI 与桌面端轻客户端共用的 StateSnapshot / TaskDetail 投影
│   ├── client-api.ts    # TUI 扩展与轻客户端共用的异步业务薄接口（复用 contract.ts，预创建 Bus 消除首启竞态）
│   ├── tui/             # 纯 Unix socket TUI 客户端（index.ts / app.ts / chat-pane.ts / ui-host.ts / onboarding.ts / extensions/{index,snapshot-feed,viewer,pipa-status,pipa-ask,sidebar/*}.ts）
│   ├── web/server.ts    # Hono：接口、SSE、静态资源（SPA 回退）、令牌
│   └── desktop/         # NSH v0.8.1 macOS 原生桌面端（独立 nsh / TypeScript 工程）
│       ├── App.tsx      # macOS Window / Tray / ApplicationMenu / Notifications 生命周期入口
│       ├── src/ui/      # Gallery 视觉设计系统（theme / looks / icons / Select / Choice / Markdown / Toast）
│       ├── src/client/  # transport.ts（真实传输）、transport-api.ts（接口）、fake-transport.ts（测试）
│       │                # create-store.ts（可实例化工作区）、preferences.ts（应用偏好）、store.ts（装配）
│       ├── src/components/ # Sidebar / TitleBar / CommandPalette
│       ├── src/screens/ # Setup / Chat / Decisions / Tasks / Schedules / Review / Management / Settings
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
└── tests/               # 守卫矩阵、工具面、内核编排、daemon、doctor、桌面冒烟、Web 边界、提案与归档、推送通道、vault、audit、web-lib
```


---

## 16. 路线

1. **走路骨架**（✅ 已验收）：从「今日」新建任务，经 Router 派给默认 Worker；在页面回答 Worker 的 `ask`，下载产物，并由 Router 验收。另验证终态落盘后强制退出，重启可补送且不重复计量。
2. **单日闭环**（✅ 手动触发已验收）：固定 JSON 采集去重、晨报人工筛选、只派选中任务、日报和反馈提案落盘。真实来源及休眠补跑留待生产化验证。
3. **生产化**：登录自启、休眠补跑、轮换、更多角色与来源。

---

## 17. 发布前验收

- **当前重心聚焦 macOS App 日常路径、App 内首次模型登录与正式分发**；Web 与旧 `pi-tui`（`src/tui/`）均已功能冻结，只做兼容维护，退役前按 [Web 与旧 TUI 退役验收清单](docs/web-retirement.md) 逐项确认替代路径。
- 无头 daemon 的长时运行与休眠恢复、日程投递故障语义与跨客户端同步。
- 干净 Mac 上的签名、公证、安装与后台授权。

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
{ "port": 7420, "token": "…", "trustedRoles": [] }
```

用户全局 `~/.config/pipa/last-vault`（支持 `$XDG_CONFIG_HOME/pipa`）仅存上次打开的 Vault 路径指针；首次打开仍在使用旧 `~/.config/pipa/config.json` 或 `~/.pipa/config.json` 的 Vault 时会自动无损复制迁移。升级不覆写已有 Vault。`workerReadRoots` 接收 Vault 下的相对目录，只授权确实需要的资料；`trustedRoles` 只用于用户完全信任、愿意承担宿主权限风险的自定义角色。旧高权限 Worker 的转录不会续接到降权会话。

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

**⏳ 尚未验证**：真实采集角色来源；`noSkills` 与 `additionalSkillPaths` 的组合；按角色注册 MCP server；休眠后的定时器行为；浏览器通知在本机 Chrome 与 Safari 上的表现；PWA 安装与登录启动；真实模型会话损坏或权限收紧时的恢复门控（已有假宿主与真实 `SessionManager` 用例）。

**📄 依据**：pi 1.6.1 随包文档（`sdk.md`、`extensions.md`、`skills.md`、`mcp.md`）与 `dist/bun/`；`dsh-superagent-prototype` 的 docs 000、001、003；`dsh-sun-space` 的 ARCHITECTURE 与 HANDOFF。
