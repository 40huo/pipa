# pipa macOS App 架构提案

2026-12-05 · 供实现评审。首发平台为 macOS，本文中的服务、协议和一次性日程表单均为提案。

## 桌面端与后台服务

首选 NSH TSX 窗口与 macOS 菜单栏入口，由独立的用户级 Bun 服务持有同一 vault 的唯一内核。这个边界由两个产品需求决定：用户关掉窗口后，凌晨日程仍要触发；用户在 TUI 答过的问题，桌面端应立即显示已处理。NSH 的 AppKit 宿主提供原生控件与通知接口，现有 TypeScript 内核继续负责 pi、文件守卫、调度与恢复。

| 部件 | 职责与接口 |
|---|---|
| 桌面 App | 首次选择 vault，显示后台服务授权状态；主窗口提供 Router 对话、待决、任务与日程。菜单栏显示待决数和运行数。点通知按 decisionId 打开当前状态，过期或已答时显示结果。 |
| 本地客户端协议 | 从正在开发的 PipaClientApi、snapshot 投影提取独立契约，保留进程内实现；桌面增加 Unix domain socket 传输。补 Router 的发消息、停止、历史、流式事件与日程操作。TSX 使用生成的 TypeScript 声明，协议样本供两端测试。 |
| 后台服务 | 在 bootRuntime 之前获取 vault 独占锁，随后启动 Kernel、Scheduler、DecisionManager 和 Outbox；串行裁决改变同一实体的请求。运行目录按用户隔离，socket 放本机用户私有目录，绑定前校验目录和连接身份。vault 中的路径别名按真实路径归一。 |
| 存储 | 任务以 vault 笔记为准。内核运行事实沿用 Store，终态交接沿用 Outbox。客户端只保留草稿、窗口位置和可丢弃的显示缓存；所有任务改变走现有内核入口，凭据留在宿主凭据层。 |

NSH v0.8.1 要求 macOS 14+，建议以此作为首版最低版本，由已签名 App 通过 SMAppService 注册用户 LaunchAgent。明确区分关闭窗口、退出前台与停止后台。登录项未获授权时展示实际状态。机器休眠或用户退出登录时无法承诺准点执行，恢复后按各条日程的宽限处理。发布先验证 Developer ID 签名、公证、内嵌 Bun 与 pi 依赖、模板及授权目录访问，在未安装开发工具的 Mac 上从 Finder 启动并重启一次。仓库的 CLI 构建保留外部依赖，单独复制 dist/cli.js 无法完成分发。[Apple SMAppService](https://developer.apple.com/documentation/servicemanagement/smappservice)

## 接口与并行开发边界

1. App 先用假服务做「收到待决 → 回答 → 看关联任务」和「创建日程 → 看下次触发」两条路径。客户端只发送结构化意图。预览产物需沿用内核路径检查，导出经文件选择器写入指定位置。
2. 第一版协议用有版本的逐行 JSON。握手返回协议版本、服务实例 ID、vault 标识。读取返回快照和事件水位，服务在同一串行边界登记订阅并缓冲水位后的事件。现有 Bus 的 seq 只在本进程有效；实例变化、断线或序号跳跃时重新订阅并取快照及所需转录。流式片段仅用于临时显示。
3. 写命令携带 requestId。涉及派工、建任务、添加日程的重试需要稳定实体 ID 或持久去重记录；响应丢失后可查询原结果。答题由 DecisionManager 检查 pending 和 triage 修订。两个界面同时回答时，后到者刷新决策结果。
4. 独占锁要覆盖所有能启动内核的入口，且早于迁移、初始化和恢复。建议由 OS 持锁到进程退出，避免仅凭 PID 文件判断。当前原生 pi InteractiveMode 持有进程内 Router，仅把 tasks/decisions 接到远程接口无法迁移聊天。在 TUI 支持远程会话前，两种宿主对同一 vault 互斥，并保留独立 TUI 启动方式。两个客户端共用后台的验收需等 TUI 能附着同一会话。
5. 放弃 Web 可分两次提交：先将共享契约移出 src/web，让内核、TUI 与 App 独立构建；等新入口可用，再清理前端与 Web 打包、npm files、默认启动和 CI。当前 TUI 工作树已有 client-api、snapshot 和 artifacts 改动，应在它落定后衔接。

## 定时语义

当前 Scheduler 每 30 秒看一次配置时区的墙钟。cron 是日历周期，every 是固定间隔（无历史时立即触发第一格），idle 在指定窗口且内核空闲时触发，同一条至少间隔 30 分钟。普通日程可配 window 与 catchUp，默认宽限两小时。到点可以采集、做积压对账或唤醒 Router，任务完成时间由实际执行决定。

锁定的 Croner 11.0.1 也接受带引号的本地日期时间。以下两条可用于现有 90-Meta/schedules.yaml。第一条只触发一次，第二条在周一到周五触发。

```yaml
schedules:
  - id: sunday-review-once
    cron: "2026-12-06T03:00:00"
    catchUp: 2h
    wake: "请整理本周待验收的任务"
  - id: weekday-review
    cron: "0 9 * * 1-5"
    wake: "请检查今天待验收的任务"
```

用临时 vault、Asia/Shanghai 和真实 Scheduler.tick 重建 Store 与 Scheduler，验证了周六无触发、周日 03:45 补触发一次、重开后 04:00 未重复、周一工作日规则正常触发。现有模板只声明五段 cron，ISO 写法是已验证的实现能力。初次启动已经超过宽限时，cron 只回看宽限内的时刻，旧的一次性日程可能没有 missed 记录。

桌面端建议正式提供一次性 at；「30 分钟后」以提交时刻计算一次并固化，编辑和重启均不能重新倒数。「今晚三点」在提交前回显完整日期、星期和时区。固定时刻走 Clock 的配置时区，夏令时缺失或重复的时刻应给出可选择的实际时间。周期规则允许预览接下来几次。普通周一至周五已有支持；中国法定工作日需要按年的放假与调休补班覆盖表，注明适用年度，缺年提示。日历数据由人维护或导入，执行器只查日期。

首版由 App 以人的身份维护日程。若要求 Router 聊天直接预约，先约定模型到 App 的结构化提案/确认接口；如扩展模型工具，须先修改 AGENTS.md 清单和用例。当前 schedules.yaml 受能力文件守卫保护。一次性日程应有独立 ID 和取消/错过记录；计划定义存 vault，投递状态属于运行事实。现有 tick 先记 runs 再 wake，崩溃窗口内可能漏投。若产品要求可靠投递，为每个计划时刻先持久化触发记录，再通过带稳定 ID 的入口交付并确认，重启补送；界面分别展示计划触发、已接收与任务结果。涉及外部副作用时，仍需执行方支持幂等。

## 插件决策

| 候选 | 核实的机制 | 对 pipa 的决定 |
|---|---|---|
| pi-subagents 0.90.0，nicobailon 版 | 前台子会话、独立后台 runner；公开进程内 RPC 有 spawn、steer、stop、resume，包本身可向模型暴露委派工具。 | 保留 dispatch 与 Kernel 对 assignment、并发、修订及 Outbox 的所有权。未来确需后台子进程时，可在 host.ts 后验证执行适配器。先证明真实子进程只能改自己任务、有同一套文件工具与守卫、能取消和恢复、终态按 assignmentId 只投影一次。若不能注入相同权限，保留当前 SDK Worker。 [上游接口](https://github.com/nicobailon/pi-subagents/blob/f8248a7d0851df3dec8313764bd0be89d261003d/docs/extension-api.md) |
| @juicesharp/rpiv-ask-user-question 2.16.0 | TUI 提供多选、自填和备注；RPC/ACP 走宿主对话框，非交互运行隐藏工具。 | 借鉴交互，继续让 ask 立即返回 decisionId。桌面端用原生单选、多选和文本控件提交到 DecisionManager，保证离线待答、到期、修订冲突处理与回答后唤醒 Router。 [发布包](https://www.npmjs.com/package/@juicesharp/rpiv-ask-user-question/v/2.16.0) |
| billion-context-pi 0.1.83 | 模型主动压缩片段、搜索摘要并解压；接管 pi 自动压缩，压缩状态在会话旁的 .acp.json；还带可关闭的委派能力。 | 暂缓默认接入。当前 Router 达到默认 65% 上下文占用或 14 天会话年龄时，尝试写交接摘要并轮换；压缩改变占用，也影响轮换时机。插件增加模型工具，且新会话有自己的压缩状态。产品若重视单会话连续性，可单独评估。 [Pi 包说明](https://pi.dev/packages/billion-context-pi) |

长上下文评估使用合成 vault 和同一任务轨迹，对照现行轮换与仅启用上下文功能的实验宿主。覆盖早期决定被人修改、Worker 受阻后续跑、跨会话交接、恢复时 sidecar 缺失四种情况。比较旧决定误用次数、应记事实召回、每完成任务的 token 与等待时间、恢复后的工具面和日志写入位置。实测有净收益再提出工具面变更，仓库测试继续使用假模型。以上三个插件均只检查了发布包与上游资料，尚未在 pipa 内做端到端兼容验证。

## 实现顺序与验收

| 阶段 | 交付与验收 |
|---|---|
| 1. 宿主与协议 | 临时 vault、假模型启动服务；并发启动只有一个内核，客户端断开重连能看到完整待决与转录；当前 TUI 独立可运行。 |
| 2. 可用的桌面闭环 | 选 vault、Router 对话、待决通知与回答、任务和产物。关闭窗口再打开仍能续接，两个客户端重复提交只产生一个结果。 |
| 3. 日程与分发 | 一次性、间隔、周一至周五的预览和编辑；模拟休眠、重启、超宽限、取消及投递中断。签名安装包在干净 Mac 上运行，后台授权可见可撤销。 |
| 4. 退役与实验 | 共享契约脱离 Web 后移除 Web 发行链；插件试验单独排期，不成为发布依赖。 |


## NSH v0.8.1 真机验证（2026-12-05）

环境为 Apple Silicon、macOS 27.0.1、NSH CLI 0.8.1（98b97b1）。使用 release 的 arm64 工具链并核对发布方 SHA-256，测试数据、App 和构建产物位于临时目录。项目运行时依赖没有新增。

| 实验 | 操作与观察 |
|---|---|
| 长会话阅读 | 生成 10,000 条混合高度的中文消息，滚入历史，展开其中一条工具记录。末条消息以 50ms 间隔更新 40 次，并在输入框键入两行中文。800 × 650 窗口的原生 AppKit 测试中，首个可见消息索引保持为 22，草稿与预期逐字一致。 |
| 流式末尾和焦点 | 跳到第 10,000 条附近，观察末条文本逐段更新。更新期间编辑草稿，结束后直接发送键盘事件，焦点仍在输入框。两条场景在原生窗口与 headless 引擎各通过一次。另在打包的 App 中开启 30 秒连续输出，用户实机确认中文输入法候选和选词正常。没有采集帧率、峰值内存或最低支持系统的性能数据。 |
| 后台日程 | 将包含真实 Scheduler、Store 和 DecisionManager 的测试服务编译为 Bun 可执行文件并嵌入桌面 App，通过临时用户 LaunchAgent 启动。桌面 App 用本机请求预约一次性日程并退出。计划 02:10:31，内核于 02:10:53 产生待决，符合 30 秒轮询。角色、模型调用和外部连接器未参与。 |
| 通知与回到任务 | 服务在收到待决通知事件后，由独立 NSH 通知 helper 调用 macOS。首次从临时目录启动时 usernoted 无法验证客户端，返回 default / shown=false。将同一 ad hoc 签名 helper 放到用户 Applications 并注册，重试同一待决得到 granted / shown=true。点击系统通知后，主界面重新启动、展示该 decisionId，并在 02:11:30 将其置为 answered。重复提交被现有 DecisionManager 拒绝。 |
| Unix socket | mixed 模板中的 Rust 模块通过 UnixStream 连接本地 Bun.listen，发送 ping 并读取 pong，TSX 展示返回值。真实 AppKit 窗口的测试通过。首次模块构建耗时 2 分 32 秒，原生开发宿主另耗时 3 分 14 秒。这次为有一秒读超时的同步短请求，正式事件流仍需异步执行、取消、超时和断线重连。 |
| 打包边界 | 桌面包和通知包均通过 codesign --verify --strict --deep。实验通过 launchctl 临时加载服务，通知 helper 单独安装。正式包仍需验证嵌套 helper 的身份与回调、SMAppService 注册、Developer ID 签名、公证和干净 Mac 安装。测试机没有有效 Developer ID 签名身份。 |

通知实验用带临时 token 且检查 Host/Origin 的回环 HTTP 便于观测。正式协议仍需实现订阅、断线重连和请求去重。App 遇到 shown=false 时应保留待决并提供入口，遇到重复回答时刷新其当前状态。测试结束后已卸载临时 LaunchAgent 并移除用户 Applications 中的测试 helper。


### 结论与复测入口

已验证的 NSH 能力覆盖长会话列表、流式更新期间的输入、中文输入法、安装后的通知回调和原生扩展访问 Unix socket。桌面方案采用 NSH TSX + Rust 平台适配 + 独立 Bun 服务，最低 macOS 14。正式后台服务注册、完整 pi 会话跨进程连接与发布签名继续按前述实现阶段验收。

实验源文件保存在本机 `/tmp/pipa-nsh-GmYX0NNS`，该路径可能由系统清理。`probe/` 包含两条长会话测试，`ipc/` 包含 Unix socket 原生模块测试，`client/`、`notify/` 与 `backend.ts` 包含通知闭环。复测长会话可在 `probe/` 依次运行 `../nsh/bin/nsh check`、`../nsh/bin/nsh test`、`../nsh/bin/nsh test --target macos`。复测 Unix socket 需先由 `bun ping.ts /tmp/pipa-nsh-GmYX0NNS/ping.sock` 启动本地响应器，再在 `ipc/` 运行 `../nsh/bin/nsh test --target macos`。通知测试使用的临时后台服务已经卸载，需要重新加载实验服务并安装 helper 后复测。

本机仓库检查 `bun check` 通过，`bun test` 重跑为 271 通过、0 失败。首次全量测试在原生宿主编译期间出现一条 5 秒超时，重跑通过，超时原因尚未单独定位。编译与试验源文件留在临时目录供排查，系统中运行的测试服务和测试窗口已停止。
