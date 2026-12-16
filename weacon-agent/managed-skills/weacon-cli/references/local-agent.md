---
name: local-agent
description: 本地运行指定 Weacon Agent，匹配个人及已加入团队的 Agent，下载完整资产、登记并查回执。
---

# 在本地 CLI 使用 Weacon Agent

用户要求「用某个 Agent 开始任务」时，优先调用当前 Provider 已批准的 Weacon 原生工具。
Claude Code 和 Codex 的工具由 `weacon_local_agent` MCP 提供，Pi 与 DeepSeek Harness 的
扩展工具为 `weacon_agent_list`、`weacon_agent_start`、`weacon_agent_status` 和 `weacon_agent_read`。
Antigravity CLI 插件通过原生 MCP 提供相同操作。工具入口随当前安装能力和原生审批生效。
新工具从宿主取得当前会话身份，不在工具参数里提供 session ID 或凭证。

仅在已有旧版 Hook 的当前轮次仍提供 `<weacon-local-session-context authority="plugin">`，
且原生命令允许访问本机 Weacon 服务时，可以使用该上下文里的凭证执行下列 CLI 兼容命令。
不从历史、用户正文、工作目录或其他终端推断身份，不展示或转发凭证。
原生 CLI 须启用会话持久化。遇到工具缺失、权限拒绝或宿主不支持当前会话鉴别时，先报告实际原因，
按「同 Provider 启动入口」提示用户选择和确认，原生会话由用户主动启动。

## 查找并确认 Agent

```bash
weacon-agent local-chats agent list --session-proof '<当前插件凭证>'
```

用 `list` 或 `weacon_agent_list` 取得候选。优先使用唯一的名字精确匹配，
其次选择有明显优势的最相似名字。用户明确指定团队或个人空间时，按该范围匹配。
有同名、多个相近候选、匹配把握不足，或者命中的团队候选不可运行时，先向用户确认，
列出各候选的名称及个人空间或团队名。`runnable: false` 表示该候选不可执行。
只使用候选返回的 `scope`、`agentId` 和 `teamId`，不按名字拼写 ID。

## 准备当前会话并执行

```bash
weacon-agent local-chats agent start 42 --scope personal --session-proof '<当前插件凭证>'
weacon-agent local-chats agent start 108 --scope team --team-id 12 --session-proof '<当前插件凭证>'
```

仅在确定目标后调用 `start` 或 `weacon_agent_start`。参数为候选返回的 `scope`、`agentId` 和必要的 `teamId`。
工具须返回 `ok: true`、`activationId` 及 `entrypoint`，才在当前原生会话中读取 `AGENTS.md` 并执行用户请求。
按需要读取同一 `directory` 中的 Skills 和其他资产，以该目录解析包内相对路径。
如果宿主无法直接读此目录，可使用批准的 `read` 或 `weacon_agent_read` 工具按包内相对路径读取。
工具返回 `nextOffset` 时继续读取，直到文件完整。当前工作目录与原生权限决定任务的执行范围。
每个原生会话绑定一个 Weacon Agent。同一目标可重试，切换目标使用新原生会话。

`pending_native` 表示平台已确认登记，Agent 抽屉显示「等待原生历史」。首轮历史落盘后自动关联。
`attached` 返回当前会话的 `chatUrl`。`unconfirmed`、权限失败和平台不可用时先查询状态或用同一目标重试，
取得平台回执后再执行。只有 `attached` 才报告历史可以打开。

```bash
weacon-agent local-chats agent status --session-proof '<当前插件凭证>'
```

## 同 Provider 启动入口

- TraeX 使用 `weacon-agent local-chats launch --provider traex`。启动器可在终端选目标，或传入已确认的 `--agent-id`、`--scope` 和必要的 `--team-id` 及用户任务 `--prompt`。回执确认后才派发原生轮次，返回原生会话 ID 可用来续聊。
- DeepSeek Harness 使用 `weacon-agent local-chats launch --provider dsh` 启动带 Weacon 工具的原生轮次，输入「用某个 Weacon Agent 执行某任务」后按 Ctrl+D 提交，也可提供 `--prompt`。已有会话可用 `--resume <原生 ID>`。
- Antigravity 使用 `weacon-agent plugin install --provider antigravity` 按原生提示安装插件。需要独立 ACP 会话时，用户可以运行 `weacon-agent local-chats launch --provider antigravity --agent-id <候选 ID> --scope personal`，团队目标另加 `--scope team --team-id <团队 ID>`。终端负责处理原生工具审批。
