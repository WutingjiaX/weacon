# Claude Code / Codex / TraeX / Pi 全局配置与 Task 会话存储

Weacon 统一使用用户全局 Claude Code 和 Codex 配置，同时把原生 session 数据按 Task 隔离保存。模型、网关、Hook、Skill、Plugin、凭证和进程环境通过全局配置持续共享；Claude 用户级 MCP 与少量只能存放在 `.claude.json` 的偏好在创建 Task 时按白名单生成一次性快照。

Task Provider Home 仍是 CLI 的运行 home，但其中的配置入口直接软链到用户全局 Provider Home：

```text
~/.weacon/tasks/<taskId>/sessions/
├── claude/
│   ├── .claude.json              # 创建 Task 时从全局文件白名单初始化
│   ├── settings.json
│   ├── agents/
│   ├── commands/
│   ├── plugins/
│   └── skills/
├── codex/
    ├── config.toml
    ├── hooks.json
    ├── plugins/
│   └── skills/
└── pi/
    ├── settings.json
    ├── models.json
    ├── auth.json
    ├── keybindings.json
    ├── extensions/
    └── skills/
```

Claude 的 `projects/`、`session-env/`、`sessions/`、`shell-snapshots/` 等运行数据，以及 Codex 的 `sessions/`、shell snapshot 和临时数据，仍落在上述 Task Home。

## 全局配置入口

Pi 的全局配置根为 `~/.pi/agent`，常用文件是 `settings.json`、`models.json`、
`auth.json` 和 `keybindings.json`；Extensions 与 Skills 分别位于 `extensions/` 和
`skills/`。DevBox 详情页支持读取、JSON 校验、保存以及复制这些文件。

| 能力 | Claude Code | Codex |
|---|---|---|
| 默认模型、网关 | `~/.claude/settings.json` | `~/.codex/config.toml` |
| MCP | 用户级 `~/.claude.json` 创建 Task 时白名单复制；项目级 `.mcp.json` 随仓库 | `~/.codex/config.toml` |
| Hook | `~/.claude/settings.json` | `~/.codex/hooks.json` |
| Skill | `~/.claude/skills/` | `~/.codex/skills/` |
| Agent / Command | `~/.claude/agents/`、`~/.claude/commands/` | Codex 原生全局配置 |
| Plugin | `~/.claude/plugins/` | `~/.codex/plugins/` |
| 进程环境变量 | weacon-agent 全局进程环境 | weacon-agent 全局进程环境 |

Weacon 官方 Skill 由 `weacon-agent` 启动时同步到 Claude Code、Codex、TraeX 的
用户级 `skills/` 目录；Task 通过现有全局软链直接继承。同步仅执行本地 hash 比较
和必要的原子文件切换，不调用 Provider CLI，也不访问网络。完整规则见
[托管技能入口](../../weacon-agent/managed-skills/weacon-cli/SKILL.md)。

配置保持 Provider 原生格式，Weacon 不引入额外 DSL。用户在聊天界面显式选择的模型仍作为当前 Chat/Turn 参数，优先于全局默认模型。

## 合并规则

- Claude 状态初始化：创建 Task 时，从用户全局 `.claude.json` 一次性复制 `autoConnectIde`、`autoInstallIdeExtension`、`diffTool`、`externalEditorContext`、`permissionExplainerEnabled`、`teammateDefaultModel` 和用户级 `mcpServers`；默认来源为 `~/.claude.json`，设置 `WEACON_CLAUDE_CONFIG_DIR` / `CLAUDE_CONFIG_DIR` 时来源为该目录内的 `.claude.json`。不复制 `projects`、身份、登录、迁移、使用统计或缓存。初始化后由 Task 独立维护，不再随全局文件变化；来源文件缺失时以 `{}` 初始化，损坏或不可读时 Task 创建失败并可在修复后重试。
- 凭证共享：Claude `.credentials.json`、Codex `auth.json` 软链到用户全局配置。
- Provider 配置共享：Claude `settings.json`、agents、commands、plugins、skills，以及 Codex `config.toml`、`hooks.json`、plugins、skills，都直接软链到全局入口。
- Codex app-server 在每次非临时 thread start/resume 前自动信任继承的全局 `hooks.json` 和 `config.toml` 内联 hooks，授权记录仍写入全局配置。新 Task 的来源 key 与后续定义修改无需手动 `/hooks` 授权；保留显式禁用状态，不自动授权项目或插件来源，不打开 hooks feature 开关。旧 Codex 没有 `hooks/list` 时保留原生规则并在 Agent 日志提示；exec fallback 仍使用原生信任规则。详见 [`task-chat-send-codex`](../../weacon-agent/action-doc/task-chat-send-codex.md#全局-hooks-自动信任2026-10-14)。
- 全局 `/hooks` 的禁用记录按真实来源文件与 hook 位置同步到 Task key，禁用项不授权、不执行。Task Home 的 `weacon-global-hook-disables.json` 记录继承产生的禁用，确保全局恢复启用时只撤销这些记录，可跨重启恢复，保留 Task 原本独立的禁用状态。
- 软链配置之后发生的修改会被 Task 直接使用；`.claude.json` 白名单快照不随全局文件变化。
- 原有 Task 独立配置在下次使用该 Provider Home 时迁移为 `.task-backup`；若备份名已存在则追加数字后缀。原有 `env.json` 同样只备份、不再加载。
- session、交互状态、Chat 模型选择和其他 Weacon 运行元数据不软链，继续属于当前 Task。

## 生效时机

- 创建 Task 时建立 Claude Task Provider Home、全局配置软链和 `.claude.json` 白名单快照；Codex Home 在首次使用时建立。
- Claude Code 每轮启动新进程，下一轮会读取软链配置的最新全局内容；`.claude.json` 快照不会自动刷新。
- Codex app-server 按 Task 常驻。修改全局 Codex 配置后，需要结束当前 app-server 或重启 weacon-agent 才能完整重新加载。
- 全局 Codex hooks 的定义、启用状态和移除会在该 manager 下一次 start/resume 前检查并原生重载，不必重启。活动 turn 的 steer 与只读查询不触发此准备；其他配置仍按上述完整重载规则处理。
- 已存在的会话继续使用创建它时的 Provider Home；从全局目录迁入 Weacon 前创建的历史会话仍使用原全局 Home，以保证可以恢复。

不要把 token、Cookie 或私钥写进会进入 Git 的文件。Provider Home 和 Task Home 都位于用户主目录，不属于任务 worktree。

## 个人 API 选择后的 Codex LiteLLM 配置

在个人设置启用自定义 Key 并为 Chat 选择对应模型后，Agent 使用当前 Task 下该 Chat
独立的 `sessions/codex/personal-api/<chatId>/` 作为 CODEX_HOME；该目录的 config.toml
是全局配置的副本，原全局文件及同 Task 的原来源会话不被修改。

Agent 自动写入所选模型、`model_provider="litellm"`、服务商 Base URL、Responses
协议、`supports_websockets=false` 与 `env_key="LITELLM_API_KEY"`，并生成
`model_catalog.json`。Key 只进入该 Codex 子进程的环境，不需要改 `.bashrc/.zshrc`。
平台只通过绑定 Agent 的配置接口提供所选 Key，不再作为推理代理。

请求 header 固定包含 `x-model-max-output-tokens: 32000`；`x-pass-extra` 的 JSON
session_id 使用当前 Weacon chatId。关闭个人 API 会阻止新轮次，已启动的直连进程
可完成当前轮次。不同 Provider/Key 版本仍通过可读摘要新建 Chat。

该能力要求 Platform 和 personalApi:2 的新 Agent；CLI 无改动。旧代理端点返回 410，
不再签发一小时推理票据或读写压缩来源 hash。迁移文件 062 保持原样，无新增 SQL 字段。
配置生效以本 Chat 下一轮启动为准；直接修改全局 config 不会覆盖 Chat 的所选模型来源。
