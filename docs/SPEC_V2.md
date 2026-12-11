# Pipa v2 核心接口契约（精简版 Spec）

> **配套顶层架构**：[ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md)
>
> **编写原则**：只钉死跨边界的硬契约与不可妥协的不变量，把具体实现细节留给编码阶段。

---

## 1. 全端通信与同步契约（`@pipa/protocol`）

全端（NSH 编译的 Web / macOS / iOS / Android）统一通过 **HTTP JSON-RPC（读写命令） + 1 条 Hibernating WebSocket（单游标增量与实时流）** 与后端通信。

- **鉴权**：首次部署生成 `MASTER_SECRET`；客户端通过 Passkey 或 60 秒配对码换取按 `device_id` 签发的可吊销 JWT；`pipa-edge` 使用独立绑定能力白名单的 `edge_token`。
- **核心 RPC 端点（`POST /rpc`，写操作均带 `clientMutationId` 幂等）**：
  - `now.snapshot` — 直查 D1 一次返回 `{ headEventSeq, headBbSeq, gates, projects, dueSchedules }`（不唤醒休眠 DO）
  - `projects.create / send / concierge` — 建项目、0ms 直达项目主管（支持 `mode: normal | steer | interrupt`）、首页总控分诊
  - `bb.get / put / search / delta` — 读、CAS 写、混合检索、按 `sinceBbSeq` 单游标拉增量
  - `schedules.list / upsert / toggle / runNow` — 直查 D1 展示与管控所有项目定时日程
  - `gates.resolve` — 审批 L2 外部变更（**强校验 `payloadHash === db.payload_hash`**，恢复后直接执行已锁定参数，不经 LLM 二次转述）
  - `live.session` — 申请 WebRTC / noVNC 接管会话凭证（旁观 / L3 接管 / 示教录制）
- **WebSocket 核心帧（`GET /ws` 连 `UserHubDO`，无消息时休眠 0 费用）**：
  - Client → Server：`hello(lastEventSeq, lastBbSeq)`、`watch.focus(projectId, focusId?)`、`unwatch.focus`、`steer(projectId, focusId, text)`
  - Server → Client：`welcome`、`delta.events`、`delta.bb`、`gate.created / resolved`、`focus.stream(text | thinking | tool_start | tool_end | state)`（投影自 `pi-durable` `Conversation.watch()`）

---

## 2. 平台双栖与 `pi-durable` 防腐边界（`@pipa/platform` & `@pipa/runtime`）

### 2.1 平台六原语（业务层严禁直接 import `cloudflare:*` 或 `bun:*`）

| 原语 | 最小契约 | Cloudflare 实现 | 单机 Bun 实现 |
|---|---|---|---|
| `UnifiedDB` | `query / first / run / batch(原子事务)` | Cloudflare D1 | `bun:sqlite` (WAL) |
| `BlobStore` | `put / get / delete` | Cloudflare R2 | 本地目录 / S3 |
| `VectorIndex` | `upsert / query / deleteByIds` | Cloudflare Vectorize | `sqlite-vec` |
| `AlarmHost` | `setAlarm(epochMs) / deleteAlarm()` | DO Native Alarm | 30s 墙钟检查器 |
| `SandboxHost` | `runScript / execContainer / browserAction / openLiveSession` | Dynamic Workers + `ctx.container` | 本地 Docker |
| `Messaging` | `dispatchToTarget(target, event)` + `pushNotify(msg)` | DO RPC + APNs/FCM/WebPush | 进程内总线 + Webhook/本地通知 |

### 2.2 `pi-durable` 单点防腐接口

全仓仅 `packages/runtime/src/pi-adapter/` 允许引入 `@earendil-works/pi-*` 与 `agents/harness/pi`，对外暴露 5 个方法：
- `ensureFocus(spec)` · `enqueue(focusId, msg, mode?)` · `fork(sourceId, newSpec)` · `cancel(focusId, reason)` · `watch(focusId, onChunk)`

### 2.3 LLM 工具原语与物理护栏

- **~10 个正交原语**：
  - 黑板：`bb_read` / `bb_write(expected_rev?)` / `bb_search`
  - 派工：`spawn_focus` / `cancel_focus`（仅 Lead / Concierge；Worker 完工自动回推父 Focus）
  - 视图：`manage_project` / `manage_task`
  - 时间与联动：`schedule` / `watch_bb`
  - 触达与执行：`reply_human` / `notify(urgency: silent | normal | critical)` / `request_takeover` / 按需授予的 `sandbox_exec`、`browser`、`edge_exec`、`http_request`
- **三条物理护栏（代码层强制，模型无感）**：
  1. **Auto-Spill**：任意工具返回 `> 8KB` 自动存入 R2 + `bb://scratch/<hash>`，只回传首尾预览与 URI。
  2. **Action Gate + 凭证代理**：L2 外部写操作自动拦截落入 `action_gates`；密钥永不进 Prompt/沙箱，由出站代理按域名白名单动态注入 Header。
  3. **3 行时间帧头**：每次唤醒自动注入 `[NOW] 本地时间/星期/时区`、`[FOCUS] 身份与已用预算`、`[TRIGGER] 触发源（含日程 run=X/N, is_final）`。

---

## 3. 时间引擎与 DO Alarm 多路复用（`@pipa/core/schedules`）

以最小代码保证定时 **0 漂移、0 漏跑、0 重复、0 空载费用**：

1. **核心字段**：`kind: "at" | "every" | "cron" | "idle"`、`expr`（最小步长 `1m`）、`timezone`（IANA）、可选 `start_at` / `end_at` / `max_runs` / `script_uri`（可选 0-Token 预检脚本）、`wake_prompt`。
2. **网格锚定不漂移**：`every` 严格锚定 `start_at` 网格（如 `03:00, 04:00, ..., 10:00`），不因单次执行耗时而向后顺延；到达 `end_at` 或 `max_runs` 自动置 `completed`，且最后一次唤醒自动注入 `is_final=true`。
3. **单 DO Alarm 多路复用**：每个 DO 只有 1 个 Alarm 槽位。每次日程变更或触发后，查 D1 中 `target = self AND status = 'active'` 的最小 `next_fire_at` 调用 `setAlarm`；无待触发日程则 `deleteAlarm`。
4. **先推游标 + 幂等去重**：`onAlarm` 先计算并持久化下一次 `next_fire_at` 再发事件，事件键固定为 `sched:<id>:<scheduled_for_ts>` 防止崩溃重试重复触发；超时未跑按 2 小时宽限期补一次或跳过。
5. **典型走查（“今晚 3 点到明早 10 点每小时监控 BTC”）**：
   - `22:10` 建日程 → 武装 `03:00` Alarm → 休眠 0 费用；
   - `03:00–09:00` 整点唤醒写入黑板，常规波动静默不吵睡眠，极端暴跌调 `notify(critical)` 破窗强推；
   - `10:00` 第 8 次自动标 `is_final=true` 并置 `completed`，推送早安完整复盘。

---

## 4. 统一黑板 CAS 与 Obsidian `VaultSync`

- **原子提交（`bb_write`）**：单次 `D1.batch()` 原子递增 `bb_seq` → 校验 `WHERE uri=? AND rev=?`（冲突返回最新正文与 Diff）→ 写 `bb_revisions` 与 `[[WikiLink]]` 反向索引 → 写 `events('bb.written')`。随后异步索引 `Vectorize`，并由 `UserHubDO` 按 `subscriptions` 扇出唤醒跨项目订阅者与推送四端增量。
- **Obsidian 路径双射**：`bb://<path>` 1:1 映射为本地 Vault 相对路径（校验防 `..` 与符号链接逃逸），`bb://artifacts/*` 惰性同步到 `attachments/`，`bb://scratch/*` 默认不同步；Frontmatter 仅最小化维护 `_pipa_uri` / `_pipa_rev` / `tags`。
- **三方合并与批注唤醒**：本地 `.pipa-sync.sqlite` 记 `base_rev / base_hash / base_body`：单边修改直接快进拉推；双边并发先走行级 `diff3` 自动合并，重叠冲突则保留云端原文、本地另存 `<name>.conflict-<ts>.md` 并通知主管协助解决（零数据丢失）。本地新增含 `> [!pipa]` 的批注自动携带标记触发对应项目主管响应。

---

## 5. NSH 全端架构与 `pipa-edge` 隧道（`apps/app`）

- **一套 TSX + 一个 Rust `nshm` 扩展箱（`ext/pipa-core`）**：
  - 延续升级现有 [src/desktop/DESIGN.md](../src/desktop/DESIGN.md) 设计系统，编译产出 **Web / macOS / iOS / Android** 四端原生应用，按视口自动切换 Desktop 三栏与 Mobile 底部导航 + 语音条，聚焦五大视图：**Now / Projects / Schedules / Blackboard / Live**。
  - `ext/pipa-core` 仅向 TSX 暴露 4 组极简异步接口：**连接同步**（`connect / subscribeDelta`）、**离线读写**（`queryLocal / mutate` 本地 SQLite 缓存 + Outbox）、**实时流与接管**（`watchFocus / openLiveTakeover`）、**平台能力**（语音采集 / 桌面端内嵌 `pipa-edge` 与 `VaultSync` / 移动端推送审批与 Share Sheet）。
- **`pipa-edge` 反向隧道三条铁律**：
  1. Edge 主动出站 WSS 连入 `UserHubDO`，零公网端口暴露；
  2. 目录白名单（`allowedRoots` + `realpath` 防逃逸）与危险命令 `DENY` 强制在 **Edge 本地代码层** 校验，云端不可越权；
  3. 设备休眠断线时相关工具返回 `edge_offline` 优雅挂起，设备重新上线自动发 `edge.online` 唤醒续跑。

---

## Milestone 0 四条验收线（切 `feature/v2` 后首批落地）

1. **双栖 SQLite 统一黑板**：同一套 6 表 Drizzle 迁移在 `wrangler dev`（D1）与 `bun test`（`bun:sqlite`）跑通 CAS 并发、FTS5 与 `[[WikiLink]]`。
2. **`pi-durable` Focus 运行时**：跑通 `spawn_focus` 并行派工、8KB Auto-Spill、崩溃断点续跑、L2 Action Gate 带 `payload_hash` 拦截与放行。
3. **跨项目黑板联动**：项目 A 写入统一黑板 → `subscriptions` 匹配 → 自动唤醒项目 B 主管。
4. **定时活人感引擎**：模拟时钟完整跑通“今晚 3 点到明早 10 点每小时监控 BTC”——0 漂移、8 次准确触发、幂等防重、第 8 次自动 `completed` + `is_final=true`。
