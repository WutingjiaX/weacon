# Weacon 平台

平台将 Web UI、HTTP API、设备网关、终端网关和后台任务放在同一服务进程里。默认路径为 `/weacon`。本地部署的最短路径见[快速开始](../README.md)。本页命令均从仓库根目录执行。

## 使用独立 MySQL

准备 Node.js 24.11 或更新的 24.x、pnpm 11.13.1、Git 和 MySQL 8.0 或 8.4。数据库使用 InnoDB、UTF-8 和 UTC。新部署请使用空库。先初始化配置并保存终端显示的一次性初始密码。

```sh
pnpm install --frozen-lockfile
pnpm run setup you@example.com
```

平台使用 `.env` 中的 `WEACON_DB_PASSWORD`。请在安全的 MySQL 管理会话里将下方占位符替换为对应随机值，并根据平台与数据库的位置限制来源主机。

```sql
CREATE DATABASE weacon CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'weacon'@'127.0.0.1' IDENTIFIED BY '<WEACON_DB_PASSWORD>';
GRANT ALL PRIVILEGES ON weacon.* TO 'weacon'@'127.0.0.1';
```

用管理账号执行上述建库步骤后，应用和迁移仅使用本库账号。生产中可以用单独迁移账号执行建表与变更，并为运行账号单独授予库内 DML 权限。`WEACON_DB_ROOT_PASSWORD` 只供 Compose 在首次建库时使用，源码部署可以移除。确认 `.env` 后运行下列命令。

```sh
pnpm run db:migrate
pnpm run build
pnpm start
```

`db:migrate` 在指定库内以锁串行执行 `module/rds/migrations/` 下的迁移并检查已执行文件的校验和。首次在空库启动会完成 Agent 配置初始化。重复运行时跳过已记录的迁移。MySQL 的部分 DDL 会隐式提交，升级前请做好可恢复的备份。遇到迁移中断时核对实际表结构与迁移记录，保留原有迁移文件。

## 配置

| 配置项 | 说明 |
| --- | --- |
| `WEACON_PUBLIC_URL` | 浏览器和设备访问的完整站点地址，默认 `http://127.0.0.1:4600/weacon`。远程站点必须使用 HTTPS。 |
| `WEACON_PORT`、`WEACON_BIND_HOST` | 默认监听 `127.0.0.1:4600`。Compose 将主机端口映射到容器的 4600，数据库端口不对主机开放。 |
| `URL_PREFIX` | 构建时的 URL 路径前缀，默认 `weacon`。设为空字符串可部署到站点根路径。 |
| `WEACON_DB_HOST`、`WEACON_DB_PORT` | 源码默认 `127.0.0.1:3306`，Compose 内固定为 `db:3306`。 |
| `WEACON_DB_DATABASE`、`WEACON_DB_USER`、`WEACON_DB_PASSWORD` | 专用数据库、账号和密码。Compose 只在首次创建数据卷时初始化它们。 |
| `WEACON_DB_CA_FILE` | 远程 MySQL 使用的可信 CA 文件路径。开启证书校验，并删除仅供可信本机或 Compose 网络使用的 `WEACON_DB_ALLOW_PUBLIC_KEY_RETRIEVAL=1`。 |
| `WEACON_SESSION_SECRET`、`WEACON_AGENT_WS_GATEWAY_SECRET` | 分别用于网页登录和网关内部认证，须使用不同的随机密钥。 |
| `WEACON_ACCOUNTS` | 逗号分隔的本地账号记录。初始值由安装程序生成。 |
| `WEACON_SUPER_ADMIN_EMAILS` | 逗号分隔的管理员邮箱，按已验证身份匹配。 |
| `WEACON_SCHEDULER_ENABLED` | 定时任务默认启用，设为 `0` 可关闭。 |

端口和 URL 需保持一致。修改前缀时同时调整 `WEACON_PUBLIC_URL`，源码部署在构建命令前显式传入，例如 `URL_PREFIX=workspace pnpm run build:platform`。Compose 从根目录 `.env` 读取构建参数。每次改前缀都要重新构建并更新反向代理路径、OIDC 回调和设备地址。

### 添加、重置与移除账号

```sh
node scripts/init.mjs teammate@example.com --account-only
```

将输出的账号记录追加到 `.env` 的 `WEACON_ACCOUNTS`，以英文逗号分隔，并通过私密渠道交付初始密码。重置时替换同邮箱的原记录。停用时移除记录、对应管理员权限和 OIDC 白名单条目。重启源码服务，或运行 `docker compose up -d --force-recreate --wait platform`。

本地记录存放随机盐和 scrypt 摘要。Web 会话令牌有效期为 7 天。更改密码或删除账号后，如要立即让已签发的 Web 令牌全部失效，请轮换 `WEACON_SESSION_SECRET` 并重启。还应核对该账号已绑定的设备和第三方授权。详细的可选认证、消息和外部回调配置见[可选集成](../docs/integrations.md)。

## 通过 HTTPS 访问

把站点放在可信反向代理后，将 `WEACON_PUBLIC_URL` 配成例如 `https://work.example.org/weacon`。让代理转发原始 Host、整个路径、WebSocket 升级和流式响应。代理与平台同机时可以保留默认回环端口。以下为 Nginx 示例，TLS 证书由站点管理员配置。

```nginx
# http 块内
map $http_upgrade $weacon_connection {
    default upgrade;
    ''      close;
}

# 已配置 TLS 的 server 块内
location /weacon/ {
    proxy_pass http://127.0.0.1:4600;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $weacon_connection;
    proxy_buffering off;
    proxy_read_timeout 3600s;
    client_max_body_size 64m;
}
location = /weacon { return 308 /weacon/devbox; }
```

平台校验 Host 和浏览器写请求的 Origin。`403` 时先检查地址、协议和非默认端口。代理的上传大小限制同样适用于附件和 Agent 文件包。请在入口配置访问范围与登录限流，避免直接对外暴露内部服务。完整运行需使用 `pnpm start` 的自定义服务器，`next dev` 仅适合页面开发。

## 数据与故障排查

- `docker compose ps` 查看健康状态。`docker compose logs --tail 100 platform` 查看启动错误。分享日志前遮盖凭据、个人信息和仓库路径。
- `GET /weacon/api/auth/providers` 在默认配置下返回本地登录可用、OIDC 关闭。若能登录但设备迟迟不上线，请核对设备端配置的 URL 与代理 WebSocket 支持。
- 备份数据库时使用一致性快照。Compose 可运行 `docker compose exec -T db sh -c 'MYSQL_PWD="$MYSQL_PASSWORD" mysqldump --no-tablespaces --single-transaction -u "$MYSQL_USER" "$MYSQL_DATABASE"' > weacon.sql`。请在受限目录执行并妥善保存导出文件。
- 另行保护平台配置、设备上的 `~/.weacon`、关联仓库和提供方会话目录。数据库备份不包含这些文件。恢复时使用与备份匹配的代码版本、数据库和密钥，在隔离环境验证后再切换流量。
