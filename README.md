![Weacon — One repo. Two agents. Your call.](docs/weacon.svg)

<p align="center">
  <a href="https://github.com/WutingjiaX/weacon/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/WutingjiaX/weacon/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
</p>

<p align="center">
  <a href="README.en.md">English</a> · <a href="#快速开始">快速开始</a> · <a href="#复现这个-bug">试一试</a> · <a href="#文档">文档</a>
</p>

# 同一个 Bug，让两个 Agent 各修一次

**Weacon 是一个自托管的 AI 编程工作台。** 把自己的电脑和服务器接进浏览器，让不同的编程 Agent 同时改同一个仓库。Weacon 为每个仓库任务创建独立的 Git worktree。最后由你看 diff、跑测试、选方案。

> 顾客选了包邮，结账时怎么又收了 ¥9.90？

从同一个 `main` 开两个任务。让 **Codex** 只改一行，让 **Claude Code** 把「包邮」和「没填运费」两种情况分开写。两个 Agent 同时改同一个文件。你手头的改动连 stash 都省了。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/workspace-dark.png">
  <img width="100%" src="docs/workspace-light.png" alt="Weacon 任务空间，同一台 Mac mini 上的两个独立任务。Codex 展示一行修复和四项测试结果，Claude Code 仍在运行。">
</picture>

*Weacon 实际界面，机器、任务和对话使用演示数据。下方示例可以在本地复现测试结果。*

问题藏在 `amount || 990` 里。包邮的 `0` 和没填的 `undefined` 都触发了默认运费。用 `??` 两个字符解决，还是写一个 `if` 把规则讲清楚？[拿同一组测试试试](#复现这个-bug)。

## 关掉浏览器，任务继续跑

- **换设备接着干。** 只要开发机在线、编程工具还在运行，就可以放心关掉网页。回来打开原对话，或重新接入由 `tmux` 保持的 Shell。
- **一次改前后端。** 同一个任务可以挂多个仓库，每个仓库单独选基线分支和目标路径。用[初始化钩子](docs/guidance/task-setup-trigger-hooks.md)装依赖，用[托管脚本](docs/guidance/task-managed-scripts.md)跑开发服务。
- **把例行检查交给定时任务。** 在已有任务里安排定时对话，比如每天早上检查昨晚的提交。完成后看站内通知，需要时再接入机器人。
- **用你自己的工具。** 支持 Claude Code、Codex、TraeX、Pi、DeepSeek Harness 和 Antigravity，具体取决于系统和提供方。在执行设备上安装所选工具并登录即可，Weacon 不附带模型服务或凭据。

## 快速开始

先在**同一台机器**上运行平台和开发机服务。只用本地账号就能操作仓库、任务和终端。模型、企业登录和消息机器人都可以稍后再配。

### 1. 启动平台

准备 Git 和带 Compose v2 的 Docker。适用于 Linux、macOS 和已启用 Docker 集成的 WSL2。首次构建需要访问公共镜像和 npm 仓库。

```sh
git clone https://github.com/WutingjiaX/weacon.git
cd weacon
./scripts/quickstart.sh you@example.com
```

把 `you@example.com` 换成你的登录邮箱，无需邮件验证。脚本会启动平台和 MySQL 8。**首次生成的管理员密码只显示一次**，保存后打开 [本机 Weacon](http://127.0.0.1:4600/weacon) 登录。

### 2. 接入开发机

准备 Node.js 24.11 或更高的 24.x 版本、Git 和 `tmux`。在刚才的 `weacon` 目录执行以下命令。已安装 pnpm 11.13.1 时可跳过第一行。

```sh
npm install --global pnpm@11.13.1
pnpm install --frozen-lockfile
pnpm run build:agent
pnpm run cli setup
```

在 **开发机 → 新增机器** 选择 **出站开发机**，然后运行以下命令。

```sh
pnpm run cli start -b http://127.0.0.1:4600/weacon --ws --prompt-auth
```

看到提示后，复制弹窗第 3 步的设备密钥并粘贴到终端。设备会主动连接平台，无需开放入站端口。等它出现在列表里，就可以创建任务了。

### 3. 跑第一个任务

1. 在 **开发机** 选中在线设备，点 **Add repo → 关联已有仓库**，填入有提交记录的 Git 仓库绝对路径。也可以选 **Clone 新仓库**，或用[下面的练习仓库](#复现这个-bug)。
2. 打开 **任务空间 → 新增任务**，填写名称，选择仓库和基线分支。留空 **Feature ID** 即可自动生成分支。
3. 等待工作区就绪。在 **Shell** 里进入仓库子目录，运行 `git status -sb` 查看新分支。已安装编程工具的话，点 **新建对话** 就能开始。

<details>
<summary><b>换一台机器、改端口或排查依赖</b></summary>

- `127.0.0.1` 只指向当前机器。跨设备使用时，先按[部署指南](platform/README.md)配置 HTTPS、WebSocket 转发和 `WEACON_PUBLIC_URL`。在执行设备上使用同版本源码，把 `-b` 后的地址换成该入口。
- 首次安装可用 `WEACON_PORT=4700 ./scripts/quickstart.sh you@example.com` 指定端口，登录和连接地址也要同步修改。再次运行脚本会保留已有的 `.env` 和账号。
- 浏览器终端需要 `tmux` 和支持 Shell 的连接模式。选「本地设备」时无法使用浏览器终端。文件搜索推荐安装 `ripgrep`。缺少 PTY 原生预构建包时，还需 Python 3、make 和 C++ 编译器。

</details>

## 复现这个 Bug

只需 Git 和 Node.js。下面的命令会在你的主目录新建一个独立的 `checkout` 仓库，打印它的绝对路径，然后跑 4 个测试。**第一次应该有 1 个失败**，包邮订单实际收了 990 分。

<details>
<summary><b>展开并复制命令，创建一个带 Bug 的仓库</b></summary>

```sh
(
  set -eu
  demo=$(mktemp -d "$HOME/weacon-demo.XXXXXX")
  mkdir "$demo/checkout"
  cd "$demo/checkout"
  git init -q -b main

  cat > shipping.mjs <<'JS'
export function shippingCents(amount) {
  return amount || 990;
}
JS

  cat > shipping.test.mjs <<'JS'
import test from 'node:test'
import assert from 'node:assert/strict'
import { shippingCents } from './shipping.mjs'

for (const [amount, expected] of [[0, 0], [500, 500], [null, 990], [undefined, 990]]) {
  test(`shippingCents(${amount})`, () => {
    assert.equal(shippingCents(amount), expected)
  })
}
JS

  git add shipping.mjs shipping.test.mjs
  git -c user.name=Demo -c user.email=demo@example.test commit -qm 'Reproduce shipping bug'
  pwd -P
  node --test
)
```

</details>

把打印出的路径关联到 Weacon，仓库名保留 `checkout`。从 `main` 新建两个任务，保留默认目标路径。在各自的对话里发送下面的要求。

| 任务 | Feature ID | 发给 Agent 的话 |
| --- | --- | --- |
| 免邮订单 · 最小修复 | `fix/free-shipping` | **Codex**，在 `checkout` 复现包邮订单多收 ¥9.90 的问题。只改一行实现，跑完测试，保留未提交的 diff。 |
| 免邮订单 · 显式判断 | `fix/explicit-fallback` | **Claude Code**，在 `checkout` 用显式条件区分运费为零和未设置运费。保留原测试，跑完后先别提交。 |

在两个任务各自的 **Shell** 里执行下面的命令。看一眼分支名，再比较这两份补丁。

```sh
cd checkout
git status -sb
git diff
node --test
```

**手动试也行。** 在 `shipping.mjs` 里做这处改动，保存后从仓库目录运行 `node --test`。

```diff
-  return amount || 990;
+  return amount ?? 990;
```

验收标准很简单。包邮收 **0 分**，普通订单的 **500 分** 原样保留，只有 `null` 和 `undefined` 回退到 **990 分**。两份代码都能通过 4 个测试时，你就可以专心挑更好维护的那份了。

## 文档

| 想做什么 | 从这里开始 |
| --- | --- |
| 自托管、接入已有 MySQL、增加账号、备份 | [平台部署](platform/README.md) · [安全说明](SECURITY.md) |
| 管理开发机、配置工具、发送通知 | [CLI](weacon-cli/README.md) · [Agent](weacon-agent/README.md) · [模型配置](docs/guidance/task-provider-config.md) |
| 接入 OIDC、飞书与 Lark、Orca、Meego 或 Webhook | [可选集成](docs/integrations.md) |
| 使用 macOS 桌面端或独立只读看板 | [Weacon for Mac](weacon-mac/README.md) · [Dashboard](dashboard/README.md) |
| 扩展协议，运行单元、数据库和端到端测试 | [Action 索引](ACTION.md) · [贡献指南](CONTRIBUTING.md) |

<details>
<summary><b>停止、重启与升级</b></summary>

在各自机器上的 Weacon 仓库根目录运行所需命令。

```sh
pnpm run cli stop               # 停止设备服务
docker compose stop             # 暂停平台和数据库，保留数据卷
docker compose up -d --wait     # 重新启动平台和数据库
```

升级前备份数据库、`.env` 和设备上的 `~/.weacon`。检出目标版本后运行 `docker compose up --build -d --wait`，平台会执行增量迁移。设备端停止服务后同步相同版本，重新安装依赖、构建并按提示连接。删除数据库卷会丢失数据。新部署请使用空库和新密钥。

</details>

### 权限边界

Git worktree 隔离各任务的文件修改。终端、脚本和编程工具仍有执行账号的系统权限，请使用独立的低权限账号。代码工作目录保存在执行设备上，对话和文件内容可能经由平台或发送给所选模型服务。接入真实仓库前请阅读[安全说明](SECURITY.md)。

[Apache License 2.0](LICENSE) · 第三方工具和服务遵循各自的许可与使用条款。
