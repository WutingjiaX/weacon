# Weacon Agent

每台设备运行一个本地 Agent，管理工作目录、任务、脚本、AI 对话和终端。常规安装使用 [Weacon CLI](../weacon-cli/README.md)，由 supervisor 保活。以下命令在仓库根目录运行。

```sh
pnpm install --frozen-lockfile
pnpm run build:agent
export PATH="$PWD/scripts/bin:$PATH"
weacon-cli start -b http://127.0.0.1:4600/weacon --ws --prompt-auth
weacon-agent --help
```

跨机器连接时使用部署者提供的 HTTPS URL。需要调试前台进程时，可通过私密环境传入 `WEACON_AUTH` 和 `WEACON_URL`，单独运行 `weacon-agent start --ws`。前台进程不支持 supervisor 更新。设备标识、控制文件和任务数据存放在 `~/.weacon` 下，重启时复用标识。

## 网络和日志

出站 WebSocket 模式将设备 HTTP 服务绑定到回环地址。直连模式允许平台访问设备端口，默认首选 51888，必须限制在可信网络中。每个 `POST /action` 请求都要提供 `Authorization: Bearer <设备绑定密钥>`。缺失、无效或未绑定的凭据均返回 401。操作可以运行本地命令，请勿将设备端口开放给公网。

- 轻量健康探测使用 `GET /health`。可在设备本机执行 `curl -fsS http://127.0.0.1:51888/health`，端口以实际启动日志为准。
- 执行记录保存在 `~/.weacon/agent-log/`，异步结果通过本地 outbox 可靠回调，平台维护执行索引和通知。
- [Action 索引](../ACTION.md) 列出了支持的操作。[单项契约](action-doc/) 说明载荷、结果和通知语义。
- 下列命令中的机器人、消息和公开导出功能须由平台管理员[显式配置](../docs/integrations.md)。

## Notify the current developer

`notify` defaults to the developer who owns this bound agent. Authorized senders
can explicitly target account emails through the Platform Bot:

```bash
weacon-agent notify "部署完成，请验收" --targetUsersEmail alice@example.com bob@example.com --json
weacon-agent notify-status --event-id <eventId-from-notify> --json
```

An updated resident Agent and Platform migration 066 are required. Super admins
manage the sender whitelist under 主 Bot 通知权限; unlisted senders are asked to
contact 平台管理员. Target emails accept spaces or commas (at most 50), default to the
`bot` channel, and cannot be combined with User Bot, group, or form parameters.
The authenticated connection comes from the resident Agent; `--weacon-url`
overrides are not supported in this mode.
`queued` means accepted for delivery; query status after a lost response instead
of sending a new notification. Retries keep the event ID and skip successful
recipients. Pending sends expire after 10 minutes; receipts are kept for 7 days.

```bash
# Platform bell + Lark bot (default)
weacon-agent notify "Deployment finished; ready for acceptance"

# Platform bell only
weacon-agent notify "Build finished" --channel platform

# Customize presentation
weacon-agent notify "Tests failed; inspect the log" \
  --title "Test failure" \
  --level error

# Use an owner-bound User Bot (app ID); omit --groupid for an owner DM
weacon-agent notify "Deployment finished" --channel bot \
  --botid cli_a0123456789 --groupid oc_a0123456789

# Structured form; version 1 continues the specified Weacon Chat
weacon-agent notify "Please provide the weather" --channel bot \
  --botid cli_a0123456789 --groupid oc_a0123456789 --chatid chat_a0123456789 \
  --form-json '{"version":1,"fields":[{"key":"weather","label":"Weather","type":"input"}],"prompt":{"template":"Weather: {{weather.value}}"}}'
```

Channels are `all` (default), `platform`, and `bot`; levels are `info`,
`success`, `warning`, and `error`. Use `--json` for script-readable delivery
status. A network failure leaves the event in `~/.weacon/callback-outbox/` for
the resident agent to retry.

`--botid` selects a User Bot already bound to this agent's owner in Weacon
Platform. `--groupid` is optional and requires `--botid`: when present the card
is sent to that Lark group chat; otherwise the User Bot sends it to the owner in
a private chat. `--botid` cannot be combined with `--channel platform`.

`--form-json` receives the structured schema directly and never accepts a form
file path. It requires `--channel bot`, `--botid`, `--groupid`, and `--chatid`.
Form DSL v2 `submit_prompt` actions accept `conversationKind: "resume_chat"`
(the default) or `conversationKind: "new_chat"`. A card may include both buttons
so the user can either continue `--chatid` or create a new Chat in the same Task
with the same Agent and provider.

Card presentation supports `--header-color <color>`, `--subtitle <text>`,
`--body-format <markdown|plain>`, and `--ui-json '<json>'`. Explicit flags override
matching JSON fields; omitted fields retain their defaults. For example:

```bash
weacon-agent notify "Deployment finished" --channel bot \
  --title "Release ready" --level success --header-color purple \
  --ui-json '{"header":{"subtitle":"Staging","tags":[{"text":"Review","color":"orange"}]},"body":{"format":"plain","size":"large","align":"center"}}'
```

UI settings apply to ordinary and interactive cards. Body styles affect only the
message, not source attribution or form controls. `--channel platform` rejects
UI options; `all` styles only the Bot card. Plain mode renders native plain text;
Markdown remains the default. Unknown fields and invalid combinations are
rejected. Full field enums, limits and icon examples are documented in
[`lark-bot-notify.md`](managed-skills/weacon-cli/references/lark-bot-notify.md#card-appearance).
Deploy the updated Platform before installing the new Agent to use these styles;
older Platforms ignore the new `ui` payload. No database migration is required.

## Bot 历史上下文

在 Bot 来源的 Weacon Chat 中使用：

```bash
weacon-agent bot-context list --query '需求关键词' --limit 50 --json
weacon-agent bot-context grep --pattern '压缩' --pattern '模型' --match any --json
weacon-agent bot-context download --session SESSION_ID --provider codex --chat CHAT_ID --snapshot-id SNAPSHOT_ID --json
weacon-agent bot-context download --chat CHAT_ID_A --chat CHAT_ID_B --json
```

`list` 按创建时间倒序返回当前 Bot 的授权群聊历史元数据，支持时间、群、需求筛选及游标翻页。
`grep` 在源开发机搜索五 Provider 的正文，返回有界片段、Session ID、来源和快照标识；
AI 先挑片段，再用 `download --snapshot-id` 核对同版本原文。支持任一/全部词、角色、忽略大小写、
异步等待和分页续扫；失败及扫描缺口单独报告。搜索状态保留 15 分钟，过期明确失败。
`download` 批量下载原生 session 到当前 Chat 工作目录的 `.weacon-context/bot-history/`，
返回逐项结果和 manifest 路径。原文不输出到终端。普通平台 Chat 不提供此能力；
官方 `weacon-bot-context` Skill 仅向 Bot Chat 注入。
启用、历史回填及权限说明见 [`bot-context.md`](../docs/guidance/bot-context.md)。

## Antigravity 网页对话

开发机自行安装官方 Antigravity CLI，并运行 `agy` 或 `agy acp --login` 登录。
Agent 通过 `agy acp --dangerously-skip-permissions` 托管普通网页对话，默认全部权限；
也可使用原生 Gemini API Key / Google Cloud 认证环境。`WEACON_ANTIGRAVITY_CLI`
可指定可执行路径，未指定时从 PATH 和标准用户 `~/.local/bin` 查找 `agy`。
首轮前通过 `agy models` 获取模型及强度，未选择或目录不可用时使用原生默认模型。会话建立后使用 ACP 原生选项。支持文本、附件、普通问答、
排队、停止、分享续聊及基本历史；引导、Fork、Shell Resume 和平台 Subchat 暂未开放。
原生存储由 CLI 管理，Task 内登记与事件投影不是原生导出文件。
删除已建立原生会话的托管对话需要支持 `agy conversations clean` 的 Antigravity CLI 1.5.19 或更高版本。
先部署 Platform，再发布并升级 Agent；无需更新 weacon-cli 或数据库。
完整协议见 [`task-chat-send-antigravity`](action-doc/task-chat-send-antigravity.md)。

## Build

```bash
pnpm --filter @weacon/weacon-agent build   # 在仓库根目录执行；tsc → dist/
```

### 官方 Skill 分发

Agent 启动时向 Claude Code、Codex、TraeX、Pi、DSH 的用户级 Skill 目录同步唯一的
`weacon-cli` 全局入口。Agent 配置管理、对话操作、本地 Agent、定时任务、飞书通知、业务状态的操作文档位于
`weacon-cli/references/*.md`，由入口按请求读取，不注册为独立 Skill。
`weacon-agent plugin install` 使用同一完整文件包；更新任意子文档会更新整包 hash，缺失文档可检测并修复。
新入口完整安装成功后才清理 Weacon 托管的旧入口，保留用户自有目录；旧独立 Skill 显式调用改用 `weacon-cli`。
`weacon-bot-context` 仍仅向 Bot 来源 Chat 注入。

升级并重启常驻 Agent 后同步；已有原生会话需重新打开以刷新 Skill 列表。
本次路由分发仅需更新 weacon-agent，无需更新 Platform、weacon-cli npm 包或数据库。
修改能力描述后在仓库根目录运行 `pnpm --filter @weacon/weacon-agent skills:sync`；build/test 自动检查入口 description 和路由表覆盖全部子文档。

### Update Chat business status

Inside a Weacon Task chat, explicitly set a Chat's workflow status:

```bash
weacon-agent chat status --chat-id "<weacon-chat-id>" --status in_review --json
```

Supported values: `backlog`, `todo`, `in_progress`, `in_review`, `done`, `blocked`.
The current Chat ID comes from the platform-provided `weacon-chat-context`; the CLI
uses local Task context and keeps the Agent binding credential inside the resident
Agent. `done` means human acceptance. Platform automatically sets `in_progress`
when a turn starts and `in_review` on successful completion; failure or interruption
does not advance the Chat to review. Runtime running/idle/stale still comes from
the Agent lease. The packaged
business-status reference is loaded by the `weacon-cli` Skill.
Deploy Platform with migration `058_chat_status.sql` before upgrading the Agent.

## 创建需求和 Task

```bash
weacon-agent requirement list --team-id 55 --json
weacon-agent requirement create --team-id 55 --name '排查构建' --json
weacon-agent requirement create --team-id 55 --meego-url "$MEEGO_URL" --name '排查构建' --json
weacon-agent requirement link-meego --team-id 55 --requirement-id 123 --meego-url "$MEEGO_URL" --json
weacon-agent task create --team-id 55 --requirement-id 123 --name '复现问题' --repo app:main --json
weacon-agent task create --team-id 55 --meego-url "$MEEGO_URL" --requirement-name '排查构建' --name '复现问题' --json
```

Meego 链接由 Platform 解析，不调用 Meego 插件。已有关联时直接复用；新建时填写需求名称，
按 `requirement list` 的 `associationFields` 补齐 `--associations-json`。手填关联不用于按 Meego ID 路由通知。
调用机为默认目标，可用 `--devbox` 指定获授权的开发机。工作区异步创建，`accepted` 表示已接收。
写命令可传 `--request-id <uuid>`，重试须保留原请求 ID 和参数。权限、团队字段、仓库和派单操作见
[需求与 Task](managed-skills/weacon-cli/references/workspace.md) 和
[Orchestrator](managed-skills/weacon-cli/references/orchestrator.md)。
上线先运行 Platform 迁移至 085，切换队列消费者到协议 12，再升级调用端常驻 weacon-agent。

共享 Agent 在同一研发 Task 新建独立 Chat 时用 `weacon-agent orchestrator dispatch-agent`，
携带 `--requirement-id` 和 `--task <完整 ID>` 或 `--from-request <原派单 UUID>`，保留原总 Chat。
每次由执行 DevBox 的机主审批。`plan-agent` 可预览机主，使用 `--approval-version` 绑定预览结果。无需修改 Agent 的默认绑定，目标不可用时不自动新建 Task。
完整参数、权限和回执见 [Orchestrator](managed-skills/weacon-cli/references/orchestrator.md)。

## Create a Chat in an existing Task

`weacon-agent chat targets --json` lists accessible DevBoxes and ready Tasks.
Use `weacon-agent chat create --task <task-id-or-url> --provider codex --json` to
create an empty Chat, including in a Task on another authorized DevBox on the same
Platform. `--devbox <id>` verifies the target Task's DevBox, and `--title` is optional.
The result includes `chatId` and `chatUrl`. The selected Provider starts on the first send.
A managed Chat can use its current Task and Provider as defaults. That includes
turns started from queued messages or message cards. The Platform verifies the
source Chat and checks target access for the invoking DevBox's bound user.
Keep the UUID on an uncertain response and use `chat receipt --request-id <uuid>`
without a Chat target to look up creation and safely reuse the same UUID.
This uses the existing chat sharing schema (063). Upgrade the Platform before
the invoking weacon-agent.

Use `--agent-id` to create a Chat bound to an existing Weacon Agent:

```bash
weacon-agent chat create --task <task-id-or-url> --agent-id 42 --json
weacon-agent chat create --task <task-id-or-url> --agent-id 108 --scope team --team-id 12 --json
```

`--scope` defaults to `personal`. The Platform resolves the selected Weacon Agent,
uses its default AI Agent, and binds the Chat so it appears in that Agent's
conversation list. Omit `--provider` for this form. A managed Chat records the
source of creation and can omit `--task` to use its current Task. An authorized host
or the DevBox owner's private managed Task Chat can create an Agent Chat where the
owner has access to the target Task and configuration. The target DevBox needs
support for Agent Chat assets and the selected AI Agent. Upgrade the Platform
before the invoking weacon-agent; the feature uses the existing schemas for Agent
Chat bindings (075) and Chat creation links (079).

## Continue and control an existing Chat

The `chat` commands operate on an existing Chat through the running local Agent.

Targets accept a full Weacon Chat URL or an exact native session ID (Claude Code, Codex, TraeX, etc.).
The Platform resolves session IDs across DevBoxes and verifies that the target
Chat belongs to the calling DevBox's bound Weacon account.
Bare legacy Chat IDs remain compatible; ambiguous IDs require an explicit Chat URL.
Upgrade Platform before the consuming Agent; old Platforms reject the new `sessionId` field.


```bash
weacon-agent chat read --chat <session-id-or-url> --output ./sessions --json
weacon-agent chat send --chat <session-id-or-url> --text "Continue implementation" --json
printf 'Run tests after the current work' | weacon-agent chat queue add --chat <chat-id> --stdin --json
weacon-agent chat queue list --chat <chat-id> --json
weacon-agent chat queue cancel --chat <chat-id> --message-id <queue-message-id> --json
weacon-agent chat steer --chat <chat-id> --text "Prioritize the login issue" --json
weacon-agent chat stop --chat <chat-id> --json
weacon-agent chat inspect --chat <session-id-or-url> --json
weacon-agent chat receipt --chat <chat-id> --request-id <original-uuid> --json
```

`read` uses the same session preparation as a web @Chat after checking ownership.
It writes private main/subchat JSONL snapshots and `session-index.json` into a fresh
batch under the required output directory. The JSON result provides `indexPath`,
per-session paths, hashes, snapshot times and explicit no-session/failed gaps.
It never sends a prompt or requires shared continuation to be enabled. Read the
index and ready session files before deciding how to continue an idle Chat.
Running sessions are fixed byte-prefix snapshots, and may end mid-event. Large
cross-device preparation has a 15-minute timeout; prior batches are never reused
as a fresh answer after an error. Platform and consuming Agent must both support
`read`. Antigravity sources with a visible text history produce a read-only
message JSONL snapshot and require updated Agents on both devices.

For DSH, install the isolated runtime explicitly with `weacon-cli setup --dsh`.
Each Chat owns its DSH home; each turn starts a native SDK process and subsequent
turns resume its native session. Models and credentials use the device's
`~/.dsh/cordis.patch.yml` and native credential store. Questions, one-operation
approvals, images, plan mode and compaction are supported; steering, Fork and
Shell resume commands are unavailable.

DSH snapshots use `dsh-bundle-v1` NDJSON, including native descendants and binary
attachment chunks. They are read-only exports, not resumable native files.
Decode a downloaded snapshot locally without a DSH runtime:

```bash
weacon-agent chat unpack --file ./session.dsh.jsonl --output ./sessions
```

Read the returned `indexPath`, then the indexed session and attachment paths.
Each invocation creates a private batch and checks event order, counts and
attachment hashes. A running Chat's sessions are captured independently at their
committed prefixes; the bundle is not a single atomic snapshot of all sessions.

`send` starts when idle or appends behind existing work. `queue add` always persists
the input in the queue. `steer` only targets the current active run and rejects
unsupported providers; `stop` follows the same behavior as the web interface.
Commands return after acceptance, without waiting for the model to finish.

A receipt confirmed as rejected before queue dispatch permanently closes that
logical request. To try again, restore its draft and submit with a new request ID.
The web queue's Retry button returns an explicit explanation for a closed CLI
request. If a dispatch attempt is already recorded, cancellation keeps the
receipt unknown and never authorizes resending with a new ID.

Text commands require exactly one of `--text` or `--stdin`. Mutations accept
`--request-id <uuid>`; if omitted, the command generates and returns one. On
`pending`, `unknown`, or a failed HTTP exchange, query `receipt` with that ID
before retrying. The CLI never resends automatically, prints the complete result
with `--json`, and exits nonzero unless the operation is confirmed successful.

Chat URLs must use the connected Platform's origin and base path, such as
`https://host/weacon/tasks?task=<task-id>&chat=<chat-id>`. The URL only identifies
the Chat; requests always go to the configured Platform endpoint. Redirects are
not followed with credentials.

Host commands authenticate through the local control file. Commands inside a
Provider use the opaque Task context token. The binding credential stays in the
resident Agent. Both call paths use the same bound account and can operate its
Chats across Tasks and DevBoxes, subject to the operation's runtime checks.
Shared continuation governs browser visitors. This ownership rule takes effect
on the Platform. Upgrade the Agent to receive the matching Skill documentation.

The `weacon-cli` Skill uses `weacon-agent chat read` with the current device and user authorization.
Only deployments explicitly enabling public exports support unauthenticated downloads.
Use the URL of your own platform and keep exported files private.

## 立即触发定时任务

在 Weacon Task 对话上下文中，按已保存配置额外执行一次：

```bash
weacon-agent schedule trigger <schedule-id> --request-id <uuid> --json
```

`--request-id` 可省略自动生成；网络失败后应复用原 ID 重试。返回 `runId`、
`status`、`scheduleId` 与 `requestId`，表示已受理，执行结果查看平台执行历史。
停用和已经执行过的一次性任务也支持；手动触发保留原启停状态、下次时间和一次性计划。
同一任务已有未结束的手动运行时拒绝新请求。平台需先应用 migration 062；
CLI 入口调用已安装的新版 weacon-agent，不启动、更新或重启 supervisor。

## 从对话 URL 或 session ID 下载原生 session

**默认关闭。** 管理员显式设置 `WEACON_PUBLIC_SESSION_EXPORTS=1` 后，任何持有对话链接或原生 session ID 的人都可下载原生文件，无需登录。常规使用请在已授权设备上运行 `weacon-agent chat read`。
下载使用 Agent 包中的一次性命令，不要求启动本机常驻 Agent 或 supervisor；既有公开下载来源范围保持不变。
完整 URL 自带平台地址；session ID 使用 `--session-id`，并通过 `--weacon-url` 或已有
`WEACON_URL` 指定平台 base URL，不读取本机连接文件或根据 cwd 猜平台。
ID 精确定位支持已登记的 Claude Code、Codex、TraeX、Pi、DSH 原生 ID，兼容旧裸 Chat ID；
查无结果或多重匹配明确失败，歧义时使用完整 Chat URL。
源开发机需在线且 Agent 支持新的 session 下载协议；Platform 与源 Agent 均需升级。

`--output` 输出父目录为可选；省略或传空白值时，默认使用系统临时目录。显式指定的目录不可写时会报错。
如需将文件保存在当前 Task 下，可显式指定输出目录
`~/.weacon/tasks/<当前 Task ID>/downloads/sessions`。URL 中的 Task ID 仅标识下载来源。
下载命令不根据 URL 或当前工作目录推测当前 Task；也可以直接省略输出目录，使用系统临时目录。
Task 下载目录与 `worktree`、原生 `sessions` 同级，不进入仓库；归档保留，删除 Task 时随任务目录清理。

```bash
# 不指定目录，默认保存到系统临时目录中的独立批次
weacon-agent download-session --url '<URL>'

# 原生 session ID；可重复 --session-id，也可与 URL 混合
weacon-agent download-session --session-id '<SESSION_ID>' --weacon-url 'https://host/weacon' --output ./sessions --json

# 写入当前 Task 的下载目录，替换 CURRENT_TASK_ID；URL 必须加引号
weacon-agent download-session --url 'https://weacon.example.test/weacon/tasks?task=<taskId>&chat=<chatId>' --output "$HOME/.weacon/tasks/CURRENT_TASK_ID/downloads/sessions"

# 指定输出父目录；每次执行仍创建独立批次目录，避免覆盖
weacon-agent download-session --url '<URL1>' --url '<URL2>' -o ./sessions

# 每行一个链接，忽略空行与 # 注释；支持与 --url 合并输入
weacon-agent download-session --url-file ./urls.txt --output ./sessions --concurrency 3 --json
```

文件位于 `<批次目录>/<平台地址hash>/<taskId>/<chatId>/session.jsonl`，同一平台下相同
task/chat 去重，不同平台相同 ID 相互隔离。批次根目录的 `manifest.json` 保存每项来源、
Provider、sessionId、快照时间、字节数、SHA-256、成功路径或失败原因；ID 输入还保留
`requestedSessionId`，成功解析后记录真实 Task/Chat 与规范 URL。`--json` 将该清单
作为 stdout 的唯一 JSON 输出。文件权限为 `0600`，新建目录为 `0700`。
下载中的 `.part`、最终 JSONL 和清单都写在输出目录下，不经系统 tmp 中转。

支持 Claude Code、Codex、TraeX、Pi 的原生主 session JSONL；平台独立子会话需另传其 URL 或 ID。
DSH 使用现有 `session.dsh.jsonl` 完整只读 bundle，包含其原生后代及附件。
**session 文件总大小无业务上限**；源 Agent 异步固定快照，Platform/Agent 下载命令流式传输与写盘，
每块有界。运行中会话导出的是当时的原始字节前缀，可能包含未写完的末行或未结束轮次。

网络中断最多重试 2 次，通过 Range 继续同一快照；快照失效时重新生成并从头下载。
续传限本次命令内，不支持跨命令恢复。校验大小与 SHA-256 后才提交最终文件。
单项失败不影响其他项；Ctrl+C 保留已完成文件、取消剩余项并清理临时文件。
退出码：全部成功 `0`，有失败项 `1`，批次初始化/参数错误 `2`，用户中断 `130`。
没有整体下载总时限，连接/无数据超时会重试；磁盘不足等实际资源错误明确失败。

原有 URL 下载协议继续兼容。session ID 下载需先部署支持公开 GET 身份解析的 Platform，
再更新 weacon-agent（包含下载命令与 Skill）。Agent chat 的读取、控制与鉴权协议保持原状。


## 本地终端插件命令

```bash
weacon-agent plugin install --provider codex
weacon-agent plugin status --json
weacon-agent plugin doctor --provider traex
weacon-agent plugin uninstall --provider codex
```

这些入口与平台远程安装共用 Agent 包内的 `plugin-core`，仍需已绑定的常驻 Agent 在线。
Provider 配置、ownership marker、文件锁和原生信任边界保持不变；不会代写信任记录。
旧 `weacon-cli plugin ...` 在更新 CLI 后透传到这里，业务更新只需发布 Agent。

## 个人与团队 Agent 配置

AI 使用 `weacon-cli` Skill 按需读取 [agent-config 操作文档](managed-skills/weacon-cli/references/agent-config.md)，
覆盖以下命令、权限、快照、并发冲突与生效规则；它不作为另一个全局 Skill 注册。

`agent-config` 管理以根 UTF-8 `AGENTS.md` 为入口的完整文件资产树，支持任意目录、扩展名和二进制文件。默认个人空间；团队操作显式指定
`--scope team --team-id <ID>`。配置权限和团队成员资格由 Platform 校验。

```bash
weacon-agent agent-config context --json
weacon-agent agent-config list --scope team --team-id 12 --json
weacon-agent agent-config create --name '研发 Agent' --default-provider codex --json
weacon-agent agent-config update 108 --scope team --team-id 12 --default-provider pi --json
weacon-agent agent-config import-from-personal 42 --team-id 12 --name '团队研发 Agent' --json
weacon-agent agent-config pull 108 --scope team --team-id 12 --out ./team-agent --json
# 编辑 team-agent/AGENTS.md 和 team-agent/skills/ 后：
weacon-agent agent-config validate --from ./team-agent --json
weacon-agent agent-config diff --from ./team-agent --json
weacon-agent agent-config apply --from ./team-agent --json
weacon-agent agent-config files put 108 skills/review/SKILL.md --content-file ./SKILL.md --scope team --team-id 12 --json
weacon-agent agent-config export 108 --scope team --team-id 12 --out ./team-agent.zip --json
```

`pull` 保存完整资产树，同步身份与基线版本写到目录旁的 `<输出目录>.weacon-agent-sync.json`（ZIP 使用 comment）；`apply` 检查该版本，冲突返回
`CONFIG_CHANGED`，需重新拉取并合并。默认保留远端独有文件，删除须显式使用
`--prune` 或 `files remove`。输出目录或 ZIP 必须尚不存在；导入拒绝符号链接、
路径穿越和超限内容。根 `AGENTS.md` 和每个资产文件上限 10 MiB，资产最多 2000 个文件、
合计 50 MiB；ZIP 上限 100 MiB，支持压缩整个 Agent 目录，完整保留入口目录内所有文件；优先顶层入口，否则唯一最浅入口，多入口歧义报错，嵌套 AGENTS.md 保留。
`--content-file -` 支持原始字节 stdin；`files get --out <文件>` 可下载二进制原文件。
新文件资产使用既有 JSON 列的 format:2 包，全部 Platform 消费者须先更新，再升级 weacon-agent。
旧 skills 配置兼容，新资产派发要求 agentAssets:1；新格式存在时不可直接回退旧 Platform。无需升级 weacon-cli supervisor。

支持 `create/update/rename/delete`、`files list/get/put/remove/move`、`import/export`、
`usage`、`bind/unbind` 和个人配置的 `share/revoke-share/unlink/fork`。
默认 AI Agent 可通过 `get --json` 读取。新建时可用 `--default-provider` 指定，已有配置可用 `update` 修改。
该偏好用于新建 Agent 对话，需要支持迁移 077 的 Platform 和新版常驻 weacon-agent。
绑定使用 `bind <配置ID> --bot-id <BotID> --bot-version <当前configVersion>`，
团队配置同时指定团队作用域；`unbind` 使用相同参数，校验配置身份与 Bot 版本后解绑。
`import --from <目录或ZIP> --id <ID>` 显式覆盖已有配置；
`import --share-token <凭证> --mode snapshot|symlink` 仅导入个人空间。
个人导入团队始终复制快照，不保留可变引用；重试创建或导入时可复用 `--request-id`。

命令通过本机常驻 Agent broker 调用平台，平台凭证不会传给 AI 进程。
Task 上下文优先且失效时不回退开发机 Owner；无法证明实际操作者的 Bot 或共享对话
由平台拒绝写入。`--json` 输出单个 JSON 对象，失败包含稳定 `code` 并退出 `1`。
配置保存后供后续新会话使用，运行中会话保留初始化时的内容。
