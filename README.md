# PiPa v3.2

> 面向个人与独立开发者的**开源、自托管个人 AI 管家**（24x7 常驻 VPS 控制面 + 可插拔 `pi-durable` / ACP Runtime + 可选远端 `pipa runner` 节点）。

PiPa 用 **1 个全局总管家（Concierge）** 承接 Web 与飞书 / 钉钉 / Telegram 日常对话，按需派发用户自定义幕僚团角色（Roles + Skills + MCP），并用代码硬约束守住底线：

- **模型做判断，代码守底线**：防删历史档案、禁止 Agent 标 `done`（最高 `in_review`）、项目活简报人手改段落优先、Worker 派生深度恒为 1、写操作幂等、事务级 Outbox 补送、并发互斥 `ActionGate` 与未知回执 0 重发。
- **Document-First + 级联锁版汇报**：全量执行强制留档 `task_runs`、划词锚定审阅、SHA-256 不可变版本历史、可配置级联周期（默认 `双周包 → 季报 → 年报`）、0-Token 漏档核对、两级口径库与一键全量 Markdown + JSON 数据主权导出。
- **刻意做减法**：单进程 Bun + 单文件 SQLite WAL 唯一真相源，不引入多租户/RBAC、Squad 互 @ 编排或重型 DAG 工作流。

---

## 三种部署拓扑

| 拓扑 | 说明 |
|---|---|
| **纯 VPS 常驻（推荐）** | 一台 VPS 跑 `pipa-server`（Docker Compose 或 `systemd`），通过 Caddy / Nginx / Tailscale / Cloudflare Tunnel 接入 HTTPS 与 IM 回调。 |
| **VPS 中枢 + 远端 `pipa runner`** | 管家与定时任务 24x7 跑在 VPS；本机 Mac / 工作站按需跑轻量 `pipa runner`，通过**单向出站 WSS** 接入并承接本地代码库、ACP CLI 或私有 MCP 任务（无需公网端口，不接触主密钥与 SQLite）。 |
| **本机单机一体** | 单台电脑直接运行 `pipa-server`，内置 `pi-durable` 零外部依赖开箱即用。 |

---

## 快速上手

### 方式一：本地源码启动

需要 Bun `>= 1.3.0`（推荐与 CI 一致的版本）：

```bash
bun install --frozen-lockfile
bun run build:web
PIPA_MASTER_SECRET="$(openssl rand -hex 32)" bun run start
```

打开 `http://127.0.0.1:7421`，首次进入会弹出 3 步引导流：
1. **连接模型**（OpenAI 兼容 / Anthropic / Google Gemini，API Key 经 `PIPA_MASTER_SECRET` AES-GCM 加密存入 SQLite）
2. **确认内置幕僚团角色**（`concierge` / `researcher` / `writer` / `monitor`）
3. **打开总管家（`⌘J`）发起第一条对话**

### 方式二：Docker Compose（VPS 推荐）

```bash
cp deploy/docker/.env.example deploy/docker/.env
# 编辑 deploy/docker/.env 填入强随机 PIPA_MASTER_SECRET（以及可选的 PIPA_DOMAIN / IM 验签密钥）

# 仅绑定本机回环（配合 Nginx / Tailscale / Cloudflare Tunnel）
docker compose -f deploy/docker/docker-compose.yml up -d --build

# 或一键启动 Caddy 自动 HTTPS
docker compose -f deploy/docker/docker-compose.yml --profile caddy up -d --build
```

完整指南（Nginx 反代、Tailscale Serve、Cloudflare Tunnel、`systemd` 守护单元、远端 `pipa runner` 配对）见 **[docs/DEPLOY_VPS.md](docs/DEPLOY_VPS.md)**。

---

## 运维命令

| 能力 | 命令 / 端点 |
|---|---|
| **健康探针** | `GET /healthz`（返回 DB / Scheduler / Outbox / 在线节点汇总；停机排水态返回 `503`） |
| **优雅停机** | 向进程发送 `SIGTERM`（停接新写单 → 等在途回复与执行 → SQLite WAL `TRUNCATE` 刷盘 → 安全退出） |
| **在线热备** | `bun run backup -- --db <pipa.sqlite> --out <dir>`（`VACUUM INTO` 零停机快照 + 自动 `PRAGMA integrity_check`，与 `pipa runner` CLI 严格隔离） |
| **定时轮转脚本** | `deploy/scripts/backup.sh`（配套 `deploy/systemd/pipa-backup.timer` 每日热备） |
| **远端节点配对** | `bun run pipa runner token` → 控制面登记 `tokenHash` → `bun run pipa runner ./runner.yaml` |
| **数据主权导出** | `GET /api/export`（支持 `.tar.gz` 纯 Markdown 文档树 + JSON 账本，或 `?format=json`，不含任何密钥） |

---

## 无密钥开源角色 / Skill 包规范

PiPa 支持通过 Studio 或 RPC（`agents.export` / `agents.import`）导入导出可分享的**纯声明式、零密钥**角色与技能包（`{ roleYaml?, skills: string[] }`）。

### `role.yaml` 示例

```yaml
slug: release-reviewer
name: 发布审查员
kind: worker
description: 核对上线检查清单并输出风险摘要
systemPrompt: |
  逐条核验变更范围、回滚方案与观测指标，结论与待确认项写入任务交付文档。
runtimeId: pi-durable
thinkingLevel: medium
builtinTools:
  - bb_read
  - bb_write
  - bb_search
policy:
  maxRunMinutes: 20
  maxCostUsd: 2
```

### `SKILL.md` 示例

```markdown
---
slug: release-checklist
name: 上线检查清单规范
description: 在发布评审时按需加载标准核对项
injectMode: on_demand
---

1. 确认数据库迁移幂等可回滚。
2. 确认健康探针 `/healthz` 与告警阈值已就绪。
3. 明确灰度比例与回退触发条件。
```

**开源脱敏红线**：
- 导出包采用严格字段白名单，**自动排除** MCP 连接参数、环境变量、请求头、密钥、`sourceUri`、本机 `allowedWorkdirs` 与机器级授权（`allowShell` / `allowExternalActions`）。
- 自由文本若包含常见凭证格式（如 `Bearer ...` / `sk-...` 等），打包与导入均会被拒绝。
- 导入的角色默认置为**停用（`enabled: false`）**，由人在本机重新审查授权后再启用；任何重复 `slug` 将原子回滚整包。

---

## 安全边界说明

- 绑定本机 Git 仓库后，项目主管可以只读查阅代码。Worker 的项目命令需要 macOS `sandbox-exec` 或 Linux `bwrap`（`bubblewrap` 包且系统允许创建隔离命名空间）。缺少可用后端时，文件工具仍按授权工作，项目命令会拒绝执行。
- 工作台原样保留 Agent Trace、工具回显、外溢全文、收件箱内容和监听 URL。请限制工作台、数据库和备份的访问权限，分享排障信息前检查其中的令牌和凭证。
- **必须开启 `PIPA_MASTER_SECRET`** 后方可保存 MCP 凭证、启用 ACP / 远端节点或触发 `roles.run` / `tasks.rerun`；所有反向代理配置须保留 `/ws`、`/ws/runner` 转发且**禁止记录** `Authorization` 与 `X-Pipa-Node` 请求头。
- 外部 ACP CLI、stdio MCP 服务与远端 `pipa runner` 属于人显式信任的执行器，白名单与最小环境变量不提供 OS 级强沙箱隔离，请使用低权限账号运行。

---

## 开发与测试

```bash
bun run check        # 后端 + 前端 TypeScript 严格类型检查
bun run build:web    # 构建 Web 工作台产物至 web-dist/
bun run test         # 运行全部离线自动化回归测试（临时目录/内存 DB + 假模型/假 ACP/回环节点）
```

## 文档导航

- [docs/ARCHITECTURE_V3.md](docs/ARCHITECTURE_V3.md) — PiPa v3.2 产品定位、领域模型与架构设计基线
- [ARCHITECTURE.md](ARCHITECTURE.md) — 当前各阶段实现细节、RPC/WS 契约与安全边界
- [docs/DEPLOY_VPS.md](docs/DEPLOY_VPS.md) — VPS 部署、HTTPS 反代、Tailscale / Tunnel、热备与 Runner 配对指南
- [CHANGELOG.md](CHANGELOG.md) — 变更历史
- [AGENTS.md](AGENTS.md) — 仓库硬约束与工程惯例
