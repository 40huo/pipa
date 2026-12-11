# Pipa v2 — Cloudflare Serverless 部署指南（5 分钟上线 24/7 边缘常驻）

> 最低仅需 Cloudflare Workers Paid（$5/月基础费起），D1 / DO SQLite / R2 / Email Workers / Hibernating WS 个人用量基本全部落在包含额度内。

## 1. 创建云端资源（D1 统一黑板 + R2 产物桶）

```bash
cd apps/cf-worker

# 创建用户级统一 SQLite 黑板数据库
bunx wrangler d1 create pipa-user-blackboard
# 将输出的 database_id 填入 apps/cf-worker/wrangler.toml

# 创建产物与 8KB Auto-Spill 对象桶
bunx wrangler r2 bucket create pipa-artifacts
```

## 2. 执行 6 表 SQLite 迁移

```bash
bunx wrangler d1 migrations apply pipa-user-blackboard --remote
```

## 3. 配置安全密钥与模型 API Key（永不进代码库与黑板）

```bash
# 设置客户端/Edge 鉴权主密钥（建议 32 字节随机串）
bunx wrangler secret put MASTER_SECRET

# 按需配置任意一家或多家模型密钥（或直接配 Cloudflare AI Gateway）
bunx wrangler secret put ANTHROPIC_API_KEY
# bunx wrangler secret put OPENAI_API_KEY
# bunx wrangler secret put DEEPSEEK_API_KEY
# bunx wrangler secret put GEMINI_API_KEY
# bunx wrangler secret put CLOUDFLARE_AI_GATEWAY_API_KEY

# 可选：Webhook / Telegram 验签密钥
# bunx wrangler secret put WEBHOOK_SECRET
# bunx wrangler secret put TELEGRAM_SECRET
```

## 4. 部署 Cloudflare Worker（含 UserHubDO / ProjectDO / Email Workers）

```bash
bunx wrangler deploy
```

部署完成后：
- **健康检查**：`GET https://<your-worker>.workers.dev/health`
- **全端 RPC & WS**：`POST /rpc`、`GET /ws`、`GET /edge/ws`（携带 `Authorization: Bearer <MASTER_SECRET>`）
- **专属代理邮箱（Pipa Mail）**：在 Cloudflare Dashboard → Email Routing 中将 `*@agent.yourdomain.com` 指向本 Worker；发送给 `tokyo-trip@agent.yourdomain.com` 会自动直达对应项目主管。

## 5. 启动全端原生前端（NSH + TSX 一套代码）

```bash
# macOS 原生 AppKit 窗口
bun run v2:app:dev

# 浏览器 Web 端
bun run v2:app:web

# 构建发布包
bun run v2:app:build
```
