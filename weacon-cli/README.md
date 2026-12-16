# Weacon CLI

`weacon-cli` 在设备上运行后台进程，启动并监控 `weacon-agent`，等待设备向平台报告在线状态。源码安装与平台使用同一仓库版本。所有示例从仓库根目录运行。

## 首次连接

使用 Node.js 24.11+、pnpm 11.13.1 和 Git。在平台「开发机」添加设备，然后在设备上运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm run build:agent
pnpm run cli setup
pnpm run cli start -b http://127.0.0.1:4600/weacon --ws --prompt-auth
```

将地址改为自己的平台 URL。粘贴设备绑定密钥时终端不显示输入。`--prompt-auth` 也可以从标准输入读取一行。不要在命令行、聊天或日志中放入密钥。请在独立系统用户下运行设备服务，避免让其他用户或不可信的任务读取宿主机文件。

| 平台选择 | CLI 参数 | 网络和能力 |
| --- | --- | --- |
| 出站开发机 | `--ws` | 推荐。通过出站 WebSocket 连接，支持反向终端。 |
| 本地设备 | `--ws` | 使用本地设备类型的绑定密钥。浏览器 Shell 在此模式下不可用。 |
| 内网直连 | 不加 `--ws` | 平台需要访问设备上报告的 HTTP 地址。仅限可信专网。可用 `--advertise-ip` 指定 IPv4。 |

连接状态保存在 `~/.weacon`。同一用户目录同时只运行一个 supervisor，重复执行 `start` 会检查现有服务。切换站点、用户或连接方式前先运行 `pnpm run cli stop`。回环控制端口默认为 51777，设备服务首选端口为 51888，可使用 `--control-port` 和 `--port` 指定。启动问题可查看 `~/.weacon/weacon-cli.log`，分享前删除敏感内容。

## 可选工具

`pnpm run cli setup` 只检查环境。使用以下命令显式选择安装一项工具；也可以遵循所选提供方的官方说明自行安装并登录。

```sh
pnpm run cli setup --coding-agent codex
pnpm run cli setup --coding-agent claude-code
pnpm run cli setup --coding-agent pi
```

可用的其他选项见 `pnpm run cli setup --help`。在同一终端中执行 `export PATH="$PWD/scripts/bin:$PATH"` 后，可以直接调用 `weacon-cli` 和 `weacon-agent`。更多命令示例见 [Agent 手册](../weacon-agent/README.md)。

## 更新

1. 停止设备服务并备份 `~/.weacon`。
2. 检出与平台匹配的受信版本，重新运行 `pnpm install --frozen-lockfile` 和 `pnpm run build:agent`。
3. 使用平台的重连指引重新启动并检查在线状态。

源码入口禁止从注册表替换本地构建。只有独立打包并配置了可信 HTTPS 注册表的部署才使用版本更新命令，详见[可选集成](../docs/integrations.md)。
