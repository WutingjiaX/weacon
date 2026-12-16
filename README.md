# Weacon

[![CI](https://github.com/WutingjiaX/weacon/actions/workflows/ci.yml/badge.svg)](https://github.com/WutingjiaX/weacon/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

Weacon 是可自托管的开发工作区。你可以从浏览器连接自己的电脑或服务器，为任务创建独立的 Git worktree，使用原生终端，选择已安装的 AI 编程工具，并在不同设备间查看任务和对话。

平台只依赖独立的 MySQL 8 数据库。本地账号、设备连接、任务、通知和终端都能独立运行。企业登录、消息机器人和 Webhook 按需配置。

## 先在本机试用

准备 Git 和带 Compose v2 的 Docker。以下命令适用于 Linux、macOS 和带 Docker 集成的 WSL2 环境。首次构建需要访问公共容器和 npm 仓库。

```sh
git clone https://github.com/WutingjiaX/weacon.git
cd weacon
./scripts/quickstart.sh you@example.com
```

1. 将邮箱替换为你自己的登录标识。初始化会在本机生成随机密码并显示一次，请保存到密码管理器。无需邮箱验证或邮件服务。
2. 等待两个服务通过健康检查，打开 [本机 Weacon](http://127.0.0.1:4600/weacon)，使用刚才的账号登录。首个账号拥有管理员权限。
3. 进入「开发机」，添加一台设备并选择「出站开发机」。保留页面上的绑定密钥，接下来在设备端输入。

```sh
# 在要执行任务的设备上，从同一版本的 weacon 仓库根目录运行
# 需要 Node.js 24.11+、pnpm 11.13.1 和 Git
npm install --global pnpm@11.13.1
pnpm install --frozen-lockfile
pnpm run build:agent
pnpm run cli setup
pnpm run cli start -b http://127.0.0.1:4600/weacon --ws --prompt-auth
```

看到提示后粘贴绑定密钥。设备上线后，在「仓库」关联已有的 Git 工作目录或克隆仓库，再创建任务。可以先用有一次提交的测试仓库，打开任务的 Shell 标签执行 `git status`。浏览器终端需要设备上安装 `tmux`，文件搜索推荐安装 `ripgrep`。缺少可用的原生 PTY 预构建包时，安装依赖还需要 Python 3、make 和 C++ 编译器。

使用 AI 对话时，在执行设备上安装所选工具并完成该工具自己的登录。支持 Claude Code、Codex、TraeX、Pi、DeepSeek Harness 和 Antigravity，具体可用性取决于系统和提供方。Weacon 不含模型服务或访问凭据。

## 另一台设备或服务器

`127.0.0.1` 始终指当前机器。跨机器时先按[平台部署说明](platform/README.md)配置 HTTPS 入口和 `WEACON_PUBLIC_URL`，再把连接命令中的 URL 换成这个入口。出站模式由设备发起 WebSocket 连接，无需开放设备端口。设备上的终端、脚本和 AI 工具继承当前系统用户的权限，请优先使用独立的低权限账号。

| 用途 | 入口 |
| --- | --- |
| 使用已有 MySQL、自定义端口、增加账号、备份与反向代理 | [平台部署](platform/README.md) |
| 设备连接方式、停止与更新 | [Weacon CLI](weacon-cli/README.md) |
| 工作目录、通知、Agent 配置和设备协议 | [Weacon Agent](weacon-agent/README.md) · [Action 索引](ACTION.md) |
| 任务初始化、长期脚本、模型配置 | [初始化钩子](docs/guidance/task-setup-trigger-hooks.md) · [脚本](docs/guidance/task-managed-scripts.md) · [提供方](docs/guidance/task-provider-config.md) |
| OIDC、飞书与 Lark、Orca、Meego、Webhook | [可选集成](docs/integrations.md) |
| macOS 桌面端、独立只读看板 | [Weacon for Mac](weacon-mac/README.md) · [Dashboard](dashboard/README.md) |
| 构建、单元测试、MySQL 和端到端测试 | [贡献指南](CONTRIBUTING.md) |
| 暴露范围、密钥和问题报告 | [安全说明](SECURITY.md) |

## 停止、重启与更新

```sh
pnpm run cli stop       # 在执行设备上停止后台进程
docker compose stop     # 在平台宿主机暂停服务，保留数据库卷
docker compose up -d --wait
```

首次安装前可以用 `WEACON_PORT=4700 ./scripts/quickstart.sh you@example.com` 改端口。重复运行脚本会保留已有的 `.env` 和账号。数据库使用 Docker 命名卷，删除卷会丢失数据。服务默认仅映射至本机，真实仓库和任务文件保存在执行设备。

更新前备份数据库、`.env` 和设备的 `~/.weacon`，检出目标版本后运行 `docker compose up --build -d --wait`。容器启动时执行增量迁移。源码方式运行的设备需要停止、同步相同版本并重新构建。不要把旧安装的账号、表、绑定密钥或隐藏目录直接拷贝到首次部署中。

## 许可证

[Apache License 2.0](LICENSE)。第三方工具和服务遵循各自的许可与使用条款。
