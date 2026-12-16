# Weacon CLI for Codex

- 在 Codex 输入框的 `@Weacon CLI` 候选中搜索对话标题、DevBox、Task 或 Weacon Agent。结果包含实际目标的路径。同名对话可通过短 ID 区分。
- 打开当前对话的 **Weacon** 侧栏，可按 **DevBox → Task → Chat** 逐层查看，也可以切换到 **Agent** 选择个人或团队 Agent。
- 每次选择添加一条可移除的草稿引用。在原生输入框选择 `@Agent`、写下工作要求并发送，Codex 按 `weacon-cli` Skill 转交本条指令并返回派发回执。Agent 搜索覆盖本人可访问的全部已加入团队。
- 在 **Weacon** 侧栏的 **Agent** 列表也可点击「派发」。Platform 按 Agent 的配置新建工作区或在绑定的 Task 创建 Chat，并在派发时加载最新的 Agent 配置。打开「派发记录」可以找回原任务和回执，补充尚未入队的首轮输入或继续已建立的 Chat。

目录使用运行 Codex 的执行环境中，常驻 `weacon-agent` 已绑定的 Weacon 用户。它提供可使用的设备、就绪的普通 Task、可见的本地 Task、该用户拥有的 Chat，以及该用户可访问的 Agent。读取引用时会重新校验权限。

## 本地安装

已有 ZIP 安装包时，解压即可得到市场目录。从源码构建时，在 Weacon 仓库根目录安装 workspace 依赖后运行以下命令。

```sh
node weacon-agent/codex-plugin/build.mjs
```

构建打印目录的绝对路径。把整个目录放到运行 Codex App 的主机上，保持其中的 `.agents` 隐藏目录，再注册市场。

```sh
codex plugin marketplace add /absolute/path/to/weacon-codex-marketplace
```

重启 Codex App，在插件目录的 **Weacon** 市场中安装 **Weacon CLI**。也可以通过 `codex plugin add weacon-cli@weacon` 安装。如果已经登记了旧测试市场，先移除旧市场，再登记新目录并安装 0.4.2。

目录依赖更新后的 Weacon Platform 和常驻 Agent。执行主机的 PATH 需要 Node.js 18+ 和支持 `weacon-agent chat directory` 的 Agent。先更新 Platform，再升级并重启 Agent。

派发入口需要 Platform migration 086 和支持派发的发起侧 weacon-agent。绑定工作区需要 migration 087。目标 DevBox 需支持默认 AI Agent 和 Chat 级完整资产，新建工作区时还需支持任务创建回执对账。

[OpenAI 插件打包说明](https://developers.openai.com/plugins/build/plugins) · [Composer At-Mentions 协议](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#composer-at-mentions)
