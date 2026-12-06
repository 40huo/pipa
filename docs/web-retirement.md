# Web 兼容入口退役验收

状态：v0.6.12 源码对照，暂保留 `pipa web`、`bun start` 和 Web 构建链作为兼容回滚路径，待真实工作 Vault 试跑与正式 macOS 分发闭环验证完成后再移除。

| 工作路径 | 当前替代 | 验收或取舍 |
|---|---|---|
| Router 对话、待决、任务（含父子任务）及产物 | Desktop + Daemon；TUI 提供日常终端路径 | 已补齐父子任务展示与互跳。浏览器拖拽看板和对话历史搜索暂不作为退役阻塞项。 |
| 日程（含 `startAt`/`endAt` 与关联任务）、提案、规则与记忆、审计 | Desktop + Daemon；Router 可经 `schedule` 维护日程 | 已有界面及 RPC 用例；待用实际工作 Vault 走一次连续日常流程。 |
| 批量归档、Webhook 配置与测试 | Desktop + Daemon | 桌面归档为固定 30 天并先预览；待用正式 Webhook 接收端实测。 |
| 完整角色配置与本机受信授权 | Desktop「角色管理」页 | 已支持继承、工具、skills、MCP、模型、时限、`allow_done` 与本机 `trustedRoles` 授权，无需切回 Web 或 Obsidian。 |
| 外部采集（原连接器） | 已移除代码式连接器，统一改为定时日程 + 角色化 Worker | 彻底 AI-Native，无独立连接器概念。 |
| 任务级 `allow_worker_done`（含父任务向下继承） | Desktop 任务新建/详情开关 | 已落地并落盘至任务 frontmatter。 |
| Router 手动轮换 | Desktop 设置页 | 已落地带二次确认的「轮换会话」按钮。 |
| 首次模型登录与正式 macOS 分发 | 待补齐 | 外部用户分发前需补 App 内模型凭据引导，并完成 Developer ID 签名、公证、干净 Mac 安装与后台授权验收。 |

退役前剩余验收项：
1. 真实工作 Vault 连续日常试跑（含真实 Webhook、Desktop + TUI 共用同一 Daemon、父子任务定时监控全流程）；
2. 面向外部用户的 App 内模型登录引导；
3. 正式 macOS 签名、公证、干净环境启动与后台登录项验收；
4. 确认以上通过后，单独提交移除 `web/`、`src/web/` 与前端构建链（保留 Daemon 协议与 `src/contract.ts` 供未来 Windows / 手机端复用）。
