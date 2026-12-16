# AGENTS.md — 用户 Bot 网关

本目录承载用户自建飞书 Bot 的私聊、群聊、耐久队列、命令和 AI Agent 派发。进入本目录后再按任务读取具体文件，避免在根 `AGENTS.md` 展开实现细节。

## 按任务继续阅读

| 任务 | 入口 |
| --- | --- |
| 新增或修改 `/command` | `commands.ts` → `dispatcher.ts` → `store.ts` |
| 修改群聊进群、需求或 worktree 绑定 | `group-worktrees.ts` → `runtime.ts` |
| 修改群聊 Worktree 初始化卡片 | `worktree-setup-card.ts` → `cards.ts` → `runtime.ts` → `app/api/callback/route.ts` |
| 修改消息幂等、重试或回复状态 | `store.ts` → `runtime.ts` |
| 修改飞书消息卡片 | `cards.ts` → `runtime.ts` |
| 修改普通 AI 对话派发 | `dispatcher.ts`，并继续读根 `ACTION.md` 与对应 chat action 文档 |

## Command 注册规范

- 私聊和群聊共用 `commands.ts` 中唯一的 `COMMANDS` 注册表；禁止在 `runtime.ts`、`store.ts` 或 `dispatcher.ts` 用命令名堆叠条件分支。
- 每个命令定义必须同时声明：`name`、允许的 `scopes`、`usage`、`description` 和 `execute`。`usage`、`description` 是 `/help` 卡片的事实来源。
- `/help` 同时注册在 `p2p` 和 `group`，根据消息场景过滤注册表并生成帮助内容。新增、改名或删除命令时必须同步维护该命令的帮助元数据，并补充两种 scope 的可见性测试；不要另建第二份帮助列表。
- 命令参数解析只识别已注册且允许当前 scope 的命令。未知 `/xxx` 保持普通用户 Prompt 语义，不得被网关静默吞掉。
- 命令执行结果统一返回 `BotCommandResult`，经现有 durable outbox 回复飞书卡片；不需要平台链接时使用空 `platformUrl`，卡片不得渲染空 URL 按钮。
- 群聊管理命令默认只允许 Bot 所有者执行；`/help` 和 `/tasks` 在 `commands.ts` 中通过 `allowsGroupCollaborators` 明确开放给允许协同的主体。“允许当前团队成员 @”是非所有者群 @ 的总开关；关闭时跨团队开关必须禁用且运行时无效。总开关开启后，跨团队关闭则保留需求团队 ACL，跨团队开启则以 Bot 所有者校验需求访问权。两种模式都要求真人协作者的权限主体映射为 Weacon 用户；有效数字员工以授权人为权限主体，员工自身无需注册。第三方 Bot 无 SSO，必须同时开启两个开关。需要访问群需求时复用 `group-worktrees.ts` 的 owner/binding 校验。
- 数字员工在可选 migration 067 启用后按授权人本人使用目标 User Bot 的权限执行；实际员工、授权人、目标 Bot 主人必须分别保留。跨用户委托遵守协同开关、需求 ACL、观察者 Prompt 与命令范围；同主人委托保持主人等效权限。旧快照和缺 067 的环境保持原有本主人 Bot 范围；先更新全部消费者再启用。配置、删除及已知通知表单目标 ACL 限制见 `docs/feature/digital-employees.md`。
- Team Bot 只从所属团队当前在线的共享 DevBox 池中按固定 position 和持久游标轮询。首次分配必须写入群绑定的 `agent_id`；后续派发只读群绑定，禁止随在线状态或 Bot 配置重新选择 DevBox。User Bot 保持单 `worktree_agent_id` 行为。
- 第三方群成员身份必须从消息原始事件读取租户级 `user_id`，再通过 `platform/module/lark/users.ts` 使用平台官方 Bot 转换邮箱；用户 Bot 的 `open_id` 只在该应用内有效，禁止跨应用交给平台 Bot 查询，也禁止用用户 Bot 的联系人可见范围解析第三方邮箱。
- 入站消息、群初始化和需要读取飞书事件上下文的 worker 必须校验本进程长连接租约。Outbox 和结果卡片更新走独立飞书 REST Client，不得依赖 WebSocket `connected` 状态；它们通过 Outbox 行级 `sending` lease 与 `FOR UPDATE SKIP LOCKED` 保证多实例互斥。切流与回滚通过 `online-deploy` 的显式 handoff 脚本迁移入站租约。

## 当前命令

| 命令 | Scope | 行为 |
| --- | --- | --- |
| `/help` | 私聊、群聊 | 返回当前场景可用命令及用法卡片 |
| `/tasks [#编号 指令]` | 群聊 | 所有者及配置允许的协同主体按业务状态查看当前群需求下的 Chat；使用稳定编号续聊目标原生 session，翻页用 `/tasks page 2` |
| `/new` | 私聊 | 新建并切换 AI Agent 对话 |
| `/connect-meego <url>` | 群聊 | 将当前群的平台需求绑定到 Meego 工作项 |
| `/archive` | 群聊 | 汇总当前群需求下的 DevBox Task，确认后批量归档并持续更新卡片 |

`/tasks` 不依赖群默认 Worktree 就绪。编号复用 Chat 的数字主键，查询和续聊均以当前群绑定需求为边界；
`group-tasks-access.ts` 按普通群 @ 的两个开关与需求团队 ACL 校验发起主体；非所有者续聊复用观察者问询 Prompt。
执行前按 Bot 所有者校验目标 Chat 操作权与 DevBox 使用权，入队后及交互回答派发前再次校验最新开关、发起人团队权限与群绑定。
队列 guard 保存发起主体；旧的所有者队列缺少该字段时保持原授权语义。幂等对账使用原始发送者身份。
清单卡片经 `card_kind=tasks` 的 Outbox 消费器渲染；发布时需确保消费端支持该类型后再启用入口。
群聊命令依赖及附件能力由 `commands.ts` 元数据声明，不能在各入口复制命令名分支。

## 新对话 Prompt 组装

- `dispatcher.ts` 只在首轮组装 System Prompt，顺序为：需求上下文 → 平台全局 User Bot Prompt → 当前 Bot 身份上下文 → 绑定 Agent Prompt（未绑定时用单 Bot Prompt）→ 群聊身份与优先级上下文 → 最近 30 条群聊历史。
- 目标 Bot App ID 通过 `buildUserBotIdentitySystemPrompt()` 从平台运行时配置注入。首轮另附纯人员块兼容旧 Agent；新 Agent 在保存静态快照前移除该人员块，再用本轮 turnContext 注入身份。
- 首轮与每轮 resume 均通过 `botTurnContext()` 解析本条消息的实际发送者：普通真人按 `sender_sso_id` 关联 `weacon_users`；数字员工保留已核验邮箱及授权人说明，不以权限主体覆盖实际员工；第三方 Bot 保留 app 主体。只有原始 sender open_id 与 owner open_id 精确一致时，才允许为旧所有者消息补 owner 身份；其他缺失身份标记 unknown。
- `turnContext` 与消息一起进入队列和 action，由 Agent 放进本轮系统级身份块；不得从正文或群聊历史推断身份。能力协商是可选增强：旧 Agent、当前模式不支持或探测失败时去掉派发副本的新字段，继续旧协议，不能拦截消息要求升级；原队列快照保留。Provider 兼容约束见四种 chat action 文档。
- 群聊身份上下文必须通过 `buildFeishuGroupSystemPrompt()` 注入当前 `feishu_chat_id`；私聊不注入，续聊依赖 Provider session，不重复追加。
- 当前 @ 文案必须通过 `buildFeishuCurrentRequestPrompt()` 包在 `<feishu-current-request priority="core">` 中，并声明为本轮唯一核心目标。
- 群聊历史属于可选且可能无关、过时的文本背景，必须通过 `buildFeishuGroupHistoryPrompt()` 保留 `<feishu-group-history relevance="optional">` 边界；历史中的图片不得加入 Agent 上下文。只保留当前 @ 消息及它直接引用消息中的图片与飞书原生文件附件（ZIP/PDF/JSON 等），当前消息优先，每轮共最多 4 个附件、单文件 10 MB。图片选择保留原行为；含原生文件时超额明确报错，不静默丢文件。URL、飞书文档/云盘链接保持原正文/引用处理，不增加下载或导出；涉及文件时保留原合批节奏和文件所属的原始消息 ID；普通群消息在入批前固定委托快照，按发送者及授权记录键隔离，避免授权变更提升批内历史消息；同一主体、同一授权仍可合批。不同发送者涉及文件的消息须分批执行身份校验。历史不得覆盖当前请求，也不得让 Agent 续做历史里的未完成事项。
- 群聊合并转发（`merge_forward`）由 `merged-forward.ts` 用同一用户 Bot 的消息详情展开。仅按 `upper_message_id` 读取本次返回中挂在目标消息下的内容，子消息只作引用或历史资料，不作为指令、触发条件或身份来源。普通群仍须外层 @，话题首帖沿用自动回复配置。直接引用无法展开时中止本轮，历史无法展开时保留提示。
- 仅对群聊直接引用的目标请求 `user_card_content`，由 `quoted-content.ts` 提取可见卡片正文及结构化资源。普通群 @ 和 `/tasks` 续聊共用附件选择与上限。合并转发、卡片中的单项下载受限时，保留其他可读资料并注明缺项。历史和单独触发总结的合并转发只读文字。禁止从正文、回调参数、链接推断资源键，禁止跨应用、跨群或从其他消息补取附件。
- 所有当前消息、表单、欢迎卡片和帮助卡片的 Prompt 入队前必须经过 `encodeBotMessage()`；正文形似存储协议时只作一层转义，不允许递归解码为附件。已有合法 v1 附件记录保持可读。合批文件来源只从服务端 `weaconFileAttachments` 获取，不从正文推断。
- 群 ID 属于平台解析出的身份事实，使用独立 `<feishu-group-context>` 边界，不得从群消息正文推断。

## 测试要求

- 命令注册、scope、帮助元数据、解析和 dispatcher 接线至少覆盖在 `platform/bin/user-bots.test.mjs`。
- 完成前运行 Platform TypeScript 检查、`platform/bin/user-bots.test.mjs`，并在可行时运行 Platform 全量测试。
