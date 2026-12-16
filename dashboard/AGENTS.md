# Weacon Dashboard

看板是独立的 Next.js 应用，运行时仅通过只读 MySQL 查询读取平台数据。账号校验共用 `shared/accounts.mjs`，会话 Cookie 与签名密钥独立。

- 数据库连接使用 `DASHBOARD_DB_*`，按 [README](README.md) 配置最小读取权限。
- `module/rds.ts` 仅允许单条 SELECT，不执行迁移或写操作。
- 在 `module/analytics.ts` 维护查询，动态值须参数化。不要引入平台进程的后台任务。
- 在仓库根目录运行 `pnpm run typecheck`、`pnpm run build:dashboard` 和 `pnpm run test dashboard`。使用独立只读测试账号运行 `pnpm run test:dashboard`。
