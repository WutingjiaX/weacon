# Weacon Dashboard

可选的只读看板，独立部署、独立登录。看板能访问跨用户的统计数据和机器人消息。只向获准查看这些数据的人员发放看板账号。

## 独立数据库权限

在已完成平台迁移的 MySQL 上创建专用账号。替换示例中的来源地址和密码，实际授权范围应与所用的库名一致。

```sql
CREATE USER 'weacon_view'@'127.0.0.1' IDENTIFIED BY '<独立的随机密码>';
GRANT SELECT ON weacon.weacon_analytics_events TO 'weacon_view'@'127.0.0.1';
GRANT SELECT ON weacon.weacon_task_chats TO 'weacon_view'@'127.0.0.1';
GRANT SELECT ON weacon.weacon_users TO 'weacon_view'@'127.0.0.1';
GRANT SELECT ON weacon.weacon_user_bot_messages TO 'weacon_view'@'127.0.0.1';
GRANT SELECT (id, owner_sso_id) ON weacon.weacon_user_bots TO 'weacon_view'@'127.0.0.1';
```

## 配置与启动

从仓库根目录运行 `node scripts/init.mjs viewer@example.com --account-only` 获取看板账号记录和初始密码。运行 `openssl rand -hex 32` 生成独立签名密钥。在权限为 `0600` 的 `dashboard/.env.local` 中填写以下配置。

```dotenv
DASHBOARD_PUBLIC_URL=http://127.0.0.1:4610/weacon-dashboard
DASHBOARD_ACCOUNTS=<上一步的账号记录>
DASHBOARD_SESSION_SECRET=<独立的签名密钥>
DASHBOARD_DB_HOST=127.0.0.1
DASHBOARD_DB_PORT=3306
DASHBOARD_DB_DATABASE=weacon
DASHBOARD_DB_USER=weacon_view
DASHBOARD_DB_PASSWORD=<只读账号密码>
DASHBOARD_DB_ALLOW_PUBLIC_KEY_RETRIEVAL=1
```

```sh
pnpm install --frozen-lockfile
pnpm run build:dashboard
pnpm --filter @weacon/weacon-dashboard start
```

访问 [本地看板](http://127.0.0.1:4610/weacon-dashboard)。改变前缀时设置 `DASHBOARD_URL_PREFIX`，同步更新公开地址并重新构建。跨机器访问请使用 HTTPS 反向代理，保留原始 Host。远程数据库请设置 `DASHBOARD_DB_CA_FILE` 并移除 `DASHBOARD_DB_ALLOW_PUBLIC_KEY_RETRIEVAL`。默认 Compose 数据库只在容器网络内可用，连接看板时应使用私网地址，不要把 MySQL 端口开放到公网。
