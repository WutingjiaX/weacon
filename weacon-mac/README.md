# Weacon for Mac

macOS 14+。登录、建联和工作区门户使用随包加载的 React，其他页面继续打开 Weacon Platform。Task 中栏使用 AppKit 和 SwiftTerm 显示本机 PTY。

## 首次使用

1. 退出旧版应用，只保留一个处理 `weacon-desktop://` 的 Weacon 应用。启动后点击「在浏览器中登录」。在系统默认浏览器完成本地账号或 OIDC 登录，允许浏览器打开 Weacon。App 单独保存平台会话，首次使用新包可能需要重新登录。会话过期时应用回到登录页，点击登录按钮才会打开浏览器。
2. 如果这台 Mac 已在同一平台以当前账号通过 WebSocket 连接，App 会直接打开工作区。首次登录成功后，App 自动使用内置 Node 与 CLI，启动随包构建的 Agent，等待 WebSocket 连接和平台确认。不要同时运行另一个 supervisor。
3. 在左栏展开本机任务或本地目录下的分支。选择就绪 Task，点击 Codex 或 Claude Code，多个仓库时选择工作仓库。直接在中栏的 CLI 中输入，授权提示也在此处理。首问登记后再次选择该 Chat 会显示同一终端。关闭后可以从原生历史继续。
4. Web 端原有托管对话和远程设备保持原流程。本机终端启动协议当前仅接受上述两种 Provider。未安装或未授权的 Provider 不会改用其他 CLI。其他 Provider 的托管入口仍可从浏览器使用。

## 启动时检查插件

首次建联、恢复连接和已连接的 Mac 启动时，App 都会在登录与设备归属核验通过后自动检查 Codex 和 Claude Code 的 Weacon 插件。当前工作区可先使用。需要立即启动终端时，客户端会等本轮检查完成。

- 缺少插件、绑定变化、受管资源不完整或旧版适配器可更新时，客户端调用平台的官方安装能力，再检查实际状态。使用本机常驻 Agent 随包提供的最新配套 Hook、MCP 和 Skill，不擅自升级全机 Agent、CLI 或第三方命令行工具。
- 未安装对应 CLI、正在卸载、已明确停用或只等待原生信任的配置不自动重装。已确认 Codex 可用但尚无默认配置目录时，先为当前用户建立 `~/.codex`，权限为 `0700`。不按远端任意路径建目录。更新后原有 CLI 会话可能需要重新打开。
- Codex 报告待信任时，App 通过本机 Agent 核对账号、绑定、已登记的 Home、Agent 进程的 Node 路径和随包审核的适配器摘要。只有五个完全匹配的 Weacon 命令进入原生逐项信任流程。保留已禁用项、其他 Hook、项目和组织策略，以及第三方 CLI 自身的账号与工具授权。Claude Code 由其原生配置决定是否启用，不覆盖用户关闭 Hook 的设置。
- 原生助手使用 Codex 的 `hooks/list` 和带版本校验的 `config/batchWrite`，只更新相应启用条目的当前哈希。原生复读和 Agent 复检通过后显示已就绪。底部显示检查进度和失败重试入口。新适配器须随客户端审核并更新 `runtime/codex-trust.mjs` 的摘要，校验失败不会扩大信任范围。

## 工作区门户

- 「工作区」旁的加号创建本机 Task。可创建空工作区，也可以依次选择已登记仓库、基准分支和相对路径。门户使用平台的个人任务创建入口。涉及团队需求或仓库模板时，点击「任务」进入完整平台页面。
- 「本机任务」列出本账号在当前设备上的未归档 Task。「本地目录」按需展开 Plugin 登记的目录、分支和会话。搜索范围包括任务、目录及已加载的对话。顶部「最近对话」同时提供正在运行的终端入口。
- 工作区卡片上的加号和顶部加号都可发起原生对话。首问通过 Plugin 登记后，标签和左栏显示平台会话标题。再次点击同一会话复用当前进程。关闭标签保留终端，从更多操作选择「结束当前终端」才会停止进程。
- 「任务」「自动化」「开发机」等入口复用当前账号的 Web 页面。点击顶部「返回工作区」回到原生对话。焦点在门户时可用 ⌘K 搜索、⌘N 新建任务、⌘T 新建对话、⌘B 切换侧栏。

## 本地构建

Mac 需要 Xcode 16 或支持 Swift 6 的命令行工具、Node 24.11+、仓库指定的 pnpm，以及访问公共 npm 注册表、GitHub 和 nodejs.org 的网络。请在 workspace 根目录执行。

```sh
pnpm install --frozen-lockfile
WEACON_DESKTOP_URL=https://weacon.example.test/weacon pnpm --filter @weacon/weacon-mac bundle
open weacon-mac/build/Weacon.app
```

构建脚本执行 esbuild 构建、Node 测试和 Swift release 编译，按本机架构校验并打包 Node 24.18.1、npm 和本仓库的 weacon-cli。只生成本地开发签名的应用。分发需要另行签名和公证。可以预先将官方同版本的 Darwin tar.gz 放进 `WEACON_NODE_CACHE` 指定的目录。

构建时默认运行 `swift test`。当 Mac 只安装了 Command Line Tools 且缺少 XCTest 时，脚本会明确提示并运行 `WeaconMacSmoke`，检查私有会话文件、插件更新流程、隔离的 WebKit Cookie 存储、AppKit 窗口加载本地 React 页面、模拟任务在门户发出原生终端启动请求、SwiftTerm 的 PTY 读写及退出。这些检查需要可用的桌面会话。安装有 XCTest 时，完整测试失败会中止打包。

安装后请从本机应用目录打开新包。若电脑上还挂载着旧版安装盘，首次登录前请确认浏览器回调会打开新应用。应用名可以修改，回调协议仍为 `weacon-desktop://`。

平台和打包时都要设置相同的 `WEACON_DESKTOP_URL`。它必须与平台配置的 `WEACON_PUBLIC_URL` 完全一致，包含 HTTPS、端口和部署前缀，末尾不加斜杠。平台还需要启用 `WEACON_DESKTOP_TERMINAL_ENABLED=1` 并完成数据库迁移。使用同一版仓库构建平台和客户端，避免 Agent 版本不匹配。详见[可选集成](../docs/integrations.md)。

## 运行边界

- App 将登录会话保存在 `~/.weacon/mac-sessions/<摘要>.json`。文件名按平台地址（含 basePath）和 Cookie 名生成。目录权限为 `0700`，文件权限为 `0600`，按用户隔离，原子替换。会话文件包含明文登录凭证，勿分享或上传。退出登录、会话过期或失效会清除对应记录。升级到 1.2 后首次使用需重新登录，不读取、迁移或删除旧钥匙串记录。登录凭证通过短程助手的 stdin 传入，授权码、会话 Cookie 和本机控制凭据不会写进前端状态。终端读写不经过平台消息流，已有 Plugin 按其原生记录登记与同步规则处理历史。
- `~/.weacon/agent-id` 和全机单例保持不变。`~/.weacon/mac-runtime/` 为私有 npm prefix，`~/.weacon/mac-links/` 保存按环境、用户和设备隔离的私有请求 UUID。这里没有首次引导布尔开关。重开时核对本机 broker、平台账号、绑定指纹、端口与 WS 状态，连接成功才进入。手动建联的设备不要求存在 App 回执。
- 退出应用会关闭应用持有的原生终端。已有全机 supervisor 继续运行。若由本应用创建的设备服务已退出，App 可凭原请求恢复。手动建联的设备需恢复原服务。账号不匹配、其他 transport 或历史绑定冲突时不会自动接管，也不会回退 SSE。
- 失败时可重试检查。不要删除设备身份或改写绑定文件作为重试方式。桌面端不自动迁移旧应用的会话凭据。回滚只需退出新版并换回原应用，避免两个应用注册同一协议。

## 验证

```sh
pnpm --filter @weacon/weacon-mac check
pnpm --filter @weacon/weacon-mac build
pnpm --filter @weacon/weacon-mac exec playwright install webkit chromium
pnpm --filter @weacon/weacon-mac test:browser
BROWSER=chromium pnpm --filter @weacon/weacon-mac test:browser
swift test --package-path weacon-mac/native
pnpm --filter @weacon/weacon-agent build
node --test platform/bin/{desktop-device-link,desktop-terminal-selection,local-chats}.test.mjs
WEACON_TEST_MAC_PLUGINS=1 node --test platform/bin/desktop-device-link.test.mjs
node weacon-mac/test/codex.integration.mjs
node weacon-agent/test/desktop-terminal.e2e.mjs codex claude-code
```

浏览器测试运行打包文件并模拟原生桥。Codex 集成测试使用新临时 Home、真实 Codex 以及 Agent 安装器，覆盖 JSON、TOML、篡改和重复登录。可传入两个参数指定已安装 Agent 包根目录和打包后的 runtime 目录。Linux 上 Swift 只编译平台无关代码。设备测试在本地 MariaDB 临时库中验证真实 WS，需系统有 mysqld 和 mariadb-install-db。设置 `WEACON_TEST_MAC_PLUGINS=1` 时，还会使用 Swift 6、真实 Codex 和 Claude Code 从空 Home 执行安装、信任、复检与重开。PTY 测试使用真实 CLI、隔离的 HOME 和本地模型接口，不访问真实账号。

Mac 验收时检查浏览器取消、重新登录、首次连接、重开免引导和退出登录。打开本机 Task 和另一台设备的 Task，分别确认原生与 Web 路径。切换 Chat、缩放窗口、最小化恢复、打开弹窗、输入中文并复制粘贴，最后检查终端退出与原会话续接。Linux 上的自动化不能确认 Launch Services 回调、WKWebView 与 AppKit 的组合行为。
