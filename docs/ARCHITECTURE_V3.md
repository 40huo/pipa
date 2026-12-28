# PiPa v3 架构设计文档（收敛版）

> 版本：`3.0.0-alpha.0` | 状态：落地实施中 | 目标运行环境：个人常驻单机 VPS（Bun + 单文件 SQLite WAL）

## 1. 产品定位与做减法边界

PiPa v3 是面向个人常驻 VPS 的 **Document-First、Attention-First 个人 AI 管家**。核心形态为「单机 Bun 常驻服务 + 极简 3 页类 Notion 文档工作台 + IM Webhook 推送」，确保 Bot 每次执行强制留档，自动沉淀为可划词审阅、可锁版、可跨年溯源的周期汇报与长期知识资产。

### 第一原则：模型做判断，代码守底线

留档防漏、版本锁死、权限只读、写操作幂等去重、事务级 Outbox 投递、并发审批互斥、未知回执停发（自动重发 0 次）全部由代码与 SQLite 事务硬性保证，不依赖 Prompt 自觉。

### 明确裁剪的历史包袱

- 删除 `src/cf-worker/`、`deploy/cloudflare/` 与 `@pipa/platform/cloudflare`、`@pipa/runtime/cloudflare`（停止 Cloudflare Workers / D1 / DO 双栖维护）
- 删除 `src/app/`（停止 Pure Go 桌面端维护，收敛到单机托管的轻量 3 页 Web SPA，同时兼容桌面与移动端浏览器）
- 删除 `src/edge/` 与 `src/core/src/vault-sync.ts`（停止强绑定的 Obsidian 双向同步与隧道复杂性，改用一键 Markdown + JSON 完整数据主权导出包）

---

## 2. 综合吸收的产品设计实践

| 来源 | 吸收的核心机制 | 代码落点 |
|---|---|---|
| **MiniMax Bunny** | 项目活简报（区分已确认决定 / 讨论建议 / 待拍板，**人手改段落优先**）、两步交付验收（0-Token 规则查漏 + 模型语义复核）、重复纠错升格为长期口径规则、摘要保留原文反查路径 | `src/core/src/workspace.ts`、`src/core/src/reports.ts`、`src/core/src/review-rules.ts` |
| **Apache Maka** | 先落盘再派发（业务提交 + `outbox` 同事务落盘）、三段式外部回执（`session_status / model_status / delivery_status` 分离，未知结果 `unknown_halt` 自动重发 **0 次**，允许迟到回执收敛）、多 IM 触达通道（飞书/钉钉/Telegram/Webhook） | `src/core/src/outbox.ts`、`src/core/src/receipts.ts`、`src/connectors/src/im-push.ts` |
| **Multica** | 文档级划词锚定评论（`anchor_quote` + 审阅线程）与不可变版本历史（`sha256`）/回滚、`done` 永远归人拍板、API 层物理禁止 Agent 删除历史档案与任务记录、按 `run_id` 全量留档对账 | `src/core/src/blackboard.ts`、`src/core/src/doc-comments.ts`、`src/core/src/task-runs.ts` |
| **PiPa 现有资产** | 网格锚定无漂移时间引擎（`AlarmMultiplexer`）、跨项目黑板订阅联动（含因果链防环）、`payloadHash` 防篡改 Action Gate、`pi-durable` 持久会话运行时 | `src/core/src/schedules.ts`、`src/core/src/gates.ts`、`src/runtime/` |

---

## 3. 核心领域模型与 8 组 SQLite 表（单文件 WAL）

统一层级：**`Global` → `Project` → `Task` → `TaskRun`**（保留内置常青项目 `personal-ops` 兜底日常杂务）。

```mermaid
flowchart TD
    G["Global（全局知识、模板、全局口径 review_rules）"] --> P["Project（charter 活简报 + goal_revision）"]
    P --> T["Task（业务事项，done 仅归人类）"]
    T --> TR["TaskRun（L1 不可变全量留档：done/failed/cancelled/retried）"]
    TR -->|"0-Token 查漏 + 按 task_id 去重 + 按 outcome_at 归期"| R1["下级周期汇报（如双周包，人工审阅锁版）"]
    R1 -->|"物理限定仅消费 status=approved 的 rev+sha256 快照"| R2["上级周期汇报（如季报 → 年报）"]
```

### 8 组核心表结构

1. **`projects`**
   - 一级容器：`id`, `slug`, `title`, `status`, `charter_uri`（`bb://projects/<slug>/charter.md`）, `pulse_text`, `goal_revision`（目标变更单调递增）, `updated_at`。
   - 活简报手改优先：人类编辑过的段落（带锁定标记或被人工修改的标题段落）在 Bot 自动更新简报时自动保留，绝不被 Bot 覆盖。
2. **`tasks` & `task_runs`**
   - `tasks`：`id`, `project_id`, `title`, `status`（`open | running | waiting | in_review | done | cancelled`）, `doc_uri`, `request_text`, `outcome_at`, `created_at`, `updated_at`。
   - `task_runs`：`id`（`run_id`）, `task_id`, `project_id`, `focus_id`, `status`（`running | done | failed | cancelled | retried`）, `request_text`, `artifact_uris_json`, `evidence_refs_json`, `summary`, `outcome_at`, `started_at`, `ended_at`, `usage_json`。
   - **不变量**：
     - Agent 不可将 `task.status` 置为 `done`（最高只能推进至 `in_review`），`done` 永远归人拍板。
     - API 与服务层物理禁止 Agent 删除 `tasks`、`task_runs`、`bb_entries`、`bb_revisions`、`doc_comments`、`reports`。
     - 同一 `task_id` 取消重跑记录 2 条 `task_runs`，成果汇总按 `task_id` 去重仅计 1 次，并严格按 `outcome_at`（实际发生日）归入对应汇报周期。
3. **`bb_entries`（docs）、`bb_revisions`（doc_revisions）、`doc_comments`、`bb_fts`、`bb_backlinks`**
   - 纯 Markdown + 乐观锁 `rev` + `content_hash`（SHA-256）+ 不可变历史快照 `bb_revisions(uri, rev, body, content_hash, message, updated_by, created_at)`。
   - `doc_comments`：正文划词锚定评论（`uri`, `doc_rev`, `anchor_quote`, `anchor_context`, `body`, `author`, `status: open | resolved`, `parent_id`），支持退稿修订流。
   - 中文检索：采用 **FTS5 + LIKE 混合召回**，按 URI 去重合并排序，彻底消除 `unicode61` 下中文连续子串漏召回。
4. **`report_cadences` & `reports`**
   - `report_cadences`：用户可配置的级联汇报周期引擎，支持 `interval_days`（间隔天数 + 起始锚点日）、`calendar`（自然月/季/半年/年含自定义财年起月）、`cron`；支持 `project_scope`（`all` 或指定 `project_ids[]`）、`source_policy`（`raw_tasks` 或 `upstream_cadence`）、`template_doc_uri`、`review_policy`。
   - 首次启动自动预置默认链：**`双周包(14天) → 季报 → 年报`**，用户可在工作台随时增改。
   - `reports`：每期实例状态（`draft | in_review | approved`）、锁定快照指纹（`approved_rev`, `approved_sha256`）、`source_run_ids_json`、`source_report_refs_json`、`audit_gaps_json`（0-Token 漏档清单）、`semantic_review_json`（模型语义复核结果）。
   - **锁版物理约束**：`upstream_cadence` 周期在汇总时，SQL 层强制只读取 `status = 'approved'` 的下级报告，并从 `bb_revisions(doc_uri, approved_rev)` 校验 `content_hash === approved_sha256` 取定稿快照。
5. **`review_rules`**
   - `scope = "global" | "project:<id>"` 两级口径与偏好库（`proposed | active | rejected`）。
   - 单次纠偏仅修改当前草稿；同类纠偏重复出现（>= 2 次）或人工显式提议后生成 `proposed` 提议卡展示于 Now 页面，经人批准后转为 `active`，并强制注入后续报告生成与项目主管系统提示词。
6. **`schedules`、`outbox`、`client_mutations`**
   - `schedules`：网格锚定日程，冷启动由 `PipaLocalOrchestrator` 自动发现并武装所有活跃日程，无需人工打开项目。
   - `outbox`：事务级持久化待投递队列（`idempotency_key` 唯一约束），`schedules.onAlarm()` 与 `blackboard.write()` 订阅扇出与业务数据同事务提交，进程崩溃重启后由 `drainOutbox()` 自动补送。
   - `client_mutations`：所有写 RPC 持久化幂等表；同 `clientMutationId` 同参重放返回原始结果，同键改参返回 `IDEMPOTENCY_CONFLICT`。
7. **`action_gates` & `execution_receipts`**
   - `action_gates`：锁定 `goal_revision + payload_hash + snapshot_hash`；并发审批使用单事务条件 `INSERT INTO events ... SELECT ... WHERE EXISTS(...)` + `UPDATE ... WHERE status='pending'`，保证仅产生 1 条 `gate.resolved`、仅执行 1 次。
   - `execution_receipts`：三段式外部回执（`session_status` / `model_status` / `delivery_status`）；Executor 二次核验并原子领权（`UNIQUE(gate_id)`），超时/未知异常标 `unknown_halt`（自动重发 **0 次**），支持迟到权威回执收敛（`reconcileLateReceipt`）。
8. **`subscriptions`（+ `im_channels` / `llm_providers`）**
   - 跨项目文档订阅，出站扇出携带 `causalChain` 防止多项目环路死循环。
   - `im_channels` 保存飞书/钉钉/Telegram/Webhook 推送通道配置，`llm_providers` 保存加密后的模型配置。

---

## 4. 3 页 Document-First Web 工作台与数据主权

单机 Bun 服务统一托管静态前端产物（`web-dist/`）、JSON-RPC（`/rpc`）、数据导出（`/api/export`）、WebSocket 实时流（`/ws`）与入站 Webhook（`/hooks/*`）：

1. **今日待决（Now）**：待审周期汇报、待拍板 Action Gate、重复纠偏口径提议卡、漏档告警与 `unknown_halt` 待核实回执。
2. **知识与档案库（Docs，默认主视图）**：左侧目录树（全局知识与口径 / 按 Project 分组的简报·共享资料·任务明细 / 按 `report_cadences` 动态分组的周期汇报 + 中文全文与子串检索）；中间 TipTap 块编辑（底层纯 Markdown）+ 划词锚定评论；右侧来源 `task_runs` 证据、版本历史与 Diff、一键「确认锁版 / 退回修订 / 0-Token 核对」。
3. **项目与自动化（Projects & Automation）**：Project 列表与按需呼出对话抽屉、项目级定时日程、汇报周期配置面板、LLM/IM 通道配置与一键 Markdown + JSON 数据主权导出包。

---

## 5. 本地安全与运维边界

- 默认仅监听 `127.0.0.1:7421`，所有 `/rpc`、`/api/*`、`/ws` 均走常量时间 Bearer Token 校验（配置 `PIPA_MASTER_SECRET` 后生效）；静态产物严格校验真实路径防目录穿越与符号链接逃逸。
- 一键导出 `/api/export` 输出包含所有文档 Markdown、不可变版本历史、划词评论、项目、任务、`task_runs`、汇报周期与口径规则的完整 JSON + Markdown 归档包，零平台锁定。
