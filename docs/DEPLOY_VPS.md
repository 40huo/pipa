# PiPa v3.2 VPS 24x7 部署与运维指南

本文覆盖四种推荐部署方式：**Docker Compose + Caddy**、**Nginx HTTPS 反代**、**Tailscale / Cloudflare Tunnel 零公网端口接入**、以及 **`systemd` 原生守护 + SQLite WAL 在线热备**。

## 1. 安全前提（必读）

- 暴露到任何非回环网络前，**必须设置强随机 `PIPA_MASTER_SECRET`**（建议 `openssl rand -hex 32`）。
- 反向代理必须保留 WebSocket Upgrade 请求头以支持 **`/ws`**（人类实时流）和 **`/ws/runner`**（远端执行节点隧道），同时转发 **`/hooks/*`**（飞书 / 钉钉 / Telegram / 通用 Webhook）与 **`/healthz`**。
- 反向代理日志**严禁记录** `Authorization`、`X-Pipa-Node`、`X-Telegram-Bot-Api-Secret-Token` 与 URL 中的 `token` 查询参数。
- `pipa.env` 与 `runner.yaml` 均需设为 `chmod 600`；远端 `pipa runner` 节点**不需要且禁止**下发 `PIPA_MASTER_SECRET`。

---

### 数据目录与重复启动

每个 `PIPA_DATA_DIR` 只能运行一个守护进程。请使用支持目录 `flock` 的本地文件系统（Linux 或 macOS）。同目录启动第二个实例时，即使换端口也会失败。按报错中的 PID 和端口核对原进程，需要重启时先让它优雅退出。并行实例使用独立目录和端口。

`.pipa-daemon.lock` 记录 `pid`、`port` 和 `startedAt`（Unix 毫秒）。强制终止后留下的记录会在下次成功加锁时覆盖，无需手动删除。在线热备仍可正常执行。

### 研发工作树

本机研发需要 Git 和可访问的项目仓库。使用代码工具的新工作树默认存放在 `<PIPA_DATA_DIR>-worktrees`，与 SQLite 和密钥目录分开。Compose 使用独立卷 `pipa_v3_worktrees`，systemd 默认创建 `/var/lib/pipa-worktrees`。自定义数据目录或项目 `worktreeRoot` 时，需相应调整持久卷或可写目录。SQLite 热备不包含未提交的代码。

请为容器挂载实际需要的仓库并确认镜像中可执行 Git。创建工作树还需要对该仓库的 Git 元数据目录有写权限，使用 systemd 时按项目配置 `ReadWritePaths`。保持控制面数据目录与仓库分离。

## 2. Docker Compose 部署（推荐）

### 仅本机回环（配合宿主机 Nginx / Tailscale / Tunnel）

```bash
cp deploy/docker/.env.example deploy/docker/.env
# 编辑 deploy/docker/.env 填入 PIPA_MASTER_SECRET
docker compose -f deploy/docker/docker-compose.yml up -d --build
```

### 一键附带 Caddy 自动 HTTPS

```bash
# 在 deploy/docker/.env 中填好 PIPA_DOMAIN 与 PIPA_MASTER_SECRET
docker compose -f deploy/docker/docker-compose.yml --profile caddy up -d --build
```

验证健康探针：

```bash
curl -fsS http://127.0.0.1:7421/healthz | jq .
```

返回字段包含 `db`（WAL 状态）、`scheduler`（活跃日程数与下次触发时间）、`outbox`（`pending`/`failed` 计数）与 `nodes`（`online`/`offline`/`revoked` 汇总，绝不含令牌或路径）。停机排水期间 `/healthz` 返回 HTTP `503` 且 `status: "draining"`，`/rpc` 停止接收新写操作。

---

## 3. Nginx HTTPS 反代

将 `deploy/nginx/pipa.conf` 复制到 `/etc/nginx/sites-enabled/pipa.conf`，替换域名与证书路径后重载：

```bash
sudo nginx -t && sudo systemctl reload nginx
```

模板已为 `/ws` 与 `/ws/runner` 显式配置：
- `proxy_http_version 1.1` + `Upgrade` / `Connection`
- `proxy_set_header Authorization $http_authorization;` 与 `X-Pipa-Node $http_x_pipa_node;`
- `access_log off;` 防止节点令牌泄露
- `proxy_read_timeout 3600s;` 保持长连接

---

## 4. 零公网端口接入（Tailscale / Cloudflare Tunnel）

### 方案 A：Tailscale Serve（最简私网 HTTPS）

在 VPS 上确保 `pipa-server` 仅监听 `127.0.0.1:7421`，执行：

```bash
tailscale serve --bg --https=443 http://127.0.0.1:7421
```

随后可在任意接入同一 Tailnet 的设备通过 `https://<hostname>.<tailnet>.ts.net` 访问 Web 工作台，远端 `pipa runner` 亦可直接配置 `url: wss://<hostname>.<tailnet>.ts.net/ws/runner`（自动支持 WebSocket 与 TLS）。如需公开 `/hooks/*` 给飞书/钉钉/Telegram，可仅对回调路径配合 Cloudflare Tunnel 或 Tailscale Funnel 暴露。

### 方案 B：Cloudflare Tunnel (`cloudflared`)

在 `/etc/cloudflared/config.yml` 中指向回环服务（WebSocket 默认自动透传，无需额外开关）：

```yaml
tunnel: <YOUR_TUNNEL_ID>
credentials-file: /etc/cloudflared/<YOUR_TUNNEL_ID>.json

ingress:
  - hostname: pipa.example.org
    service: http://127.0.0.1:7421
  - service: http_status:404
```

如使用 Cloudflare Access 保护 Web 工作台，请为 **`/hooks/*`** 与 **`/ws/runner`** 配置 Bypass 策略（这两个路径各自自带签名校验 / 独立 `nodeToken` 鉴权），避免回调或节点隧道被拦截。

---

## 5. `systemd` 原生守护与每日热备

```bash
sudo useradd --system --home /var/lib/pipa --shell /usr/sbin/nologin pipa
sudo mkdir -p /var/lib/pipa /etc/pipa
sudo chown -R pipa:pipa /var/lib/pipa
sudo cp deploy/systemd/pipa.env.example /etc/pipa/pipa.env
sudo chmod 600 /etc/pipa/pipa.env
# 编辑 /etc/pipa/pipa.env 填入 PIPA_MASTER_SECRET

chmod +x deploy/scripts/backup.sh
sudo cp deploy/systemd/pipa-server.service /etc/systemd/system/
sudo cp deploy/systemd/pipa-backup.service /etc/systemd/system/
sudo cp deploy/systemd/pipa-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now pipa-server.service pipa-backup.timer
```

### 手动执行在线热备（`VACUUM INTO`）与恢复

PiPa 使用 SQLite WAL 模式，热备**无需停机**且自动校验 `PRAGMA integrity_check`：

```bash
bun run backup -- --db /var/lib/pipa/pipa.sqlite --out /var/lib/pipa/backups
# 或使用脚本（自动按 KEEP_DAYS=14 轮转）
PIPA_DATA_DIR=/var/lib/pipa BACKUP_DIR=/var/lib/pipa/backups ./deploy/scripts/backup.sh
```

恢复步骤：
1. `sudo systemctl stop pipa-server.service`（触发 SIGTERM 优雅停机与 WAL 刷盘）
2. 备份旧库后，将目标快照覆盖至 `/var/lib/pipa/pipa.sqlite`（并清理旧的 `-wal` / `-shm` 文件）
3. `sudo systemctl start pipa-server.service` 并校验 `/healthz`

---

## 6. 可选：接入远端 `pipa runner` 节点

1. 在个人电脑 / 工作站生成一次性节点令牌：
   ```bash
   bun run pipa runner token
   ```
2. 仅将输出的 `tokenHash` 通过控制面 RPC `runner.nodes.register` 登记（`{ id, name, tokenHash }`）。
3. 将 `nodeToken` 写入本机权限 `0600` 的 `runner.yaml`（`url` 填 `wss://<你的域名>/ws/runner`），配置允许的 `workdirs` 与 `runtimes` 白名单后启动：
   ```bash
   chmod 600 runner.yaml
   bun run pipa runner ./runner.yaml
   ```
4. 可在 Linux 工作站参考 `deploy/systemd/pipa-runner.service` 常驻运行。
