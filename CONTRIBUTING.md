# 参与 Weacon 开发

## 环境

使用 Node.js 24.11 或更新的 24.x、pnpm 11.13.1、Git、OpenSSL、tmux 和 ripgrep。Linux 开发机如需编译原生模块，请安装 Python 3、make 和 C++ 编译器。macOS 可安装 Xcode 命令行工具，原生完整测试使用带 XCTest 的 Xcode。默认测试无需访问实际模型、消息平台或线上数据库。

```sh
npm install --global pnpm@11.13.1
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test
```

`pnpm test` 会先构建 Agent 和 CLI，再使用临时 HOME 分包执行。只检查某一部分时可运行 `pnpm run test platform`、`pnpm run test weacon-agent weacon-cli` 或 `pnpm run test .`。根目录用例会检查初始化、鉴权、插件配置、公开依赖与打包结果。原生提供方集成测试只在具备对应环境时运行。默认跳过项可在测试输出中查看。

## 数据库与集成测试

| 命令 | 依赖和覆盖范围 |
| --- | --- |
| `pnpm run test:sql` | 本机的 MySQL 8 `mysqld`。可设置 `WEACON_TEST_MYSQLD` 指定二进制文件。初始化新的临时目录，关闭 TCP，仅通过私有 Unix socket 测试迁移、并发、恢复、权限与生命周期。 |
| `pnpm run build` | 构建 CLI、Agent 和 Next.js 平台。 |
| `pnpm run build:dashboard` | 构建独立看板。 |
| `pnpm run test:integration` | 先完成上面两个构建。使用 Docker 启动临时 MySQL 8.4，仅映射到回环地址。执行两次迁移，验证账号、设备、Git、任务、Shell、通知、OIDC、本地 Webhook 和只读看板。退出时删除该数据库容器。 |
| `pnpm run test:compose` | 需要 Docker Compose v2。使用独立项目名和临时安装目录，验证快速启动、设备连接、重启恢复和重复安装。只清理测试项目创建的资源。 |
| `pnpm audit` | 通过公共注册表检查当前依赖树。 |

Ubuntu 24.04 上可使用 `sudo apt-get install tmux ripgrep mysql-server-core-8.0 build-essential python3 openssl` 准备依赖。完整集成测试另需可访问的 Docker 服务。

```sh
pnpm run test:sql
pnpm run build
pnpm run build:dashboard
pnpm exec playwright install --with-deps chromium
WEACON_TEST_BROWSER=1 pnpm run test:integration
pnpm run test:compose
pnpm --filter @weacon/weacon-mac build
BROWSER=chromium pnpm --filter @weacon/weacon-mac test:browser
```

如需使用已有的本地测试数据库，配置 `WEACON_DB_HOST=127.0.0.1`、`WEACON_DB_DATABASE=weacon_test` 和专用测试账号，先运行 `pnpm run db:migrate`。`pnpm run test:e2e` 只连接库名以 `_test` 结尾的回环数据库。数据库会留下测试数据，请使用可丢弃的库。`pnpm run test:dashboard` 还需设置 `DASHBOARD_DB_USER`、`DASHBOARD_DB_PASSWORD` 和[只读权限](dashboard/README.md)。优先使用自动创建隔离库的 `test:integration`。

可选的 DeepSeek Harness 运行环境使用独立的 npm 依赖树。审计和安装测试会访问公共 npm 仓库，安装测试在临时 HOME 中执行。

```sh
(cd weacon-cli/runtime/dsh && npm audit --package-lock-only)
node weacon-cli/test/dsh-runtime.integration.mjs
```

## 变更约定

- 保持基础安装可离线使用本地账号。新集成须显式开启，默认不发起外部请求。为禁用、凭据错误、权限拒绝和恢复路径添加测试。
- 平台的路由、静态资源和回调都需要处理构建时路径前缀。原生 `fetch` 使用 `withBase`。页面遵循[设计规范](platform/DESIGN.md)，兼顾浅色、深色和窄屏。
- 修改设备协议时同步更新 [ACTION.md](ACTION.md)、对应的 [Action 契约](weacon-agent/action-doc/) 和测试，说明对旧客户端、执行记录、回调与通知的影响。
- 变更托管技能后运行 `pnpm --filter @weacon/weacon-agent skills:sync` 和 `pnpm --filter @weacon/weacon-agent skills:check`，核对版本和打包内容。
- 数据库变更追加迁移文件，记录备份和升级方式。请在隔离库里检查从空库安装及重复运行。
- 提交前检查 `git diff --check`，排除账号密钥、真实聊天、数据库导出、私有链接和构建产物。提交说明中写明验证结果及尚未覆盖的运行环境。
