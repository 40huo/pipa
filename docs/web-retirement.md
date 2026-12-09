# Web 与旧 TUI 兼容入口退役验收

状态：v0.6.15 源码对照。当前产品重心聚焦 **macOS App（`src/desktop/`）+ 无头 `pipa daemon`**；**Web（`web/`、`src/web/`）与旧 `pi-tui` 客户端（`src/tui/`）均已功能冻结**，暂保留作为兼容回滚路径，待真实工作 Vault 试跑、App 内首次模型登录与正式 macOS 分发闭环验证完成后一并移除。

> 若后续需要终端形态，复用 `src/desktop/` 已适配的 NSH `--target tui`（`bun run dev:desktop:tui` / `bun run test:desktop:tui`），不再维护独立的 `pi-tui` 前端代码库。

| 工作路径 | 当前替代 | 验收或取舍 |
|---|---|---|
| Router 对话、待决、任务（含父子任务）及产物 | macOS App + 无头 Daemon | 已补齐父子任务展示与互跳、产物安全预览与导出；浏览器拖拽看板和对话历史搜索暂不作为退役阻塞项。 |
| 日程（含 `startAt`/`endAt` 与关联任务）、提案、规则与记忆、审计 | macOS App + 无头 Daemon；Router 可经 `schedule` 维护日程 | 已有完整界面及 RPC 用例；待用实际工作 Vault 走一次连续日常流程。 |
| 批量归档、Webhook 配置与测试 | macOS App + 无头 Daemon | 桌面归档为固定 30 天并先预览；待用正式 Webhook 接收端实测。 |
| 完整角色配置与本机受信授权 | macOS App「角色管理」页 | 已支持继承、工具、skills、MCP、模型、时限、`allow_done` 与本机 `trustedRoles` 授权，无需切回 Web、TUI 或 Obsidian。 |
| 外部采集（原连接器） | 已移除代码式连接器，统一改为定时日程 + 角色化 Worker | 彻底 AI-Native，无独立连接器概念。 |
| 任务级 `allow_worker_done`（含父任务向下继承） | macOS App 任务新建/详情开关 | 已落地并落盘至任务 frontmatter。 |
| Router 手动轮换、多客户端切换 Vault | macOS App 设置页 + NDJSON v2 后台 | 已补齐协议 v2 握手升级兼容与切换去重；旧 `pi-tui` 无额外独占能力。 |
| 首次模型登录与正式 macOS 分发 | **待补齐（当前最高优先级）** | 外部用户分发前需补 App 内模型凭据引导（彻底解除对终端/CLI 配置模型的依赖），并完成 Developer ID 签名、公证、干净 Mac 安装与后台授权验收。 |

退役前剩余验收项：
1. **App 内首次模型登录与凭据引导**：在 macOS App 内完成模型登录/API Key 配置与可用性检测，不再提示用户去终端跑 `pi auth login` 或旧 TUI；
2. **真实工作 Vault 连续日常试跑**：用 macOS App + 无头 Daemon 走完「日程触发 → 候选任务 → 人工筛选 → Worker 交付 → Router 验收 → 归档/Webhook」，确认全程无需切回 Web 或旧 TUI；
3. **正式 macOS 分发验收**：完成 Developer ID 签名、公证、干净 Mac 安装、首次启动与登录项验收；
4. **收口移除**：确认以上通过后，单独提交移除 `web/`、`src/web/`、`src/tui/` 与 `@earendil-works/pi-tui` 依赖（保留无头 Daemon、`src/cli.ts` 后台/初始化入口、NDJSON v2 协议、`src/contract.ts` 与 `src/desktop/` 供 macOS App 及未来多端/NSH TUI 复用）。
