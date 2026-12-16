# task-chat-send-antigravity

## Weacon Agent 对话（2026-12-02）

Platform 在 Agent 对话的 turn 中授权读取绑定配置，以 `taskAgentRuntime.chatScoped:true`
传输当前完整文件快照。快照以 Chat ID 和版本哈希标识，原子写入
`~/.weacon/tasks/<taskId>/agent-runtime/chats/<chatId>/<revision>/files/`。
Provider 使用同一作用域的 Skills 和运行配置，原生历史继续由现有 Task 会话路径读取。
旧的 Task 级资产包格式仍可供已有消费者使用。

显式网页 `@Agent` 首轮及结果回填携带 `agentMentionTurn:true` 和稳定
`subagentInjectionId`，沿用接收收据及 callback 对账。子对话关闭递归派发。
只有首次派发成功结果触发主对话接续，普通手动续聊按正常聊天生命周期处理。
网页发送或排队的 `@Agent` 在子会话和首次派发事务提交时解除本条消息观察到的暂停。
成功结论复用 Subagent 的持久回填记录，主会话空闲时直接起轮，忙时等待当前轮结束后再派发。
明确的首轮派发失败结束本次尝试，重发原消息会发起新的派发。结果不明确时继续对账。
直连的上述扩展字段要求 DevBox 绑定凭证，反向通道沿用机器身份。
Platform migration 075 保存默认 Provider 及对话引用，派发要求
`aiagent-capabilities.result.agentChat === 1`。

继续使用原生历史、DevBox 本地执行记录和聊天 callback/outbox。子对话及主模型的
实际完成或失败按 Provider 既有通知策略处理，派发关系与结论交付不单独推送。
Antigravity 支持显式网页派发中的父或子角色，原生 MCP 自动派发、临时对话、
平台 Subchat 工具和受限权限仍遵循 Antigravity 自身能力约束。

## 个人 Bot 的 Weacon Agent 对话（2026-12-08）

个人 Bot 在已绑定工作区的群聊新建个人或团队 Weacon Agent 对话时，Platform 在创建事务内登记
`agent-chat` 和 `source=bot` 的绑定记录，由公共聊天派发层按已登记的 Agent 与版本建立首轮快照。
Bot 网关构建群聊上下文，群绑定决定使用的 AI Agent。群工作区按仓库模板所属团队初始化，
工作区和 Weacon Agent 可以分属不同团队。Platform 始终复核 Bot 所有者对绑定 Agent 的使用权。
非所有者发起群聊须开启「允许当前团队成员 @ Bot」。团队 Agent 的发起主体须为已注册的
Weacon 用户，数字员工以授权人为权限主体。若同时开启「允许其他团队成员 @ Bot」，按 Bot
所有者校验绑定需求访问权，发起主体可以跨团队使用该 Agent。跨团队开关关闭时，发起主体仍须
通过群需求 ACL 和团队 Agent 使用权限校验。Platform 在首轮派发前复核当前开关。
明确未派发的首轮会回收预留的会话 ID。Platform 确认原轮次已接收后才允许续聊，
传输结果未知时等待原轮次回执。未应用数字员工迁移 066 的环境可继续处理普通群消息。

首轮复用 `taskAgentRuntime.chatScoped:true`，按 Chat ID 和配置版本哈希保存团队或个人的
`AGENTS.md`、文件和 Skills。System Prompt 指向该 Chat 的快照，续聊按本机 Chat 标记复用原快照。
Task 资产层的替换和清空保留 Chat 快照及其 Provider 目录。原生首轮要求
`agentAssets:1`、`agentChat:1` 和 `agentChatPreservesTaskOverlay:1`。原有 Team Bot 及历史普通 Bot Chat
沿用已有运行包路径。

Platform 对个人 Bot 新建群聊会话按绑定 DevBox 的运行能力分流。选定的 AI Agent 明确不可用时，
返回对应的不可用提示。探测超时、不可达或响应无法确认时，按暂时无法探测处理。
个人 Bot 绑定个人 Agent 时，旧端可新建 `task-chat`。支持 `agentAssets:1` 且 Task 级写入安全时，
按原路径下发完整文件。旧 Skills 协议仅接收可完整表达的文本 Skills，首轮系统提示内联 `AGENTS.md`。
额外目录、二进制文件或无法按旧协议传输的配置仍需支持相应能力。个人 Bot 使用团队 Agent 继续要求
三项能力，既有隔离快照受保护。同一飞书消息复用已登记的 Chat，按原派发回执判断未知结果。
兼容 Task 对话也须在原首轮已确认接收后，才可从网页或飞书续聊。
沿用已有 Action 协议、callback、执行记录和通知。

## 完整 Agent 文件资产（2026-12-02）

普通 turn 复用现有 action，下发包扩展为：

```ts
taskAgentRuntime?: {
  agentConfigId: number | null;
  revision: string;
  skills?: Array<{ path: string; content: string }>; // 旧版 payload 的投影；files 包不重复传输
  agentsMd?: string; // 使用 files 时必填，根入口 UTF-8 文本
  files?: Array<{ path: string; content: string; encoding?: 'base64' }>;
}
```

`files` 路径相对 Agent 根目录，不包含根 `AGENTS.md`；该入口由 `agentsMd` 提供。
支持 wiki、skills、scripts、图片、PDF 等任意目录和文件类型，嵌套 `AGENTS.md` 为普通资产；
未声明 encoding 时 content 为 UTF-8 文本，二进制使用严格 canonical base64，落盘解码为原始字节。
不要求资产目录包含 SKILL.md，不按扩展名或目录白名单裁剪。路径穿越、符号链接、重复及
文件/目录冲突仍拒绝；最多 2000 个非入口文件、单文件 10 MiB、资产合计 50 MiB，根入口另限 10 MiB。

新 Agent 在 `~/.weacon/tasks/<taskId>/agent-runtime/files/` 原子发布完整快照，包含根入口与
原始相对目录；`agent-runtime/skills/` 保留 Skills 兼容入口。manifest 位于快照外层，不占用
资产文件名。Provider overlay 继续只承载 skills 子树；其他资产由模型按完整快照路径读取。
保持 Task 级共享与后续显式选择整体替换的原有语义，不新增 Chat/Agent 隔离目录。

Platform @Agent 与 Bot 绑定都保留完整资产，队列派发继续复核权限和读取最新配置。
单个 Agent 的入口保留原始 AGENTS.md 字节；多个 Agent 的入口按名称合成一个入口。
非入口资产按根相对路径合并，同路径内容或编码冲突明确拒绝，不静默覆盖。
AGENTS.md 的现有注入字符限制及运行中拒绝直接插入规则保持不变。

任何包含 files 的完整资产包派发前必须确认 `aiagent-capabilities.result.agentAssets === 1`；
旧 Agent 或探测失败返回 `AGENT_ASSETS_UNSUPPORTED`、`notDispatched:true`，不启动模型，
不降级成不完整 Skills。旧 skills-only payload 与旧配置继续可用。
先更新全部 Platform 消费者，再发布/升级 weacon-agent；CLI/broker 也必须支持 files。
存储复用既有 JSON 列的 format:2 文件包，无新 migration；新格式数据存在时不能直接回退旧 Platform，
须先完整导出并另行处理这些配置。旧客户端用 skills 覆盖新资产时明确拒绝，防止误删。
无需升级 weacon-cli supervisor。Agent 配置 CLI 同步元数据移至资产目录旁的
`<目录>.weacon-agent-sync.json`，ZIP 使用 comment；包内 agent.json 为普通资产。

沿用普通 turn 的 callback/outbox、DevBox 执行记录、生命周期和完成/失败通知，不新增 action、
callback 或独立资产通知。能力探测和派发前拒绝没有独立模型执行结论，不额外生成完成通知。
直连仅限可信网络，必须提供设备绑定凭据；完整资源只写 Task runtime，不覆盖仓库或用户全局配置。


## 功能与运行形态

在 Task worktree 中托管官方 Antigravity CLI，Provider 为 `antigravity`。采用
`agy acp --dangerously-skip-permissions` 的 ACP v1 JSON-RPC stdio 通信；每轮一个进程，
同 Chat 独占，后续恢复原生 session。模型请求由开发机发出，Platform 不代理推理。

不能复用 Codex/TraeX Action：ACP 的会话、事件和客户端请求协议与其 app-server 不同。
共享的只是 Platform 聊天编排与面板事件结构。

## Payload 与结果

普通轮次：

```ts
{
  operation?: 'turn';
  taskId: string;
  chatId: string;
  sessionId?: string;
  text: string;
  resume?: boolean;
  cwdRepo?: string;
  cwdPath?: string;
  settings?: { model?: string; effort?: string };
  resources?: Array<{ resourceId: string; kind: string }>;
  mentions?: unknown[];
  requirementSystemPrompt?: string;
  taskAgentRuntime?: { agentConfigId: number | null; revision: string; skills: Array<{path: string; content: string}> };
  messageId?: string; // Platform 的实际输入 ID，用于展示归属
  clientUserMessageId?: string; // 兼容字段，仅在 messageId 缺省时使用
  fullAccess?: boolean;
  subagentEnabled?: boolean;
  turnOrigin?: 'interactive' | 'scheduled';
}
```

turn 快速返回 `{started:true,chatId,sessionId?}`，仅表示接收。首次原生 ID 由
`session/new` 返回，随后通过 callback 回写 Chat；后续 payload 指定的 ID 必须匹配
当前 Task/Chat 的本地登记。恢复失败明确返回失败，不自动创建替代 session。

| operation | 输入与结果 |
| --- | --- |
| `turn` | 见上；真正执行结论异步回传 |
| `history` | taskId/chatId/sessionId?；返回 `{source,events}`；无原生 ID 时仅查询该 Task/Chat 投影 |
| `options` | taskId/chatId/cwdRepo?/cwdPath?；返回模型、Skills、命令与资源能力 |
| `interaction-state` | taskId/chatId/sessionId?；返回 active、turnActive、phase、pending、steering |
| `answer-interaction` | taskId/chatId/sessionId?、requestId、answers；成功返回 `{answered:true}`，已失效返回 ActionResult `code: 'INTERACTION_EXPIRED'` |
| `command` | taskId/chatId/sessionId?、command='stop'；返回 `{interrupted:boolean}` |

首轮前，空闲且没有原生 session 的 Chat 在 options 中用已校验的 cwd 和过滤后的环境执行
`agy models`，不创建会话、不发送 prompt。解析制表符分隔的 ID 与名称；仅当 ID 后缀与
名称括号中的原生强度一致时，才按模型分组并列出各自的强度，其他模型保留原 ID。
查询失败、超时（6.5 秒）或无有效行时返回空目录，不影响 Skills、附件与默认发送。
未选择时使用原生默认值；已选模型与强度沿用 settings，首轮 session/new 后、prompt 前
按原生配置应用，失效时沿用启动失败恢复，不静默换模型。已有会话继续读取本地保存的
ACP configOptions。模型值不按名称硬编码，也不伪装客户端以获取其他编辑器权益。
强度只显示并保存 CLI 实际提供的值；不合成空字符串“默认强度”重置项。
需要恢复某个强度时选择具体原生值。旧空 effort 表示保持原生当前值，不承诺重置；
若 CLI 确实声明空值为合法选项，则仍按该原生值发送配置请求。没有强度选项时仅选择模型。

网页 `@` 与 `$` 的 Skill 搜索共用 options。原生目录新增用户 `~/.agents/skills`、
`~/.gemini/antigravity/skills` 和工作目录 `.agent/skills`。同名优先级依次为当前作用域的
Agent 资产、工作目录、Antigravity 用户目录、共享用户目录、Codex 补充目录。

开发机存在用户 Codex Home 时，使用该 Home 的 app-server 对已校验 cwd 调用 `skills/list`，
不注入 Task token，不开始 Codex 对话。模型与 Skill 查询并行，冷启动订阅 `skills/changed`
以捕获延迟加载的插件，最多等待 3 秒，超时保留已取得的初始列表。缺失或不可用时仍可使用原生目录。
补充目录只接受启用且指向本机可读 SKILL.md 的条目，保留插件限定名与来源，不向网页返回补充路径。
仅显式引用原生目录以外的 Skill 才在发送时重新查询并按名称解析，忽略客户端路径。
失效时在提交 prompt 前失败，沿用未投递恢复。不会把整个 Codex 目录注入系统提示，
也不提供 Codex 专属工具、凭证或插件执行环境。

Skills 使用现有 taskAgentRuntime 容量与路径校验，并将可用 SKILL.md 路径加入可信
系统指令，供按需读取。首轮静态指令保存于本地元数据，后续恢复继续传入；仅消费
原生实际声明的标准 systemPrompt 或 Antigravity `_meta.antigravity.systemPrompt.append`。
不改写仓库指令或用户全局配置。运行包上限为 2000 文件、单文件 10 MiB、合计 50 MiB；
已鉴权的大运行包直连请求沿用 400 MiB 上限，普通请求上限保持不变。

附件复用 chat-resource 的 ready 资源与最多 4 个附件限制。图片使用 base64 原生内容块，
文件使用受控资源的 file URI；分别检查原生 image/embeddedContext 能力。文件名不作为路径。

## 权限与问答

默认固定全部权限；fullAccess 字段不提供受限模式，Platform 固定下发 true。
原生工具权限请求优先自动选择 allow_once，其次 allow_always，无允许选项则取消。
不展示工具执行审批 UI，不修改原生组织策略；执行失败仍返回真实错误。

ACP `elicitation/create` 的 form schema 转成网页和平台 Bot 问答。`interaction-request`
与 `interaction-state.pending` 的每个问题携带 `required: boolean`，取自原生 schema 的
`required` 字段。使用原属性名 `answerKey` 提交，空白选填字段省略，全选填表单可提交 `{}`。
Agent 校验必填、类型及选项，将 `{action:'accept', content}` 返回原 pending RPC。校验失败保留
原请求以供修正。已处理、已停止、过期或会话已切换的请求返回 `INTERACTION_EXPIRED`。
URL elicitation 未开放。

平台 Bot 以新表单字段映射校验提交，用固定 submission action ID 派发并核对 Agent 回执。
结果未知时只查询该 ID；收到确认后才更新为已提交。网页先确认回答时关闭对应待提交卡片。
旧回答卡片的表单已失效。随同一版本发布 Platform 与 weacon-agent，先收尾已入队的回答
和活动 Antigravity 问答，更新 Platform 后再升级对应设备上的 weacon-agent。

Task/Chat/cwd/资源授权仍由现有 Platform 和 Agent 校验。Provider 环境过滤平台绑定
凭据和其他模型服务商 Key，仅继承必要的原生认证、代理及当前 Chat opaque token。
框架的设备绑定鉴权继续生效，不新增 HTTP 控制端口。

## 生命周期、历史、执行记录与通知

- 复用 started/progress/chat-done/chat-failed、interaction-request/resolved/cleared。
- ACP 正文增量转成共享 item 事件，每 100ms 合并连续文本回调；工具更新按原生 ID 合并。
- 只有 stopReason=end_turn 且未主动停止时发送成功；token 上限、取消和进程异常均为失败。
- Stop 使用 session/cancel，必要时强制回收所属进程组。运行列表、Agent 退出和 Task
  runtime 清理包含 Antigravity；释放 Chat 独占后再上报终态，沿用 FIFO 派发。
- 主进程 exit 即拒绝未完成 RPC 并回收所属进程组，不等待后代释放 stdio；close 最多
  等待 1.5 秒后强制回收并销毁本端管道，避免异常进程阻塞终态和后续队列。
- 回调复用 durable outbox；本地投影位于
  `~/.weacon/tasks/<taskId>/sessions/antigravity/<chatId>/events.jsonl`，登记位于同目录 session.json。
- 接收 turn 前写本地 input-received，保存原文、资源描述、引用及稳定 messageId；
  此收据仅写本地投影，不发送 callback，不表示模型开始执行，不产生独立执行记录或通知。
  history 按 actionId 用真正的 started 替换该收据；启动失败时将收据转换为用户输入展示，每次提交只展示一条。
  收据写入失败时同步拒绝 turn。已接收后若投影不可写，仍尝试通过 outbox 回报终态。
- chat-failed 增加 inputNotDelivered 与 sessionExists。仅在 session/prompt 尚未尝试提交时
  inputNotDelivered=true；尝试提交后的传输失败、模型失败和结果未知均不据此恢复。
  sessionExists=false 表示当前没有取得原生 ID，不代表删除原生数据。
- Platform 对明确未投递的 Antigravity 队列输入保留可恢复状态；网页按当前用户自己的
  持久收据或安全取消回执回填原文、附件和引用，不覆盖新草稿、不自动重发、主动停止不自动回填。
  Claude 的既有恢复路径与存储键保持不变，两种 Provider 的浏览器收据分别存储。
- 有本地投影时 history 始终返回完整投影，保留真实时间、actionId、messageId、失败和附件。
  Platform 按稳定 actionId 忽略已经包含于投影的重复失败 callback，避免重复记录或跨机时钟差改变失败位置。
  尚未取得原生 ID 时可省略 sessionId，只读取该 Task/Chat 的投影；非空 ID 仍须匹配本地登记。
  Platform 在首轮失败、无原生 ID 时也查询该投影。正文不额外写入 RDS。
- 仅投影缺失且有已登记 ID 时尝试原生 session/load 回放；无原生时间时省略 created_at，
  不使用读取时间伪造消息时间。该兜底不能恢复已丢失投影的消息归属或完整轮次/失败相对顺序。
  source 标识两种来源。历史读取不自动批准权限或回答问题，不发送模型 prompt。
- 原生 session 仍由 CLI 自身存储管理，投影不是原生可恢复文件或完整原生导出。
- 普通 turn 沿用现有 Chat 完成/失败铃铛、平台 Bot 通知和业务状态流转；主动停止
  不触发失败通知。Antigravity 完成和失败卡片仅提供查看入口，问答卡片只回答当前轮次。
- 与其他聊天 Action 一样，不增加 Platform action_dispatches 聊天 trace 或普通正文
  callback 落库。平台 Bot 回答复用既有 dispatch 生命周期记录存储对账元数据。
  history/options/状态查询/回答不产生独立完成通知；DevBox 保留本地 audit。

## 首期边界与兼容

普通网页托管对话的限制亦适用于 Agent 对话。steer、临时对话、Fork、Shell Resume、原生导出、
跨机续跑、定时触发、Bot 专项入口和 MCP Subchat 未开放；原生子 Agent 不映射为平台 Subchat。
仅普通本地 session 登记可恢复，不能用任意用户终端 session ID 接管原生会话。
托管对话的单 Chat 删除复用 [chat-session-transfer](./chat-session-transfer.md)；删除期间拒绝新建轮次和发起历史回放。

按用户确认的范围，本期不增加最低 CLI 版本门禁、首轮原生创建的额外幂等协议、
原生独立 Task Home、删除整 Task 时回收原生全局数据或动态发送者身份即时生效保证。
原生策略和格式变更可能影响恢复；不把基本协议模拟测试当作真实账号端到端验收。

先部署 Platform，再发布并升级 weacon-agent；核心接入无需 weacon-cli 修改或新 migration。
新增可选失败字段由新 Platform 消费；旧 Agent 缺少标记时保留原失败语义，不自动恢复。
旧 Platform 会忽略新增字段，原调用仍兼容；完整的未投递恢复需要同时更新 Platform 与 Agent。
升级前没有记录的失败输入无法凭空补回；本次不对这类历史数据做推断或自动重发。
DevBox 需自行安装并登录官方 CLI；进程启动不自动安装、更新或登录。可用性探测仅执行
版本及 ACP help，不调用模型。托管可执行路径可由宿主环境 `WEACON_ANTIGRAVITY_CLI` 指定。

## 网页分享续聊

托管普通对话和 Agent 对话沿用 `allow_shared_continue`，使用当前 Chat 的原生 session、模型、工作目录和权限。
直接发送及 FIFO 排队以 Platform 分配的 `messageId` 关联实际发送者。Agent 保留客户端输入 ID 与本轮 actionId，
用同一个 ID 写入本地 `input-received` 和 `started`，Platform 通过已有逐消息归属表显示实时和历史用户头像。
未传 `messageId` 时接受兼容字段 `clientUserMessageId`，历史客户端仍可用 actionId 对应原输入。
ACP 原生回放的 ID 只标识原生消息片段，单独回放时继续展示正文。归属以本地投影和 Platform 记录为准，
不会按文字、时间或消息序号推断身份，也不会把发送者身份或输入 ID 写入模型提示。

已有分享设置、队列、生命周期及完成通知继续使用原协议。仅已登录链接访问者可以在 owner 明确开启后续聊，
Agent 以 `messageAttribution:1` 声明托管能力。需更新 Platform 并升级 weacon-agent，无新 migration 或 weacon-cli 发布。
本地终端对话继续通过 owner 专用续聊链路。

## 关键入口

- `src/actions/antigravity-chat.ts`：Action、进程与 session、问答和历史。
- `src/antigravity/acp.ts`：stdio JSON-RPC 与原生进程环境。
- `src/antigravity/events.ts`：共享事件和原生 configOptions 转换。
- `platform/app/tasks-app-server-chat-panel.tsx`：共享时间线与输入区。
- `platform/app/components/AntigravityModelSelector.tsx`：原生模型/强度选择。

## CLI 创建授权（2026-12-04）

`weacon-agent chat targets`、`chat create` 和创建回执使用宿主机控制凭据或托管 Chat 的
Task token。网页、排队消息及消息卡片触发的托管轮次均可使用。Agent 从 Task token 解析
`sourceContext:{taskId,chatId,provider}`，随已鉴权的设备请求提交给 Platform。

Platform 核对来源 Chat 与 Task、Provider 和 DevBox 的对应关系，拒绝本地或临时 Chat，
以及来源 Task 已归档或正在删除的调用。Platform 按来源 DevBox 的绑定用户检查目标 Task 和
DevBox 权限。旧 Agent 的创建轮次凭据及 `sourceTurn` 请求格式仍可使用，按同一来源规则校验。
先部署 Platform，再升级调用端 weacon-agent。

空 Chat 创建以既有表中的回执确认。首条消息启动模型轮次，走原有聊天 callback、执行记录和通知。

已鉴权的网页 `@Agent` 子对话首轮可使用同一 Chat 的 Task token 及轮次凭据记录 CLI 建聊来源。
该凭据仅用于建聊归因，Platform 通过 migration 077 保存创建关系。详见
[Agent 子对话建聊来源](./task-chat-send.md#agent-子对话建聊来源)。

## 网页 DevBox／Task 引用（2026-12-04）

Platform 校验发言人、来源 Chat 与设备绑定账号，并按稳定 ID 校验目标 DevBox 和 Task。
普通发送和 FIFO 队列派发把已校验目标和自然语言提示写入已有 `text` 字段，
使用版本化 `weacon-devbox-target` 首部保留消息身份及标签回显所需的展示快照。
Provider 按普通用户消息处理正文，Platform 从原生历史复原标签。
带目标的输入走普通发送或排队。运行中插入及同条 `@Agent` 子会话派发会在 Platform 拒绝。

单目标继续使用 v1 首部和既有创建请求 ID。多个不同目标使用 v2 首部，`targets` 按正文顺序
保存各自的 ID、名称和稳定的 `createRequestId`，正文以从 1 开始的 `target-index` 对应各项。
Platform 在发送、入队和出队时逐项核验权限和 Task 状态，任一项失效则整条不派发。
队列重试复用入队时的名称和各目标的请求 ID。旧 Platform 无法还原 v2 标签，需先更新网页与队列消费端。

只有单独发送一个目标标签时默认请求创建空 Chat。多个标签按引用处理，按用户正文决定操作。需要创建时由当前
AI Agent 调用已鉴权的 `weacon-agent chat create`；目标机能力探测、幂等回执及首条消息启动
沿用现有流程。聊天 turn 的 callback、执行记录和通知继续使用原协议，创建空 Chat 本身
没有独立的执行结论或完成通知。无需变更 action 字段、数据库或 Agent／CLI 运行代码。

## 网页 Chat 资料引用（2026-12-07）

平台在普通发送和 FIFO 出队准备 `@Chat` 资料。Antigravity 来源提供只读消息快照。
Antigravity 普通 turn 通过已有 `mentions` 解析来源快照，模型通过 `<weacon-chat-session>`
读取本轮已授权资料；回调、执行记录和通知继续沿用普通轮次。格式、权限和版本要求见
[Antigravity 会话资料引用](./chat-session-transfer.md#antigravity-会话资料引用2026-12-07)。

## CLI 操作本人对话（2026-12-07）

现有 Chat 的 CLI 请求按调用机绑定的 Weacon SSO ID 核对目标 Chat 归属，可跨 Task 和 DevBox。
`sourceContext` 用于校验与记录请求来源，已有 `sourceTurn` 格式继续兼容。网页分享续聊单独授权，
旧队列项按入队时记录处理。目标设备、Task 状态及本 Provider 的能力约束仍适用。部署 Platform
即可使用新的鉴权规则，收敛到现有 action、callback、执行记录和通知。完整规则见
[CLI 操作本人对话](./task-chat-send.md#cli-操作本人对话2026-12-07)。

## 本地终端历史、完成通知与续聊

通过本机插件或显式 ACP 启动器登记的 Antigravity 支持 `history` 读取受控原生对话记录。
CLI 使用原生工具权限，本地 ACP 不使用托管进程的默认全权限参数。
普通原生终端通过 `PreInvocation` / `PostInvocation` / `Stop` 和受控 JSONL 汇报阶段及已落盘内容。
只有匹配原生正常停止、后续终端空闲回调和最终文本时才投递完成通知。终端空闲回调来自官方 TUI
状态行或标题命令，仍有待批准工具或后台任务时等待。若其他 Stop Hook 继续轮次，Weacon 等本轮最终
空闲后确认。日志延迟落盘时，队列保留同一会话的观察顺序。ACP 启动器使用同一运行 ID、原生
`end_turn` 和答复摘要核对日志。取消、失败或缺少结束证据均不产生成功通知。

`weacon-agent local-chats launch --provider antigravity --agent-id <ID>` 的交互式启动器仍打开且空闲时，
机主可通过网页或平台 Bot 完成卡片发送普通文本。三种 `local-control` / `local-send` / `local-receipt`
均使用既有 `{taskId,chatId,sessionId,localSession}` 和本地续聊回执。`local-send` 接受
`{text,messageId,expectedRunId,intent:'send'}`。同一启动器串行接收终端和远程消息。收到对应
`session/prompt` 的原生接收证据后确认回执，模型结果由原生日志和完成通知确认。轮次忙、设备改绑、
租约失效等状态拒绝发送。平台只授权会话和设备机主。Agent 校验精确绑定、原生文件和本机 socket。
启动器每次远程发送前复核已关联的 Weacon Agent 权限，直连要求绑定 Bearer。
前置检查超时会拒绝发送。原生结果晚到时，启动器把接收或拒绝凭据留在本机，Agent 用原消息 ID
恢复回执。未知结果只查询，不自动重发。原终端继续处理原生问答和审批。

普通 Hook 登记的会话开放历史和进度，接入 TUI 空闲信号后可发完成通知。一次性 `--prompt` 使用 ACP 完成证据。交互式启动器关闭后保留历史，
不自动启动别的原生进程。仍不支持网页引导、远程停止、原生下载和导出。续聊只做本地接收与回执查询，
使用既有本机审计；完成通知复用本地登记队列，未新增托管 action callback 或执行记录。
先更新 Platform，再更新 Agent。普通终端用 `weacon-agent plugin install --provider antigravity` 修复旧 Hook。
安装器优先使用未配置的状态行并保留 CLI 默认状态行，必要时使用未配置的标题。两项都已自定义时可在现有
命令中手动接入观察器。详见 [本地终端配置](../../docs/guidance/local-terminal-chats.md#deepseek-harness-和-antigravity-本地续聊)。
现有本地事件正文与数据库无需迁移，旧平台可继续处理历史和完成通知。

## 用户 Bot 群聊完成通知

对通过用户 Bot 在群里明确 @ 发起的真人轮次，Platform 核对原始入站记录后，在首次成功
`chat-done` 结算事务中登记平台 Bot 私聊。后台按轮次与原始发起人去重发送，卡片可回到原
@ 消息，发起人仍在原群时可查看本轮最终回复。用户 Bot 群回复和站内铃铛继续走原流程。
上线需 Platform migration 077，沿用现有 action 字段、执行记录和 Agent callback outbox。

## Orchestrator 轮次凭据

普通托管轮次沿用 [Orchestrator 专用轮次凭据](./task-chat-send.md#团队-orchestrator-派单)。
Platform 按来源 DevBox 签发 `orchestratorTurnContext:1`，以 Chat 所有者的实际身份执行派单。
执行记录和通知沿用普通 Chat 链路。

## Codex 插件 Agent 派发首轮

插件派发的顶层 Agent Chat 首轮复用本 action 的已有接收协议和普通 Chat 生命周期。
详见 [Codex 插件 Agent 派发首轮](./task-chat-send.md#codex-插件-agent-派发首轮)。

## 平台 Bot 引用完成卡片

平台校验当前用户直接引用的完成卡及原 Chat 权限。卡内表单和飞书原生回复共用一次提交机会。
已开放续聊的本地终端只接受普通文字，仍按原运行实例调用 `local-send`，未知结果查询 `local-receipt`。
托管对话的完成卡片仍无续聊入口。
确认接收后更新原卡为「已回复」，结果未知时只核对原提交。沿用原 action、callback、执行记录与完成通知。
合批与附件限制见 [平台 Bot 引用完成卡片](./chat-resource.md#平台-bot-引用完成卡片)。

## Changelog

- 2026-12-16：平台 Bot 私聊支持直接引用可回复的完成卡片续聊，沿用原有接收回执和通知。

- 2026-12-15 按 Chat 和原生 session 识别挂载的桌面对话，同一托管 Task 的其他对话仍可正常查询和发送。详见[桌面对话的 Task 边界](../../ACTION.md#desktop-mounted-task)。

- 2026-12-14：补齐 Antigravity 用户、项目与 Codex Skill 搜索及显式引用。仅升级 weacon-agent，
  无数据库、Platform、weacon-cli 或回调变更。目录读取沿用 options，不产生独立执行记录或通知。

- 2026-12-14：options 支持首轮前从 agy models 获取模型和强度。Platform 保存时透传所选 cwdPath。
  旧 Agent 仍在首轮后提供选项。无需迁移或更新 weacon-cli，执行记录、回调和通知不变。

- 2026-12-14 网页支持在光标处追加不同的 DevBox／Task 标签，发送、排队和历史回显保留全部目标。

- 2026-12-11：Orchestrator 按来源 DevBox 校验托管 Chat 的派单权限。
- 2026-12-10 Codex 插件 Agent 派发复用顶层 Chat 的首轮接收协议。
- 2026-12-09，普通托管轮次支持 Orchestrator 专用凭据。

- 2026-12-08：个人 Bot 按群聊协同开关授权已注册的 Weacon 用户跨团队使用绑定的 Agent。

- 2026-12-08：个人 Bot 群聊登记 Agent 来源与配置版本，支持跨团队工作区，续聊复用经首轮接收凭据确认的 Chat 快照。

- 2026-12-08：个人 Bot 绑定个人 Agent 的群聊新会话支持按 DevBox 能力走旧建聊和资产派发，团队 Agent 保留隔离要求。

- 2026-12-08：个人 Bot 绑定团队 Agent 时，首轮资产和 Provider 作用域按 Chat 隔离，续聊复用快照，Task 资产切换保留快照。

- 2026-12-07：托管及已登记本地 Antigravity 历史可作为 `@Chat` 来源，普通 turn 可消费相同格式的资料。

- 2026-12-07：托管普通对话和 Agent 对话支持网页分享续聊，复用本地持久输入 ID 关联实际发送者。

- 2026-12-07：现有 Chat 的 CLI 读取与控制按调用机绑定账号校验目标归属，网页分享续聊单独授权。

- 2026-12-07 网页 `@Agent` 子对话首轮通过 CLI 建聊时，记录其首条消息为创建来源。
- 2026-12-07 群聊明确 @ 用户 Bot 的成功轮次由平台 Bot 私聊实际发起人，附本轮回复及原消息入口。

- 2026-12-07：本地 Antigravity 增加运行态和正常完成通知，交互式 ACP 启动器支持网页与平台 Bot 向同一进程续聊。补齐逐次权限复核、原生接收回执和终端空闲确认。

- 2026-12-04：本机插件或显式 ACP 启动器登记的原生会话支持只读历史。

- 2026-12-04：网页 DevBox／Task 引用随普通消息进入模型，原生历史可恢复目标标签。

- 2026-12-04：托管 Chat 的 CLI 创建复用 Task token，支持排队消息和消息卡片触发的轮次。沿用原回调和通知契约。

- 2026-12-03：有本人轮次授权的网页或 CLI 活动轮次可操作本人私有 Chat。沿用原回调和通知契约。

- 2026-12-02：修复平台 Bot 问答派发。网页和卡片按 ACP 必填标记收集结构化答案，
  已失效的请求返回稳定错误码，卡片按原提交 ID 去重和对账。无新 migration 或 CLI 变更。

- 2026-12-02：支持 Chat 级 Agent 资产及显式 @Agent 派发和结果回填。 新发 @Agent 可恢复回填，首轮明确失败后可重发原消息。

- 2026-12-02：为网页普通 turn 增加可选 CLI 创建授权，沿用现有运行回调与通知。

- 2026-12-02：运行包支持任意文本/二进制 Agent 资产及完整根目录快照，复用原生命周期与通知，新增能力门禁。

- 2026-12-02：准备失败前保存本地输入收据；无原生 ID 可读 scoped history；增加明确未投递标记与网页草稿恢复。
  托管历史优先完整投影，保留真实时间与轮次；原生兜底不伪造时间。通知与正文存储边界不变。
- 2026-12-01：修复主进程异常退出且后代持有管道时的回收阻塞；附件会话保留完整投影历史；
  移除合成默认强度并校验原生强度，补充子进程、附件刷新和强度切换回归。
- 2026-12-01：新增 Antigravity ACP Provider，固定全部权限，接入网页聊天、队列、
  基本历史、模型/强度、附件、普通问答和现有终态通知。

- 自托管版更新：直连请求从首次访问起校验设备绑定凭据。未绑定时返回 HTTP 401，执行记录与通知语义保持不变。
