# Pipa v2 架构蓝图：AI-Native、黑板与事件驱动的个人超级 Agent 操作系统

> **定位**：开源、Serverless 优先（Cloudflare 24/7 边缘常驻）兼单机自托管、全端原生同源的新一代个人超级 Agent 操作系统（Personal Super-Agent OS）
>
> **核心哲学**：**AI-Native 极简内核（代码只做物理边界与正交原语，一切判断、编排、记忆与工作流演化交给 LLM）**
>
> **核心公式**：**Project-First（项目为纲） × Unified User Blackboard（用户级全局共享黑板） × `pi-durable` Attention Focus（注意力纤维） × Event & Temporal Substrate（事件与时间主动唤醒） × NSH+TSX 全端原生一套代码**
>
> **开发分支约定**：`feature/v2`（当前阶段专注打磨架构与规格定稿，暂不动代码） · 2026-12
>
> **配套详细工程规格**：[SPEC_V2.md](./SPEC_V2.md)（通信协议、`pi-durable` 适配接口、DO Alarm 多路复用算法、`VaultSync` 三方合并、NSH `ext/pipa-core` 契约）

---

## 目录

- [0. 破立宣言：拥抱 AI-Native，拒绝把未来锁死在代码里](#0-破立宣言拥抱-ai-native拒绝把未来锁死在代码里)
- [1. 总体系统架构：极简物理底座 + 双栖 Serverless 拓扑](#1-总体系统架构极简物理底座--双栖-serverless-拓扑)
- [2. 领域模型：项目为纲，黑板统一，原语极简](#2-领域模型项目为纲黑板统一原语极简)
- [3. 核心引擎 I：基于 `pi-durable` 的注意力纤维运行时（Focus）](#3-核心引擎-i基于-pi-durable-的注意力纤维运行时focus)
- [4. 核心引擎 II：用户级统一黑板（Cloudflare D1 SQLite + R2 + Vectorize + Obsidian）](#4-核心引擎-ii用户级统一黑板cloudflare-d1-sqlite--r2--vectorize--obsidian)
- [5. 核心引擎 III：极简事件总线与跨项目黑板联动](#5-核心引擎-iii极简事件总线与跨项目黑板联动)
- [6. 核心引擎 IV：时间与主动唤醒引擎（赋予 Agent “活人感”的心脏）](#6-核心引擎-iv时间与主动唤醒引擎赋予-agent-活人感的心脏)
- [7. Personal Agent 全能能力：AI-Native 方式超越 Dots / Grok Bot / DSH](#7-personal-agent-全能能力ai-native-方式超越-dots--grok-bot--dsh)
- [8. 全端产品形态与架构：NSH + TSX 一套代码构建 Web / macOS / iOS / Android](#8-全端产品形态与架构nsh--tsx-一套代码构建-web--macos--ios--android)
- [9. 部署拓扑、安全物理边界与成本经济学](#9-部署拓扑安全物理边界与成本经济学)
- [10. 工程落地：极简 Monorepo 蓝图、旧资产清盘与里程碑](#10-工程落地极简-monorepo-蓝图旧资产清盘与里程碑)

---

## 0. 破立宣言：拥抱 AI-Native，拒绝把未来锁死在代码里

### 0.1 复盘旧版 pipa 与主流竞品的共同误区

旧版 `pipa` 滑向 Multica（AI Jira 看板），本质上和许多传统多 Agent 框架犯了同一个错：**用确定性软件工程的思路去“替 LLM 规划一切”**——在代码里写死静态角色岗位、复杂状态机、固定派工模式、硬编码上下文拼接启发式规则。

遵循 **The Bitter Lesson（苦涩的教训）**：前沿大模型的推理、规划、长上下文理解与自省能力每半年跃升一代，成本持续断崖式下降。**今天写在代码里的每一条复杂编排规则，明天都会变成束缚更强模型的牢笼。**

### 0.2 AI-Native 分界线：代码做什么 vs LLM 做什么

本架构以一把手术刀切出最薄、最稳、永不过时的代码内核：

| **代码只做“物理与底线”（极简、稳定、零语义理解）** | **LLM 全面接管“智能与编排”（随模型升级自动进化）** |
|---|---|
| **1. 黑板原子存储与检索**：CAS 乐观锁读写、FTS5/向量检索、R2 产物存取、单一游标同步（Obsidian & 四端） | **知识组织与记忆管理**：决定黑板目录/标签/`[[WikiLink]]` 结构、去重、提炼长期记忆、识别并裁决信息矛盾 |
| **2. 持久化运行与时间物理**：`pi-durable` 崩溃续跑、DO Alarm 多路复用器精确按时区/起止窗唤醒、Hibernating WS 保活 | **项目拆解、动态派工与主动节律**：Project Lead 自主拆任务、派 1..N 个 Worker、自主设立/调整/取消定时与监测，决定何时汇报、何时静默 |
| **3. 机械事件投递**：幂等去重、简单路径/标签订阅路由、防抖攒批投递给目标 DO | **事件分诊与噪声治理**：判断信号重要度、归属哪个项目或新建项目；高频监控由 LLM 自己写小脚本做 0-Token 预检 |
| **4. 物理上下文护栏**：超长原始输出按字节自动 Spill 到 R2（返回 URI 句柄），防止撑爆窗口 | **注意力自我调度**：通过 `bb_search` / `bb_read` 主动按需召回上下文，自主决定何时压缩总结 |
| **5. 不可绕过的安全物理边界**：凭证注入代理（密钥永不进 Prompt/沙箱）、外部不可逆动作强制过 Action Gate、预算/死循环硬熔断 | **技能沉淀与自愈（Teach a Task）**：阅读用户录屏轨迹直接写可复用技能与脚本，脚本失效时自行切浏览器兜底并修复 |

### 0.3 跨代对标矩阵

| 维度 | Multica | OpenAI Dots | Grok Bot | DeepSeek Super Agent | **Pipa v2（本架构）** |
|---|---|---|---|---|---|
| **核心隐喻** | Jira 看板 + 本地 CLI 派工 | 扁平云端数字分身 | 云桌面 + 拟人 Bot 团队 | 事件驱动工程 Harness | **AI-Native 个人项目制超级 OS** |
| **任务与协作** | Issue 看板 + 角色工单 | 扁平 Dot，缺项目治理 | Bot 间自然语言群聊 | 固定双层 Router/Worker | **Project（主管）→ 自由派发 Focus 簇，零固定工作流** |
| **Agent 本质** | 静态角色 + 独立运行器 | 闭源持久实例 | 1 Bot = 1 云 VM | 独立 Router/Worker | **`pi-durable` 注意力纤维（Focus）**：无岗位定义、休眠 0 开销 |
| **定时与活人感** | 弱（简单 Autopilot） | 有后台监控，不可透明编排 | 核心亮点（定时/持续跟进） | 偏工程触发 | **一等公民时间引擎：精确起止窗 `[start_at, end_at]`、固定刻度、静默/紧急分级、LLM 自主增删改** |
| **黑板与知识** | 团队数据库 | 闭源黑盒 | 闭源云桌面 | 单任务日志 | **用户级唯一共享黑板（D1 SQLite + R2）+ 跨项目联动 + Obsidian 双向同步** |
| **云端与端侧** | 仅本地 | 仅云端 | 仅云端 | 本地/容器 | **Cloudflare Serverless 24/7 常驻 + 本地 Edge Node 桥接** |
| **全端客户端** | Next.js + Electron | Web + 原生 App | Web + iOS | CLI / IM | **NSH + TSX 一套代码原生编译 Web / macOS / iOS / Android（+ Rust `nshm` 核心）** |

---

## 1. 总体系统架构：极简物理底座 + 双栖 Serverless 拓扑

整个后端没有繁复的微服务，只有**两类 Durable Object + 一座用户级统一 SQLite 黑板 + 按需沙箱**；整个前端只有**一套 NSH + TSX 原生多端代码库**：

> **Cloudflare SQLite 栈说明**：Cloudflare 生态中 Serverless SQLite 为 **D1**，Durable Object 内置嵌入式 SQLite 为 **DO SQLite**，对象存储为 **R2**。本架构使用 **D1 承载用户级唯一共享黑板与全局事实（含定时日程）**，**DO SQLite 仅承载 `pi-durable` 执行断点（`pi_*`）**，**R2 承载二进制产物与溢出大文件**，并保持 100% 标准 SQLite 方言兼容单机 `bun:sqlite`。

```mermaid
flowchart TB
    subgraph CLIENTS["全端与全渠道入口"]
        NSH["NSH + TSX 单一代码库 -> 原生编译: Web (HTML) / macOS (AppKit) / iOS (UIKit) / Android (Views)"]
        OMNI["Email Workers / IM / Webhook / 语音 / Share Sheet"]
    end

    subgraph CF_EDGE["Cloudflare Serverless 极简内核 (单机 Bun 模式 1:1 同构)"]
        GW["Ingress Worker (Hono + Auth + 幂等去重 + Queues)"]
        HUB["UserHubDO (Personal Concierge + 黑板订阅扇出 + Hibernating WS + 全局 Alarm + Edge 隧道)"]
        PROJ["ProjectDO x N (单项目主管 + 并行 Workers 的 pi-durable + 项目 Alarm 多路复用器)"]
    end

    subgraph BB["用户级唯一统一黑板与事实层 (所有项目与任务共享)"]
        D1[("Cloudflare D1 (纯 SQLite + FTS5: 仅 6 张核心表!)")]
        R2[("Cloudflare R2 (产物 / 截图 / 音频 / Spill 大文本)")]
        VEC[("Cloudflare Vectorize (全局语义向量索引)")]
    end

    subgraph MUSCLE["弹性执行肌肉与本地延伸"]
        AIGW["Cloudflare AI Gateway (多模型统一接入与缓存)"]
        SANDBOX["Cloudflare Containers (ctx.container) + Dynamic Workers"]
        EDGE["Local Edge Node (内嵌于 macOS NSH / 独立 CLI, 出站 mTLS 隧道)"]
        OB["单一本地 Obsidian Vault (单游标双向实时同步)"]
    end

    NSH <-->|"Rust nshm (HTTP + Hibernating WebSockets)"| GW
    OMNI --> GW
    GW <--> HUB & PROJ
    HUB <-->|"跨项目事件投递"| PROJ

    HUB <-->|"统一黑板与日程读写 (CAS)"| D1
    PROJ <-->|"统一黑板与日程读写 (CAS)"| D1
    HUB & PROJ <--> R2 & VEC
    HUB & PROJ --> AIGW

    PROJ --> SANDBOX
    HUB & PROJ -->|"代理本地工具"| EDGE
    EDGE <-->|"VaultSync (单一 bb_seq 游标)"| OB
    NSH <-.->|"L3 Live Takeover (WebRTC/noVNC)"| SANDBOX
```

### 双栖平台适配层（零云厂商锁死，仅 6 个原语）

| 平台原语 | Cloudflare Serverless 实现（主力推荐） | 单机自托管 Bun 实现 |
|---|---|---|
| **`UnifiedDB`** | **Cloudflare D1**（纯 SQLite + FTS5） | 单个本地 **`pipa.sqlite`**（`bun:sqlite` WAL） |
| **`FocusSQLite`** | **`UserHubDO` / `ProjectDO` 内置 SQLite**（仅存 `pi_*`） | 同库 `pipa.sqlite` 或 `runtime.sqlite` |
| **`BlobStore`** | **Cloudflare R2** | 本地目录 / S3 兼容存储 |
| **`VectorIndex`** | **Cloudflare Vectorize** | `sqlite-vec` 本地扩展 |
| **`DurableHost`** | **Agents SDK `PiHarness` + DO Alarm 多路复用器 + Hibernating WS** | **`@earendil-works/pi-durable` + Bun WS + 墙钟调度器** |
| **`SandboxHost`** | **Cloudflare Containers (`ctx.container`) + Dynamic Workers** | 本地 Docker / Podman 容器池 |

---

## 2. 领域模型：项目为纲，黑板统一，原语极简

### 2.1 三大核心概念

1. **Unified User Blackboard（用户级统一黑板）**：
   - 用户所有知识、记忆、项目宪章、任务笔记、技能脚本、产物引用全部存于**同一块黑板**，绝不按项目做存储隔离。
   - 知识通过 Markdown 正文、自由标签、`[[WikiLink]]` 双向链接自然生长；任何项目、任何任务开局即可全局检索和复用过往一切沉淀。
2. **Project（项目 — 组织与问责的第一层）**：
   - 每个项目对应一个轻量 **`ProjectDO`**，拥有**唯一一个持久的 Project Lead（项目主管 Focus）**直接对人汇报。
   - 内置常青项目 `personal-ops`，承接 OpenAI Dots / Grok Bot 风格的日常杂务、临时盯盘（如"今晚 3 点到明早 10 点每小时监控 BTC"）、账单与邮件跟进。
   - 顶层 **`UserHubDO`（Personal Concierge）** 只做未归属收件箱分诊、跨项目协调与每日聚合简报；人在项目内对话直达 `ProjectDO`，不绕经 Concierge。
3. **Focus（注意力纤维 — 运行时唯一 Agent 抽象）**：
   - 没有静态 `roles/*.md`，没有硬编码工作流引擎，也不按 Agent 拆进程。
   - **Concierge、Project Lead、Worker 在底层全是同一个原语：`Focus`**（`ProjectDO` 内 `pi-durable` 的轻量持久 Conversation 槽位）。主管需要并行调研、独立视角验收或分叉探索时，直接调用 `spawn_focus` / `fork_focus`，协作形态由 LLM 自然涌现。

### 2.2 暴露给 LLM 的极简正交工具原语（~10 个原语，全能可组合）

| 分组 | 原语工具 | 谁可用 | 作用（代码只做机械执行，不做语义判断） |
|---|---|---|---|
| **黑板** | `bb_read(uri, range?)` / `bb_write(uri, body, tags?, expected_rev?)` / `bb_search(query)` | 全部 Focus | 读写搜索用户级统一黑板；`bb_write` 走 CAS 原子提交并广播事件 |
| **派工** | `spawn_focus(objective, mount_uris?, tools?, model_hint?)` / `cancel_focus(id)` | Concierge / Project Lead | 同 DO 内派生轻量并行 Worker（或 `fork_focus` 分叉试验），完工结果自动回推父 Focus |
| **项目与任务** | `manage_project(...)` / `manage_task(id?, title, status, doc_uri?)` | Concierge / Project Lead | 维护极简项目/任务目录与脉冲摘要（详细正文写在黑板） |
| **时间与订阅** | `schedule(action, spec)` / `watch_bb(pattern, reason)` | Concierge / Project Lead | 增删改查一等公民定时日程（`at / every / cron / idle` + `start_at / end_at` + 时区），或订阅黑板变更实现跨项目联动 |
| **人机触达** | `reply_human(text)` / `notify(title, body, urgency)` / `request_takeover(sandbox_id, reason)` | Lead / Concierge（Worker 禁止直联人） | 对话回复、分级主动推送（`silent / normal / critical` 穿透免打扰）、发起 L3 实时接管 |
| **执行肌肉** | `sandbox_exec(cmd)` / `browser(action)` / `edge_exec(node, cmd)` / `http_request(...)` | 按需授予（JIT 最小集） | 操控云端容器/浏览器/本地 Edge/外部 API；命中 L2 规则时代码自动拦截转 Action Gate |

---

## 3. 核心引擎 I：基于 `pi-durable` 的注意力纤维运行时（Focus）

### 3.1 为什么 `@earendil-works/pi-durable` 是 AI-Native 最佳底座

- **天然契合无进程 Focus**：状态全部持久化在 DO 内置 SQLite（`pi_*` 表），休眠 0 CPU / 0 内存，崩溃或驱逐后从断点无缝续跑。
- **Serverless 原生原语全配齐**：内部定时器对接 **DO Alarms**；多端实时围观、运行中 **Steer（纠偏）**、**Fork（分支探索）** 原生对接 **Hibernating WebSockets + `Conversation.watch()`**。
- **单点防腐层**：全仓仅 `packages/runtime/src/pi-adapter/` 允许直接 `import` `@earendil-works/pi-*` 与 `agents/harness/pi`，隔离 pre-1.0 API 迭代风险；所有知识资产均在外部 D1 黑板，`pi_*` 表可随时安全丢弃或重置。

### 3.2 极简 `FocusSpec` 与物理上下文护栏

```typescript
// packages/protocol/src/focus.ts
export interface FocusSpec {
  id: string;                      // 对应 pi-durable conversationId
  kind: "concierge" | "project_lead" | "worker";
  projectId?: string;
  parentFocusId?: string;

  objective: string;               // 主管写给 Worker 的清晰自然语言指令
  mountUris: string[];             // 初始挂载进首帧上下文的黑板 URI（如项目宪章、任务文档）
  allowedTools: string[];          // 最小工具白名单（减少 Schema 噪音 + 物理最小权限）
  readonlyPrefixes?: string[];     // 不可写保护前缀（如 ["bb://profile/policies.yaml"]）
  modelHint?: "fast" | "strong";   // 极简算力提示，默认用系统默认强模型
  maxCostUsd: number;              // 唯一硬成本防失控红线
}
```

- **代码只做两件物理护栏**：
  1. **稳定前缀 + 精确时间头**：每次 Turn 渲染自动在前缀稳定注入系统指令、最小工具集与 `mountUris`（最大化 Prompt Cache 命中率），并在动态唤醒头注入**用户当前本地墙钟时间与 IANA 时区**（确保 LLM 对时间有绝对准确的感知）；
  2. **纯字节阈值 Auto-Spill + 原生 Compaction**：单次工具输出超 8KB 自动写入 R2 并挂入 `bb://scratch/<hash>`（只返回首尾预览 + URI）；长会话接近上限由 `pi-durable` 触发 Compaction，让模型自己将记忆浓缩进黑板。

---

## 4. 核心引擎 II：用户级统一黑板（Cloudflare D1 SQLite + R2 + Vectorize + Obsidian）

### 4.1 开放、有机的单一知识宇宙

- **不设物理项目围墙，也不写死命名空间枚举**。所有内容统一以 `bb://<path>` 寻址，推荐惯例（写入 Prompt 引导而非代码强锁）：`bb://profile/*`、`bb://memory/*`、`bb://knowledge/*`、`bb://plans/<project-slug>.md`、`bb://skills/<skill-slug>.md`、`bb://artifacts/*`、`bb://scratch/*`。
- **双链自动提取**：`bb_write` 时仅用极简正则提取正文 `[[target]]` 更新反向链接表 `bb_backlinks`，供图谱展示与 Obsidian 双向同步——不硬编码语义关系类型，矛盾识别与知识演化全交 LLM。

### 4.2 极简 6 张核心 SQLite 表（Cloudflare D1 / 单机 `pipa.sqlite` 100% 共用）

纯标准 SQLite + FTS5 方言，一份 Drizzle 迁移全环境通用：

```sql
-- ============================================================
-- 用户级统一 SQLite 数据库（Cloudflare D1 或 单机 pipa.sqlite）
-- ============================================================

-- 1. 统一黑板条目（知识、记忆、宪章、任务正文、技能、产物索引的唯一真相）
CREATE TABLE bb_entries (
  uri           TEXT PRIMARY KEY,              -- e.g. 'bb://knowledge/btc-watch-2026-12-12.md'
  title         TEXT NOT NULL,
  body          TEXT NOT NULL,                 -- Markdown 正文 或 R2 产物引用 JSON
  tags          TEXT NOT NULL DEFAULT '[]',    -- JSON 标签数组
  rev           INTEGER NOT NULL DEFAULT 1,    -- CAS 乐观锁：WHERE uri=? AND rev=?
  bb_seq        INTEGER NOT NULL,              -- 全局单调递增游标，驱动 Obsidian & 全端增量同步
  content_hash  TEXT NOT NULL,                 -- SHA-256，支持 Obsidian 三方合并
  updated_by    TEXT NOT NULL,                 -- 'human' | 'obsidian' | 'focus:<id>'
  updated_at    INTEGER NOT NULL               -- Unix epoch ms
);

CREATE INDEX idx_bb_seq ON bb_entries(bb_seq);
CREATE INDEX idx_bb_updated ON bb_entries(updated_at DESC);

CREATE VIRTUAL TABLE bb_fts USING fts5(
  uri UNINDEXED, title, body, tags,
  content='bb_entries', content_rowid='rowid', tokenize='unicode61'
);

CREATE TABLE bb_revisions (
  uri           TEXT NOT NULL REFERENCES bb_entries(uri) ON DELETE CASCADE,
  rev           INTEGER NOT NULL,
  body          TEXT NOT NULL,
  updated_by    TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (uri, rev)
);

CREATE TABLE bb_backlinks (
  from_uri      TEXT NOT NULL,
  to_uri        TEXT NOT NULL,
  PRIMARY KEY (from_uri, to_uri)
);

-- 2. 项目索引（极简导航与脉冲，详细宪章写在黑板）
CREATE TABLE projects (
  id            TEXT PRIMARY KEY,
  slug          TEXT NOT NULL UNIQUE,
  title         TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active', -- 'active' | 'paused' | 'archived'
  charter_uri   TEXT NOT NULL,
  pulse_text    TEXT NOT NULL DEFAULT '',       -- 主管最新 2 行人话进展（Now 页秒开）
  updated_at    INTEGER NOT NULL
);

-- 3. 任务索引（极简 4 态视图，复杂依赖与验收逻辑交由主管 LLM）
CREATE TABLE tasks (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES projects(id),
  title         TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'open',   -- 'open' | 'running' | 'waiting' | 'done'
  doc_uri       TEXT NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE INDEX idx_tasks_project ON tasks(project_id, status);

-- 4. 一等公民：定时日程与主动唤醒表（赋予 Agent “活人感”的核心）
CREATE TABLE schedules (
  id              TEXT PRIMARY KEY,
  target          TEXT NOT NULL,                -- 'hub' 或 'project:<id>'
  task_id         TEXT REFERENCES tasks(id),    -- 可选关联任务（任务置 done 时自动停用）
  title           TEXT NOT NULL,                -- 人类可读说明，如 "每小时监控 BTC 走势"
  kind            TEXT NOT NULL,                -- 'at' | 'every' | 'cron' | 'idle'
  expr            TEXT NOT NULL,                -- ISO时间 / '1h' / '0 * * * *' / '30m'
  timezone        TEXT NOT NULL,                -- IANA 时区，如 'Asia/Shanghai'
  start_at        INTEGER,                      -- 可选绝对起始时刻 (epoch ms)，如今晚 03:00
  end_at          INTEGER,                      -- 可选绝对截止时刻 (epoch ms)，如明早 10:00
  active_window   TEXT,                         -- 可选每日允许窗口，如 '08:00-23:00'
  max_runs        INTEGER,                      -- 可选最大执行次数
  runs_count      INTEGER NOT NULL DEFAULT 0,
  next_fire_at    INTEGER,                      -- 下一次精确计划触发时刻 (epoch ms)，核心索引字段
  last_fired_at   INTEGER,
  misfire_policy  TEXT NOT NULL DEFAULT 'fire_once_late', -- 'skip' | 'fire_once_late'
  grace_sec       INTEGER NOT NULL DEFAULT 7200,-- 补跑宽限期（默认 2 小时）
  script_uri      TEXT,                         -- 可选 0-Token Dynamic Worker 预检脚本 URI
  wake_prompt     TEXT NOT NULL,                -- 到点唤醒 LLM 的清晰指令
  status          TEXT NOT NULL DEFAULT 'active', -- 'active' | 'paused' | 'completed' | 'cancelled'
  created_by      TEXT NOT NULL,                -- 'human' | 'focus:<id>'
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE INDEX idx_schedules_due ON schedules(target, status, next_fire_at);

-- 5. 不可绕过的安全门控（L2 外部变更审批 / L3 实时浏览器接管）
CREATE TABLE action_gates (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL,
  focus_id      TEXT NOT NULL,
  kind          TEXT NOT NULL,                  -- 'approve' (L2) | 'takeover' (L3)
  title         TEXT NOT NULL,
  preview       TEXT NOT NULL,
  payload_json  TEXT NOT NULL,
  payload_hash  TEXT NOT NULL,                  -- SHA-256 防篡改校验
  status        TEXT NOT NULL DEFAULT 'pending',-- 'pending' | 'approved' | 'rejected' | 'expired'
  resolution    TEXT,
  created_at    INTEGER NOT NULL,
  resolved_at   INTEGER
);

CREATE INDEX idx_gates_pending ON action_gates(status, created_at DESC);

-- 6. 全局事件日志 + 黑板订阅表（事件驱动与跨项目联动的全部机械基础设施）
CREATE TABLE events (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  id              TEXT NOT NULL UNIQUE,
  type            TEXT NOT NULL,                -- 'human.msg' | 'bb.written' | 'external.in' | 'schedule.fired' | 'focus.done' | 'gate.resolved'
  target          TEXT,
  idempotency_key TEXT UNIQUE,                  -- 定时触发用 'sched:<id>:<scheduled_for_ts>' 严防重复！
  payload         TEXT NOT NULL,
  created_at      INTEGER NOT NULL
);

CREATE TABLE subscriptions (
  id              TEXT PRIMARY KEY,
  target          TEXT NOT NULL,                -- 'project:<id>' 或 'hub'
  pattern         TEXT NOT NULL,                -- URI 前缀 或 'tag:<name>'
  reason          TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL
);
```

### 4.3 单一游标 Obsidian 双向实时同步（`VaultSync`）

整座黑板只有一条单调递增的 `bb_seq` 游标；桌面端内置的 `pipa-edge` 通过 WebSocket 增量拉取变更，1:1 投影为**一个干净的本地 Obsidian Vault**。在 Obsidian 任意笔记里编辑或写批注，基于 `content_hash` 三方合并写回 D1 并自动发出 `bb.written` 事件唤醒对应项目主管。

---

## 5. 核心引擎 III：极简事件总线与跨项目黑板联动

事件层只做 **4 件纯机械的事**，不做任何内容理解：

```mermaid
flowchart LR
    IN["任意事件源 (人类消息 / Email Workers / IM / Webhook / Schedule 触发 / 黑板写入 / Worker 完工)"] --> LOG["写入全局 events 表 + 幂等去重 (idempotency_key)"]
    LOG --> ROUTE{"极简机械路由 (0 语义逻辑)"}

    ROUTE -->|"明确指定项目 (项目聊天 / 项目日程 / 子 Worker 完工)"| COAL["目标 ProjectDO 防抖合并器 (人类 0ms 直通, 后台 3~15s 攒批)"]
    ROUTE -->|"黑板写入 (bb.written)"| SUB["查 subscriptions 精确匹配前缀/标签 -> 扇出通知所有订阅的 ProjectDO"]
    ROUTE -->|"未归属外部输入 (新邮件 / 语音 / Webhook)"| HUB["投递给 UserHubDO (Concierge LLM 自行判断去留与归属)"]

    SUB --> COAL
    COAL --> WAKE["唤醒对应 pi-durable Focus 执行 Turn"]
    HUB --> WAKE
```

- **跨项目自发联动**：项目 A 的 Worker 更新 `bb://knowledge/flight-nh962.md` → `bb.written` 匹配 `subscriptions` → 瞬间唤醒订阅了该前缀或 `tag:travel` 的项目 B 主管，零硬编码、零 Agent 群聊。
- **仅保留 2 条运行硬保护**：后台密集事件 3~15 秒防抖攒批（防重复唤醒）；单 Focus 遇死循环或触及 `maxCostUsd` 预算上限由代码强制截断上报主管。

---

## 6. 核心引擎 IV：时间与主动唤醒引擎（赋予 Agent “活人感”的心脏）

> **为什么定时是一等公民？** 没有主动时间感的 Agent 只是被动应答器；有了精确可靠、支持自然起止边界、可自我生长与销毁的定时引擎，Agent 才能在你熟睡、开会、出差时像一个真正有责任心的真人搭档一样准点盯盘、适时沉默、异常破窗提醒、收官完整复盘。

### 6.1 典型场景全链路拆解：“今晚 3 点开始到明早 10 点，每小时监控 BTC 走势并汇报”

```mermaid
sequenceDiagram
    autonumber
    participant U as 人类 (22:10 语音/打字)
    participant LEAD as Project Lead Focus (LLM)
    participant D1 as D1 schedules + 黑板
    participant MUX as ProjectDO Alarm 多路复用器
    participant PUSH as 全端通知 (APNs/FCM/AppKit)

    U->>LEAD: "今晚3点开始到明早10点，每小时监控btc走势并汇报"
    Note over LEAD: 帧头自带当前时间 2026-12-11 22:10 Asia/Shanghai
    LEAD->>D1: schedule(create, { kind: "every", expr: "1h", start_at: "2026-12-12T03:00+08:00", end_at: "2026-12-12T10:00+08:00", tz: "Asia/Shanghai", wake_prompt: "..." })
    D1-->>MUX: 计算 next_fire_at = 03:00，武装 DO Alarm (休眠 0 费用)
    LEAD-->>U: "收到，已排好明晨 03:00–10:00 共 8 次整点监控。夜间正常波动静默记黑板不吵你，若单小时异动超 5% 会强推叫醒你，10:00 给你完整复盘。"

    Note over MUX: —— 次日 03:00, 04:00, ..., 09:00 准点唤醒 (第 1~7 次) ——
    MUX->>D1: 幂等写入 events ('sched:btc:2026-12-12T03:00') + 预计算下次 04:00 并重武装 Alarm
    MUX->>LEAD: 唤醒消息附带 [时间: 03:00 | 第 1/8 次 | 截止 10:00]
    LEAD->>D1: 抓取 BTC 行情/成交量/爆仓数据 -> 追加写入 bb://knowledge/btc-watch-2026-12-12.md + 更新脉冲
    alt 单小时暴跌 7% (LLM 判定异常!)
        LEAD->>PUSH: notify(urgency: "critical", "BTC 04:00 急跌 7.2% 跌破 $XX,XXX")
    else 常规波动
        Note over LEAD: 夜间静默落盘，不打扰人类睡眠
    end

    Note over MUX: —— 次日 10:00 准点唤醒 (第 8/8 次) ——
    MUX->>D1: 计算下次 11:00 > end_at(10:00) -> 自动置 status = 'completed'!
    MUX->>LEAD: 唤醒消息附带 [时间: 10:00 | 第 8/8 次 · 本日程最后一次]
    LEAD->>D1: 汇总 03:00–10:00 全程走势与关键拐点写入黑板
    LEAD->>PUSH: notify(urgency: "normal", "早安！昨晚 03:00–10:00 BTC 夜间监控已收官，附全程复盘")
```

### 6.2 时间物理引擎的五大硬核设计（AI-Native + Serverless 零遗漏）

1. **五种原生调度形态（代码精确算时刻，LLM 只传清晰语义参数）**：
   - **`at`（精确一次性）**：如“30 分钟后”、“明早 9 点检查对方是否回邮件”——触发后自动置 `completed`。
   - **`every`（固定步长 + 绝对起止窗 `[start_at, end_at]` + 可选 `max_runs`）**：步长锚定在 `start_at` 的精确网格刻度上（`03:00, 04:00, ..., 10:00`），**绝不因单次执行耗时而向后漂移**；越过 `end_at` 自动归档终结。
   - **`cron`（5 段标准 Cron + IANA 时区 + 可选 `[start_at, end_at]` + 可选每日 `active_window`）**：正确处理夏令时（DST）缺失/重复时刻，支撑工作日晨报、月度账单核对等。
   - **`idle`（闲时节律）**：用户与 Worker 均空闲超指定时长且在允许窗口内触发，用于夜间自主整理黑板记忆、补全双链、反思优化。
   - **可选 `script_uri`（高频监控 0-Token 预检钩子）**：面对每 1~5 分钟高频盯盘/盯票价场景，LLM 可选挂一段 Dynamic Worker 短脚本先拉数据做条件判断；未达阈值直接静默写黑板数据点（0 Token），命中阈值或到整点汇报时刻才唤醒 LLM！
2. **Cloudflare DO Alarm 多路复用器（Alarm Multiplexer）**：
   - Cloudflare 每个 Durable Object 同一时刻仅持有一个原生 Alarm 槽位。
   - 每个 `ProjectDO` / `UserHubDO` 封装一个极简的 `AlarmMultiplexer`（<150 行代码）：每当 `schedules` 变更或触发完毕，查询 D1 中 `target = self AND status = 'active'` 的最小 `next_fire_at`，调用 `ctx.storage.setAlarm(minNextFireAt)`。
   - 同一 DO 内即便挂着 50 个不同周期的日程，依然精准有序触发，休眠期 **0 CPU、0 费用**。（单机 Bun 模式共用同一张 `schedules` 表，由 30 秒墙钟检查器驱动，逻辑 100% 一致）。
3. **两段幂等防重发 + 错峰宽限补跑**：
   - 触发前先以 `idempotency_key = 'sched:<id>:<scheduled_for_ts>'` 写入 `events` 表，天然防止 DO 重试或网络抖动导致重复推送。
   - 若因服务中断错过触发，按 `misfire_policy` 在 `grace_sec`（默认 2 小时）内决定补跑一次（并明确告知 LLM“本次迟到 X 分钟”）或跳过至下一刻度。
4. **“活人感”上下文自动注入**：
   - 每次定时唤醒自动携带结构化元信息：`当前本地时间/星期/时区`、`runs_count`、`is_final_run`、`start_at / end_at`、`是否迟到`。LLM 无需猜，自然做出符合当下时间社交礼仪的决策（半夜静默写记录、突发行情破窗强推、最后一次做完整收官总结）。
5. **动态自管理的日程闭环 + 人类全端透明掌控**：
   - LLM 可自主创建、延后、暂停或提前取消日程（例如设定了“48 小时后催回邮件”，对方 2 小时后回复了，事件唤醒主管后主管自动 `schedule(cancel)` 取消多余提醒）。
   - 因为所有日程都在统一 D1 `schedules` 表中，四端 App 的「定时日程」视图可随时 1 秒总览、一键暂停/编辑/立即试跑，绝不黑盒失控。

---

## 7. Personal Agent 全能能力：AI-Native 方式超越 Dots / Grok Bot / DSH

### 7.1 全渠道接入（对标并超越 OpenAI Dotmail & Grok Bot）

所有外部渠道只是极薄的事件适配器，归一化为 `external.in` 投入事件流（大附件存 R2）：
- **专属智能邮箱（Pipa Mail）**：**Cloudflare Email Workers**（零自建 SMTP）+ Resend/Postmark 发信。`inbox@agent.you.com` 进总控，`<project-slug>@agent.you.com` 直达项目主管。
- **IM 双向桥接**：Telegram / Slack / 飞书 / 钉钉 / WhatsApp Webhook → Ingress Worker。
- **实时语音与系统分享**：四端按住语音（流式 STT / 多模态语音 API）、macOS 全局速记浮窗、iOS Share Sheet / Android Intent 一键抛入黑板。
- **任意 Webhooks**：GitHub、Linear、日历、Stripe、RSS、行情告警统一接入 `/hooks/:source`（经 Cloudflare Queues 削峰防丢）。

### 7.2 AI-Native 的 "Teach a Task"（零重型编译器框架）

1. **录制只是机械存轨迹**：用户在云端浏览器 Live 视图点「开始示教」亲自操作一遍，仅机械记录操作序列（URL、点击目标、输入、网络 API、关键截图）写入 `bb://scratch/demo-<id>.md`。
2. **总结与编码全交给 LLM**：唤醒普通 Focus，由 LLM 提炼为可复用技能写入 `bb://skills/<name>.md`（能用简短脚本/API 稳定复现的顺手附上脚本）。
3. **运行与自愈自然闭环**：未来任意项目调用该技能先跑脚本；若目标网站改版报错，LLM 看到报错与页面截图后自然切浏览器干完活，并顺手用 `bb_write` 更新技能脚本。

### 7.3 弹性执行肌肉（Cloudflare Containers + Dynamic Workers + Local `pipa-edge`）

- **Dynamic Workers**：微隔离毫秒级执行（比容器快 ~100x），跑 LLM 随手写的定时预检脚本、数据清洗与 API 聚合。
- **Cloudflare Containers（`ctx.container`）**：~648ms 冷启动 + Filesystem Snapshots 快照恢复，按需提供完整 Linux Shell、Git 与 Headless Chromium（支持 WebRTC/noVNC L3 Live Takeover），闲置自动冻结 Scale-to-Zero。（单机自托管模式自动对接本地 Docker/Podman）。
- **Local Edge Node（`pipa-edge`）**：内嵌在 macOS 客户端（或独立跑在 Linux/NAS），通过出站 mTLS/Tailscale WebSocket 连入 `UserHubDO`（零公网暴露），安全代理本地白名单代码库、Xcode/Docker、AppleScript 与**单一本地 Obsidian Vault 双向同步**。

---

## 8. 全端产品形态与架构：NSH + TSX 一套代码构建 Web / macOS / iOS / Android

### 8.1 为什么 NSH + TSX 是本项目的绝佳全端底座？

彻底告别"Web 写一套 React + macOS 套一层 Tauri/Electron + 手机再写一套 React Native"的三套代码割裂地狱，直接拥抱 **NSH（Native Shell）+ TSX + Rust `nshm`** 单一全端代码库：

1. **真·一套 TSX 代码，四端原生渲染**（非 WebView 套壳，高性能低内存）：
   - **macOS**：原生 **AppKit**（原生隐藏标题栏、Menu Bar 状态栏常驻脉冲、`panel`/`popup` 全局速记浮窗、`obsidian://` 协议直开）
   - **iOS**：原生 **UIKit**（60/120fps 原生列表、手势审批、触感反馈）
   - **Android**：原生 **Android Views**
   - **Web**：原生 **HTML**（直接部署 Cloudflare Pages，浏览器打开即用）
   - *(附带红利：未来需要时还可免费延伸至 Windows Win32/Direct2D、Linux GTK 4 甚至 TUI)*
2. **Rust `nshm` 原生扩展层一石四鸟**：
   - 将仓库现有的 `ext/pipa-native` 升级为全端统一的 **`ext/pipa-core`（Rust `nshm` crate）**，由 Rust 承担跨端重活并自动生成 TSX 强类型绑定：
     - **Cloudflare Hibernating WS + HTTP Delta Sync 引擎**（单一 `seq` 游标离线缓存 + 本地 SQLite 持久化 + E2EE 密钥管理）
     - **平台条件编译能力**：macOS/Desktop 编译自动内嵌 **`pipa-edge`（本地文件/命令代理 + Obsidian `VaultSync`）**与全局快捷键；iOS/Android 编译桥接 **APNs/FCM 通知栏一键审批、系统 Share Sheet、原生语音采集**；全端桥接 **WebRTC Live Takeover 实时视图**。
3. **直接复用并进化现有设计资产**：
   - 仓库内已打磨成熟的 `src/desktop/DESIGN.md`、`theme.json`（石墨暗色 `#16191f` + 纸白亮色 `#f6f6f9` + 克制柑橘强调色 `#c4ec6a`）、`finishes.json`、`src/ui/` 语义组件库与原生弹簧动效体系（`motion.move / control / settle`）**直接晋升为全端统一设计系统**！
4. **超越时代的杀手锏：AI 动态原生 UI（`.nshpkg` / GenUI 演进位）**：
   - NSH 原生支持沙箱化的动态 TSX 模块加载（Ed25519 签名 + 内存与调用时间限制）。这意味着未来 Project Lead 汇报“BTC 夜间 8 小时走势”或“3 套机酒方案对比”时，不仅能发 Markdown，还能下发结构化原生交互卡片，在 macOS / iOS / Android / Web 上以**原生控件流畅渲染**！

### 8.2 全端共享架构图

```mermaid
flowchart TB
    subgraph CLOUD["Cloudflare Edge (或单机 Bun Daemon)"]
        API["Typed HTTP JSON-RPC (直查 D1 秒开 Now / 日程 / 黑板)"]
        HWS["Hibernating WebSockets (UserHubDO 单游标增量 + ProjectDO 实时流)"]
        RTC["WebRTC / noVNC 信令"]
        PUSH["APNs (iOS/macOS) + FCM (Android) + WebPush"]
    end

    subgraph NSH_APP["apps/app — 单一 NSH + TSX + Rust nshm 代码库"]
        CORE["Rust nshm 核心 (ext/pipa-core): Delta Sync / 本地离线 SQLite / Auth / WebRTC / 条件编译 pipa-edge & 移动原生扩展"]
        DS["统一设计系统 (src/ui/ + theme.json + finishes.json + 原生弹簧动效)"]
        VIEWS["响应式 TSX 视图层 (Solid-style Signals: Desktop 宽屏分栏 / Mobile 单栏手势自适应)"]
    end

    subgraph TARGETS["nsh build 一键产出四端原生应用"]
        T_WEB["Web (HTML -> Cloudflare Pages)"]
        T_MAC["macOS (AppKit + MenuBar + 内嵌 pipa-edge)"]
        T_IOS["iOS (UIKit + APNs 通知栏审批 + Share Sheet)"]
        T_AND["Android (Native Views + FCM 审批 + Share Intent)"]
    end

    API & HWS <--> CORE
    RTC -.-> CORE
    PUSH -.-> CORE
    CORE -->|"自动生成 TS 强类型绑定"| VIEWS
    DS --> VIEWS
    VIEWS --> T_WEB & T_MAC & T_IOS & T_AND
```

### 8.3 五大极简核心视图（服务人类注意力，杀死 Jira 看板）

同一套 TSX 界面按视口宽度与输入方式自动适配 **Desktop（左侧栏 + 主视图 + 可折叠右侧 X 光面板 + 快捷键优先）** 与 **Mobile（底部 Tab + 手势滑动审批 + 拇指区语音速记条）**：

1. **Now（默认首页）**：顶部 **Action Gates 审批卡**（滑动/通知栏一键批复）；中部 **Project Pulse 项目脉冲**（每项目 2 行主管近况 + 活跃呼吸灯 + 快捷回复）；底部常驻 **Omni-Capture 语音/图文速记条**。
2. **Projects（项目指挥舱）**：与 **Project Lead 的纯净直连对话**；可折叠 X 光面板随时透视项目宪章、任务清单、活跃 Worker 实时流（`Conversation.watch()` 驱动，支持随时围观与运行中 Steer）。
3. **Schedules（定时与脉冲 — 活人感控制中心）**：按时间轴清晰展示所有活跃定时/监测（如“明晨 03:00–10:00 每小时监控 BTC · 剩余 8 次”）、历史执行记录与静默/强推策略，一键暂停、改起止时间或立即试跑。
4. **Blackboard（个人全局黑板）**：沉浸式浏览、全文/语义搜索、批注、双链图谱与产物画廊；在 macOS 上支持一键 `obsidian://` 直跳本地 Obsidian。
5. **Live（实时沙箱与示教台）**：低延迟 WebRTC/noVNC 窗口，一键切换「旁观 / L3 接管过 2FA / Teach a Task 录屏示教」。

---

## 9. 部署拓扑、安全物理边界与成本经济学

### 9.1 三种部署模式（同一份代码全兼容）

| 部署模式 | 适用场景 | 拓扑结构 | 基础设施月成本（不含 LLM） |
|---|---|---|---|
| **Mode A · Cloudflare Serverless（主力首选）** | 90% 个人用户、移动优先、零运维 | Workers + **D1（统一黑板与日程）** + `UserHubDO` + `ProjectDO` + R2 + Vectorize + Queues + Email Workers + Containers + Pages（托管 NSH Web） | **$5/月 Workers Paid 基础费起**（绝大多数个人读写落在包含额度内，容器按秒计费） |
| **Mode B · Cloudflare + 本地 Mac 混合（极客旗舰）** | 重度开发者、Obsidian & 本地仓库用户 | Mode A 负责 24/7 云端常驻与移动端 + macOS NSH App 内嵌 `pipa-edge` 经 mTLS/Tailscale 打通本地代码与单一 Obsidian Vault | **$5/月 + 已有设备** |
| **Mode C · 100% 单机自托管** | 极致隐私 / 纯内网 | `docker-compose.yml`：Bun Daemon（`pi-durable` + 单个 `pipa.sqlite` WAL + `sqlite-vec`）+ 本地 Docker 沙箱 + Caddy | **$0（已有机器）或 $5–$15/月 VPS** |

### 9.2 三条不可绕过的安全物理底线（全部锁死在代码层）

1. **凭证物理零暴露（Credential Injecting Proxy）**：所有 API Key、OAuth Token、Cookie 经信封加密存在独立 Secrets 存储，永不进入黑板、Prompt 或容器环境变量；外发受保护请求由代理按域名白名单动态注入 Header。
2. **极简分级 Action Gate（L2 确认 / L3 接管）**：L0 只读与 L1 隔离沙箱内起草全自动放行；凡触及外部不可逆副作用（发对外邮件/消息、Git Push/PR、修改外部日程、消费支付）由工具层强制拦截生成带 `payload_hash` 的 `action_gates` 记录，人类在四端任意界面或推送通知栏一键批准后才执行精确参数。
3. **只读保护前缀 + 硬预算熔断**：个人核心策略文件（`bb://profile/policies.yaml`）代码层强制仅人类可写；单 Focus 触及 `maxCostUsd` 或死循环阈值由运行时硬中止。

---

## 10. 工程落地：极简 Monorepo 蓝图、旧资产清盘与里程碑

### 10.1 现有 `pipa` 资产清盘表（切至 `feature/v2` 分支后执行）

| 现有模块 | 处置方案 | 说明 |
|---|---|---|
| `@earendil-works/pi-ai` | **保留升级** | 多供应商统一模型接口层，对接 Cloudflare AI Gateway |
| `@earendil-works/pi-coding-agent` / `pi-tui` | **替换为 `@earendil-works/pi-durable` + `agents`** | 转向云端持久化 Durable Harness |
| `src/host.ts` 的单点隔离纪律 | **保留思想，重写为 `packages/runtime/src/pi-adapter/`** | 唯一允许引入 `pi-*` 的防腐边界 |
| `src/desktop/`（NSH 设计系统、`theme.json`、`finishes.json`、`src/ui/`、`ext/pipa-native`） | **重点保留并升格为 `apps/app/` 全端统一底座！** | 剥离旧本地 Unix socket 逻辑，接入新云端 Sync/WS Rust 内核并扩展 Web / iOS / Android 响应式布局 |
| `src/clock.ts` / `src/scheduler.ts`（时区、墙钟与起止窗计算精华） | **抽取复用** | 提炼为纯函数时间计算库，同时驱动 DO Alarm 多路复用器与单机 Bun 墙钟 |
| `src/audit.ts` / `src/guard.ts` | **抽取精华复用** | 日志脱敏矩阵与危险命令纵深 DENY 规则 |
| `src/kernel.ts` / `src/roles.ts` / `src/vault.ts` / `src/state.ts` / `src/outbox.ts` / `src/tui/` / `web/` | **废弃退役** | 全面收敛至 6 表统一黑板 + `pi-durable` Focus + NSH 全端单一前端 |

### 10.2 极简 Monorepo 结构

```text
pipa/   (branch: feature/v2)
├── packages/
│   ├── protocol/          # 零依赖：FocusSpec、ScheduleSpec、Event、ActionGate、WS/RPC 强类型契约
│   ├── platform/          # 6 原语双栖适配：Cloudflare (D1/DO/R2/Vectorize/Containers) & Bun (bun:sqlite/Docker)
│   ├── core/              # 极简内核：统一黑板 (6张SQLite表 + FTS5 + CAS + VaultSync)、机械事件路由、时间引擎 (Alarm Mux + 时区起止窗)、Action Gate、Credential Proxy
│   ├── runtime/           # pi-durable 防腐适配层 + ~10 个正交工具原语 + Auto-Spill + 预算熔断
│   └── connectors/        # 薄事件适配器：Email Workers、Telegram/Slack/飞书/钉钉、Webhook、Voice
│
├── apps/
│   ├── cf-worker/         # Cloudflare Serverless 主入口 (Workers + UserHubDO + ProjectDO + D1 + R2)
│   ├── bun-daemon/        # 单机自托管 Bun 入口（复用完全相同的 packages）
│   ├── edge/              # 独立 CLI 版 Local Edge Node（Linux/NAS 无界面桥接）
│   └── app/               # 唯一全端前端：NSH + TSX + ext/pipa-core (Rust nshm)
│       ├── nsh.json       # 一键构建 targets: web | macos | ios | android
│       ├── src/ui/        # 延续并进化的全端统一语义组件库与设计 Token
│       ├── src/views/     # Now / Projects / Schedules / Blackboard / Live (桌面/移动响应式)
│       └── ext/pipa-core/ # Rust nshm: Delta Sync / 本地 SQLite 缓存 / WebRTC / 桌面内嵌 pipa-edge / 移动推送与分享桥接
│
└── deploy/
    ├── cloudflare/        # wrangler.toml + D1 迁移脚本 + Cloudflare Pages (NSH Web)
    └── docker/            # 单机自托管 docker-compose.yml
```

### 10.3 分阶段里程碑（切 `feature/v2` 后按阶段推进）

#### Milestone 0：AI-Native 内核 + 统一黑板 + 时间引擎闭环（第 1–2 周）
- **交付物**：`protocol`、`platform`（D1 + `bun:sqlite` 双实现）、`core`（6 张 SQLite 表 + FTS5 + CAS + 订阅路由 + 时间引擎与 DO Alarm 多路复用器 + Action Gate）、`runtime`（`pi-durable` + 10 个正交原语 + Auto-Spill）。
- **验收标准**：
  - `wrangler dev` 与 `bun test` 双环境全绿。
  - 跑通两大标志性闭环：
    1. **跨项目黑板联动**：项目 A 主管自主派生多 Worker 写统一黑板 → 订阅相关标签的项目 B 主管自动被唤醒响应；
    2. **定时活人感验证**：自然语言输入 *"今晚 3 点开始到明早 10 点，每小时监控 BTC 走势并汇报"* → 精准落盘 `schedules`（`start_at`/`end_at`/时区/步长刻度）→ 模拟时钟走完 8 次触发、第 8 次自动置 `completed` 并输出全程复盘，中途强杀重启零漏跑、零重复。

#### Milestone 1：Cloudflare Serverless 上线 + 弹性沙箱 + NSH Web & macOS 双端首发（第 3–5 周）
- **交付物**：`apps/cf-worker` 部署上线、`ctx.container` + Dynamic Workers + WebRTC 接管、`apps/app`（基于现有 `src/desktop` 演进为 NSH + TSX + Rust `ext/pipa-core`），率先打通 **Web + macOS** 双目标编译（含 Now / Projects / Schedules / Blackboard / Live 五大视图）。
- **验收标准**：
  - Cloudflare 生产环境 7×24 稳定运行，空载费用接近 $0；Web 与 macOS 原生 App 实时同步，完整跑通建项目 → 后台定时监控 → 云端沙箱执行 → L2 Action Gate 审批 → L3 浏览器实时接管。

#### Milestone 2：全渠道接入 + Obsidian 双向同步 + macOS 内嵌 Edge（第 6–8 周）
- **交付物**：`connectors`（Cloudflare Email Workers 专属邮箱 + IM 桥接 + Webhook）、macOS NSH App 内嵌 `pipa-edge`（mTLS 隧道 + 本地白名单代码库代理 + 单游标 `VaultSync` Obsidian 双向同步 + Menu Bar 脉冲 + 全局速记浮窗）。
- **验收标准**：
  - 转发邮件到专属地址自动入统一黑板并唤醒相关项目；本地 Obsidian 任意笔记批注 3 秒内触发云端项目主管响应；云端主管可安全操控本机 Mac 代码库跑测试。

#### Milestone 3：NSH 同一套 TSX 登陆 iOS & Android（第 9–11 周）
- **交付物**：为 `apps/app` 补齐移动端响应式适配与 `ext/pipa-core` 移动原生扩展（APNs / FCM 锁屏通知栏直接审批 Action Gate、系统 Share Sheet / Share Intent 转发、按住语音速记、手机端 WebRTC 接管云端浏览器），构建 iOS（UIKit）与 Android（Native Views）安装包。
- **验收标准**：
  - 脱离电脑通勤全链路：手机语音设定夜间 BTC 监控或新建项目 → 异常行情强推醒目提醒 → 锁屏通知栏 1 秒审批 L2 操作 → 手机一键接管云端浏览器过 2FA 交回自动跑完。

#### Milestone 4：示教录屏（Teach a Task）与 AI 动态原生卡片（第 12–13 周）
- **交付物**：云端浏览器操作轨迹轻量录制器（落盘 `bb://scratch/`，由普通 Focus 总结为 `bb://skills/` 可复用技能与脚本，报错自然自愈）、闲时黑板记忆整理定时脉冲、探索基于 NSH 沙箱模块的 AI 原生动态汇报卡片。
- **验收标准**：
  - 示教一次跨站复杂操作沉淀为全项目共享 Skill，目标页面改版后 LLM 自动兜底完成并自愈脚本；系统持续 24/7 自主运行，日均人类仅需 5 分钟高价值决策。

---

## 附录：Pipa v2 五条宪法

1. **AI-Native 第一原则：代码只做物理，智能全归模型**。任何“模型现在或下一代就能判断的事”，绝不写死成硬编码规则、状态机或工作流引擎。
2. **存储全局统一，注意力按需聚焦**。用户拥有一块唯一的全局黑板，知识跨项目自由复利；Focus 的拆分只为聚焦注意力与隔离噪声，绝不为模仿人类岗位。
3. **时间是一等公民，活人感来自精准节律与克制触达**。精确可靠的起止窗定时、静默与紧急分级推送、LLM 自主增删日程，让 Agent 真正“活”在你的时间线里。
4. **安全底线物理锁死**。密钥永不进黑板/Prompt/沙箱，不可逆外部副作用必经带签名哈希的 Action Gate，预算上限硬熔断。
5. **一套全端原生代码，极致人类注意力 ROI**。以 NSH + TSX 统一 Web / macOS / iOS / Android 原生体验，让你每天花 5 分钟做高价值拍板，撬动一支 24/7 在线的个人超级项目团队。
