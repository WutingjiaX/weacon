# `task-chat-send-codex`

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


## User Bot 卡片按轮次停止（2026-12-01）

托管 app-server 的 `interaction-state.result.turnControl` 新增
`{version:1,actionId:string|null,runId:string|null}`，包含当前 Chat 的原始派发 action 身份
及现有 Agent 进程代次作用域的原生 turn 身份。`command:'stop'` 接受可选
`expectedActionId/expectedRunId`；在读取当前实例后、发送原生 interrupt 前同步校验，
任一不匹配返回 `{command:'stop',interrupted:false,reason:'run-changed'}`，不操作新 turn。
准备阶段可只按 action 身份停止，准备失败会清除该轮 pending stop，不能影响下一轮。
原生 interrupt 使用已经校验的 turnId；不重新查询并替换为另一轮次。
旧网页/CLI 未提供目标字段时保持原停止行为。exec fallback 对携带目标的停止明确返回
`interrupted:false,reason:'unsupported-targeted-stop'`，不降级为无目标中断。

User Bot 的卡片关联、权限、合并 migration 074 控制请求、队列互斥、交付未知只查询、
卡片 Outbox 恢复与通知边界遵循 [Claude 的公共契约](./task-chat-send.md#user-bot-卡片按轮次停止2026-12-01)。
沿用同一原生 turn 的 steer 及可靠终态 callback；不新增模型 turn、独立执行记录或按钮完成通知。
停止每次传输重试使用新 action ID，但保留原目标及固定逻辑暂停身份；首次明确无操作撤回本次
暂停，未知结果保守暂停且用户续聊可恢复。替换终态卡片支持后续 patch 与发送期间的 pending
更新；完整恢复与兼容边界同公共契约。本次修复仅需更新 Platform，无 Agent/CLI 运行代码变化。
合并 migration 074 同时包含统一配置存储扩展，须停止旧 Platform 全部写入者后应用并激活，
再只启动新版 Bot 网关/恢复 worker，然后发布/升级 Agent；
旧 Agent 未声明 turnControl:version=1 时隐藏停止/插入，
原续聊/排队与可用的撤回继续工作，无需升级 weacon-cli。

## 网页 @Agent 调用（2026-11-30）

Platform 的 @ 弹层在 Skill 右侧提供 Agent，范围为发送者的个人配置列表和当前所选团队。
引用携带 `kind:agent`、`agentScope`、`agentConfigId`、团队引用的 `teamId` 与精确 token；
删除或修改 token 后不再加载配置。服务端按实际发送者复核可见性，读取最新 AGENTS.md/Skills，
首轮通过既有 `requirementSystemPrompt` 注入指令；续聊在 `text` 前追加
`weacon-agent-instructions`，网页历史隐藏该包装。Skills 沿用 `taskAgentRuntime` 与 Task 级共享
目录/Provider overlay；原生目录尚未刷新时提示按需直接读取运行包。不会切换 Provider 或新建 Chat。

队列只保存引用和实际发送者身份，派发时重新校验原选团队的成员权限并读取配置，
不随之后的团队切换改用另一团队。支持多 Agent，重复引用去重，同路径异内容的 Skill 明确拒绝；
AGENTS.md 单份最多 16000 字符、包装后的指令合计最多 32000 字符，Skills 仍受既有容量/路径校验。
Agent 引用仅支持普通发送/排队，运行中直接插入明确拒绝，避免中途替换 Skills。
复用既有 turn callback、执行结论与通知，不新增 action、callback、migration 或通知类型；
已有 `taskAgentRuntime` 消费 Agent 无需升级，本次只部署 Platform，weacon-cli 无变化。

## Agent 配置运行包容量（2026-11-30）

普通 turn 的可选 `taskAgentRuntime` 保持 `{agentConfigId, revision, skills:[{path, content}]}`
结构，Skills 上限提高为 2000 个文件、每文件 10 MiB、合计 50 MiB（UTF-8 字节）。
路径、重复文件及文件/目录冲突校验保持原规则；校验通过后仍原子替换 Task runtime。

直连 `/action` 只有通过绑定凭证鉴权、且携带 `taskAgentRuntime` 的五种聊天 action
可接收最多 400 MiB 的 JSON 请求，以容纳控制字符转义；其他 action 仍为 16 MiB。
先部署 Platform，再升级消费 Agent；旧 Agent 对超过旧容量的配置仍会拒绝，无需 migration
或更新 weacon-cli。既有 callback、执行记录和完成通知沿用原链路，不新增通知。

## 侧边对话上下文（2026-11-20）

可信 `temporaryChat` 在按 main 隔离的聊天 action 上增加可选字段：

```ts
{
  mainSessionId?: string | null;
  systemPrompt?: {
    available: string;
    noSession: string;
    notFound: string;
    unavailable: string;
  } | null;
}
```

Platform 每次派发实时读取主 Chat 的原生 session ID，校验同 Task、同 Provider
且为普通主 Chat，并下发本轮完整的四状态提示模板。提示文字、侧边身份、按需读取说明及
DSH 文件/目录称谓全部由 Platform 控制；浏览器不能提供模板、路径或主 session ID。
`mainSessionId:null` 选择 noSession；未提供标识选择 unavailable；原生记录未找到选择
notFound；找到时选择 available，Agent 仅机械替换 `{{mainSessionPath}}` 为 JSON quoted
的真实绝对路径，不解释其他占位符或执行模板。四字符串合计最多 64 KiB（UTF-8）。

模板省略或为 null 时不注入，也不使用 Agent 写死的默认提示；某状态的空字符串关闭该状态
提示；四状态全空时无需定位主记录。Agent 只追加固定 weacon-side-chat-context 标记供动态
内容剥离，模板和主 session ID 仅放本轮内存作用域，不写 manifest 或静态 prompt 快照。
后续只调整 SP 文字时发布 Platform 即可，不必再升级 Agent。

五 Provider 首轮及普通续聊使用当轮模板和实际路径，不自动加载主历史正文。
Claude/Codex/TraeX 沿用既有 Task Home/legacy fallback；Pi 按原生 header ID 查找实际文件；
DSH 提供实际 session 目录，涵盖压缩和版本化记录。不拼出不存在的路径。
每轮重新定位及消费模板，同一临时对话无需重建便能更新路径或提示文案。

Claude/Pi 复用原生 append-system-prompt，DSH 复用原生 system section，Codex exec
复用 developer_instructions。Codex/TraeX 首轮使用 developerInstructions；续聊在用户输入前
追加 developer item，即使本轮没有 turnContext 身份也追加。旧 CLI 不支持 inject_items 时，
只将侧边提示作为 system-context 前缀随本轮用户输入携带；普通对话保留原有降级语义。
静态需求/Bot 规则保存并在续聊恢复，动态模板和路径不进入静态快照。
不添加只读、工具、子代理或定时任务限制，不扩大文件访问权限，不复制主历史。
普通主对话不注入侧边提示。

沿用临时对话代次与删除 fence、原 turn callback/SSE、执行记录和通知语义；
只增加模型上下文，不新增 action、callback 或通知。本次协议需更新 Platform 与 weacon-agent
一次；旧 Agent 忽略新增可选字段，旧 Platform + 新 Agent 因没有模板而不注入侧边提示。
无 migration/weacon-cli 变更。升级前已有侧边会话若未保存静态快照，保留原有恢复边界。

## 临时对话作用域（2026-11-20）

Platform 对临时 Chat 的每个操作注入可信 `taskId`、`chatId` 与
`temporaryChat:{generation:number,mainChatId?:string}`；浏览器不能指定 Provider Home。Agent 分派层
校验磁盘 manifest、当前代次与 Provider，并通过异步作用域将 五 Provider Home
统一定位到 `~/.weacon/tasks/<taskId>/sessions/temporary/chats/<mainChatId>/current/<provider>`。
临时会话不回退读取或续接用户全局 session；cwd 仍使用原 Task worktree。
Claude 首次 Home 仅从本 Task 的 `.claude.json` 继承既有安全白名单快照（含 MCP），
不复制 projects/session/history；源不存在时使用用户全局的同一白名单。
新建覆盖前持久封禁旧代次，旧请求及缺少代次的旧 Chat 请求在 Agent 重启后仍被拒绝。
新协议每个 mainChatId 独立 manifest、重置锁和进程 journal；左侧切换只改变查询作用域。省略 mainChatId 保持旧 Task 单槽路径，绝不清理或接管旧槽。
普通 Chat 不传此字段，存储位置与原有 action 行为保持。

临时历史、options、context、模型命令、交互回答及 steering 继续复用本 action；
只读引用普通 Chat 时，仅受控来源路径解析退出消费方作用域，完成后恢复临时作用域。
临时 Chat 不能作为引用来源；`@User` 输入沿用既有授权和资料清理。
回调继续携带独立 Chat ID，经原可靠 outbox/SSE 处理；Platform 按临时 Chat 类型
隔离工作流与通知，不新增 callback 或独立执行记录。
按 main Chat 独立模式依赖 `temporaryChatByChat:1`（兼容旧 `temporaryChat:1`） 的新 Platform/Agent；先部署 Platform，再升级 Agent，
旧 Agent 禁止创建临时 Chat。weacon-cli 无变化。


## 本地共享服务续聊（2026-11-15）

本地 Codex / TraeX 增加三个显式 operation，默认托管 `turn/steer/command` 与本地只读保护保持原语义：

- `local-control`：必须携带原 `taskId/chatId/sessionId` 和受控 `localSession`。只连接该 Provider Home 已有的原生 Unix 控制 socket，查询已加载 thread，验证 thread 的原生路径与 locator 的文件身份一致。返回 `supported,canSend,canSteer,active,runId,turnId?,reason?`；可发送状态下用只读 `thread/queue/list` 验证安全发送能力，不支持时禁用 canSend；不启动/恢复/订阅 thread，不写配置。
- `local-send`：增加 `messageId`（UUID）、`expectedRunId`、`intent:'send'|'steer'`、`text`。只接受最多 32,000 字符的普通文本，不接收命令、附件、任意路径或 RPC method。空闲及运行中的普通发送均调用原服务 `thread/queue/add`，两种 Provider 均透传稳定 `clientUserMessageId`；原生调度器在空闲时消费队列，终端抢先开启新轮次时也不会把普通消息变成插入。显式插入仍调用带原生 `expectedTurnId` 的 `turn/steer`。不覆盖模型、权限、cwd 或 MCP；审批仍在原终端。
- `local-receipt`：携带同一 Chat/session 与 `messageId`，只读查询持久凭据，绝不重新发送。返回 `delivery:{messageId,runId,status,nativeTurnId?,nativeQueueId?,queued?,reason?}`；status 为 `accepted/pending/rejected/unknown`。accepted 只证明原生接收，不表示模型执行完成；普通发送用 `queued:true` 和 `nativeQueueId` 表示已进入原生队列。

能力检查按 `thread/loaded/list.nextCursor` 遍历分页，直到找到目标或确认列表结束；循环 cursor 和异常响应结构视为协议不兼容。
`local-control` 失败沿用 `supported:false/canSend:false/canSteer:false` 与 `reason`，分别提示共享服务缺失、会话未加载、
服务/文件身份校验失败、协议不兼容、断线和超时，不再统一要求升级 CLI。发送前的相同检查失败保留具体拒绝原因；
已尝试投递后的传输异常仍为 unknown，不自动重发。握手最多 2 秒，单 RPC 最多 5 秒，原生检查及接收总预算 12 秒。
Agent 的本地 audit 以原 action ID 记录 operation、Provider、Chat/session、失败阶段、RPC method、安全错误码和固定原因；
新增诊断不记录原生错误正文、路径、prompt、凭据或响应体。返回字段不变，旧 Platform 可直接显示原因；
仅需更新 Agent，无需升级 Platform/CLI 或新增 migration。原有 socket 与文件身份边界、callback 和通知语义保持不变。
本地回执存储故障单独记录 `kind:storage`，预留失败为 `stage:receipt-reserve`，提示检查 Agent 存储空间及目录权限；
原生投递前发生此故障不发送，返回 rejected。最终保存失败为 `stage:receipt-save`，返回 unknown 并提示核对，禁止自动重放。

Agent 在 `~/.weacon/local-chats/deliveries/<locatorId>/<messageId>.json` 先独占预留并 fsync 后发送，只存内容摘要和接收元数据，不存 prompt。重复 ID 返回原凭据；不同内容/目标拒绝；崩溃、断线、确认超时保留 unknown，不自动重放。发送前重新检查安装撤销、当前设备绑定、原生文件与 socket 代次。

Platform 只在 owner 同时拥有 Chat 和当前来源设备、绑定未隐藏且全部身份一致时，经专用 `GET/POST /api/tasks/chat/[chatId]/local-control` 或平台 Bot 完成卡片 worker 的同一授权服务分派。全局 dispatcher 的授权是服务端选项，浏览器 payload 不能绕过它。只有发给 Chat owner 的平台 Bot 完成卡片可提交下一轮普通 prompt，复用已有回复表单、操作者校验和耐久队列；其余 Bot、CLI send、分享续聊、平台队列、定时、停止、删除和 fork 继续使用原只读边界。旧 Agent、缺共享服务、`--no-daemon` 或 thread 未加载时保留只读，不启动第二个 CLI。

网页输入复用托管对话的 `ChatComposerFrame/ChatComposerInput/ChatSendButton/ChatRunningActionButton`，仅删减附件、模型、目录和停止控件。运行中默认原生排队，按住 Command/Shift 的按钮或 Command/Ctrl+Enter 显式引导。草稿与未知回执恢复沿用原逻辑。

平台 Bot 表单沿用 1,000 字符限制，只发送普通文本且不 steer。Worker 在既有 `weacon_lark_card_interactions.answers_json` 中持久保存原 runId，稳定 submission UUID 用作原生 messageId；租约恢复保持两者不变，未知结果只查 `local-receipt`，接受后才更新原卡片。内部 runId 不显示在卡片上。原生能力缺失或明确拒绝时保留表单并提示回到原终端；终态消息仍由原生 Hook/tail 统一推送。无新表或 migration。

本次操作只做同步接收/查询；无独立模型终态，不新增 callback、平台执行记录或完成通知。Agent 既有本地 audit 保留请求/结果，原生历史是正文事实来源；终态仍由本地 Hook/tail 的既有完成通知处理，避免双通知。先升级 Platform，再发布 Agent；无需升级 weacon-cli、重新安装 Hook 或新增 migration。完整交互和限制见 [本地终端接入](../../docs/guidance/local-terminal-chats.md#平台续聊共享服务)。


## 数字员工跨 User Bot 委托（2026-11-08）

Platform 将实际发送员工、委托授权人和目标 Bot 主人分别处理。migration 067 启用后，
员工群聊消息按授权人本人使用目标 User Bot 的协同开关、需求权限及命令范围执行；
目标 Task/Chat/DevBox 归属保持既有 Bot 协作规则。`turnContext` 继续展示员工真实邮箱及授权人，
不把授权人或 Bot 主人伪记为实际发送者；历史召回以授权人为权限主体。

Platform 的入站、FIFO 和回答消费者保存并复核 v2 授权快照；撤销、权限或群绑定变化阻止后续派发。
授权人可核验身份后接管员工提问，回答重试仍需实时授权。旧快照保留原主人等效语义。
复用原 action payload、callback、执行记录和通知，无需升级 Agent/CLI。
须先更新全部 Platform 消费者，再应用可选 migration 067；缺失时保持原有本主人 Bot 范围。
已存在的多主人重复授权需撤销至唯一，不能自动择一；回退旧 Platform 前应停止新入口并处理 v2 在途请求。

## 平台 Bot 终态卡片拒收补丁（2026-11-04）

普通 turn 的成功/非主动失败通知继续同步发送。飞书明确返回内容拒收
（230099/230028）时，只补发一次固定文案、原会话链接及原回复能力的简版卡片；
简版仍被拒收或接收人禁止 Bot 发消息（230053）时，记录 warning 并确认 callback，
保留业务终态和站内 bell，继续处理其他接收人。网络、超时、限流、服务端异常、
未知错误及数据库写入失败仍向外抛出，由原 Agent outbox 重试，不重新执行模型。
发送层按 action/接收人保留一小时进程内消重与实际卡片/message_id；临时失败重试简版时
不退回原卡，已发送但交互登记失败时优先补登记。原卡保留既有稳定 UUID，简版使用带专用
前缀的 SHA-256 前 40 字符作为独立 UUID，按 action/接收人稳定派生，避免重启重投将简版
message_id 当作原卡登记。取 token 与 API 请求（含响应体读取）默认各 5 秒取消超时，
调用方显式提供 signal 时 API 请求保留该取消边界；超时释放在途发送和 token 请求缓存。
无新队列或迁移，重启后仍由原 callback 重投恢复。仅部署 Platform，无需升级 Agent/CLI。

## 模型执行失败与待发送队列（2026-11-02）

Platform 收到普通 turn 的终态 callback 后，沿用原 action ID 写入队列执行结论与
`completed_at`。模型失败保留 `failed` 和错误供回执查询，但已消费的输入不再展示为
待发送草稿、不占队列名额、不阻塞后续 FIFO，也不能通过旧页面重试或移回输入框。
判据为 `status='failed' AND completed_at IS NOT NULL`，兼容已有遗留记录；不依赖
`dispatched_at`，覆盖终态先于派发响应到达的情况。派发前失败仍可恢复，结果未知仍按原规则确认。

主会话普通 turn 成功、失败或停止后均触发下一条待发送消息；不会重发本轮输入。
Claude 用户显式启用的自动继续仍沿用已有独立机制。错误 SSE、原生历史、CLI 接收/执行回执、
执行记录及失败通知保持原链路。无需 migration、Agent/CLI 运行代码升级或 npm 发布，仅部署 Platform。

## Bot 历史召回上下文（2026-10-30）

普通 turn 新增可选服务端 `botContext:{version:1,botId:string,appId:string,turnId:string}`，
由 Platform 根据 migration 065 的 Chat 创建来源与 Task/Agent 绑定重新推导，turnId 为 actionId。
Agent 在成功预留 Chat 后建立独立召回 scope，首轮在 developerInstructions 注入官方 Skill
名称、描述和包内路径；已有 thread 在 resume 后通过 thread/inject_items 注入，不替换历史约束。
Skill 不进入用户级或共享 Task Skill 目录。exec fallback 沿用系统提示兼容路径；旧 CLI 不支持
续聊原生注入时不保证存量 session 收到新增目录，仍保持原聊天。
Bot 普通 turn 在预留 Chat 后重建该 Chat 的空闲 app-server，再恢复同一原生 session；
工具环境取得绑定本轮 turnId 的新 token，旧进程/token 不能继承新发起人的召回权限。

`weacon-agent bot-context list/download` 经 Chat token 和本机 broker 运行，平台按实际发送者
及同 Bot 群聊历史权限校验，不信任调用方 Bot ID、actor 或路径。steer 撤销本轮 scope，
下一普通 turn 重建。缺省字段兼容旧调用；无新 callback、执行记录或通知。
先迁移/部署 Platform，再升级 weacon-agent，无需改 weacon-cli。
协议公共边界见 [Claude 契约](./task-chat-send.md#bot-历史召回上下文2026-10-30)，
启用及历史回填见 [操作说明](../../docs/guidance/bot-context.md)。

## 跨对话消息来源（2026-10-30）

`weacon-agent chat` 的 Task 调用携带 Agent token 绑定的来源 Task/Chat/Provider。
Platform 校验来源 Chat、Task、Provider 与绑定 Agent 的对应关系和目标归属后，通过进程内请求上下文把
来源传给普通发送、耐久队列及 steer；浏览器正文、请求字段和 provider 历史中的
来源声明不能覆盖它。migration `064_chat_message_origins.sql` 在既有消息归属表
增加可空来源 Chat/Task 字段，按明确 messageId 关联，不存正文或向模型注入来源标签。
队列重试、action ID 轮换及网页将队列项插入当前轮次时保留最初来源。

实时 SSE 与原生历史读取按当前查看者权限补充来源气泡。来源 owner/DevBox owner/
协作者可见标题与跳转，只有 B 的链接访问权不自动披露 A 的链接 capability；
来源删除或不可发现时仅显示“来自其他对话”。旧消息与旧 schema 的普通聊天继续工作；
新跨对话发送在缺 migration 064 时派发前明确失败。查询、停止、取消不生成用户消息。
已有 action payload/result/callback、接收回执、执行记录与通知格式不变。

官方 `weacon-chat` Skill 随 Agent 发布并由 managed-skills 同步到各 Provider，
说明 send/queue/steer/stop/inspect/receipt、来源身份与防重发规则。先应用迁移并部署
Platform，再更新 Agent；无需修改 weacon-cli。Task 内失效身份不得降级到宿主控制凭据。

Codex app-server 现在按 Home/Task/Chat 隔离进程环境，session 目录保持 Task 级共享。
普通空闲实例 5 分钟回收，个人 API 实例沿用 30 秒回收；活动轮次、订阅与请求不回收。
再次操作恢复原生 thread；归档/删除 Task 仍终止该 Task 下的全部实例。exec fallback 同样绑定 Chat 身份。

## Platform 分享续聊与 CLI（2026-10-29）

网页按 Chat 的 `allow_shared_continue` 授权已登录链接访问者使用原对话输入框，
并为每条消息保留服务端认证的实际发送者；owner/session/cwd/配置和完成通知归属不变。
头像是展示元数据，不加入 prompt，也不扩大 Task、Shell 或开发机管理权限。
开启分享要求当前 Provider 的 `messageAttribution:1`；未证明能力的版本明确拒绝。
`weacon-agent chat send/queue/steer/stop` 经本机 broker 和绑定 Agent 鉴权入口，
调用现有 Platform 编排后复用本 action，不直接写 session 或新增 action。
Platform migration 063 保存无正文的发送者关联及 CLI 幂等请求，原生命周期 callback
可靠确认 CLI 接收结果，不新增完成通知或执行记录；旧请求与旧 schema 普通聊天保持兼容。

CLI receipt 的 `status:accepted` 只表示原请求已被接收，执行终态另放在
`executionStatus`（成功、失败、停止/取消）及可选 `executionError` 中。
校验目标 Agent/Task/Provider、实际 action 和发送者归属后，普通 turn 的
`started/chat-done/chat-failed` 均可确认接收；终态先到、started 丢失或 HTTP 超时
不会把已执行请求误判为 rejected，也不因 command 的失败事件确认其他输入。
新 CLI 入队前及真正派发前持久化独立的无正文交付标记；只有明确尚未派发的准备失败/
队列取消才是 rejected。已有派发尝试但结果未知的取消、没有新标记的历史记录继续保持
unknown，不重发。可靠 callback 的执行结论优先于队列推断及迟到的 HTTP/started；
Codex 忙碌重试轮换 action ID 时同步保持原消息与发送者关联。无需新增迁移或通知类型。

队列 negative receipt 的“尚未派发”判据必须在 CLI 请求行锁内重读验证；
若派发标记先提交，首次查询即返回 unknown，不能先返回 rejected 再靠后续查询纠正。
若未派发结论先提交，同事务关闭该逻辑请求，后来的 dispatcher、迟到 HTTP 和网页
Retry 都不能重新执行同一 ID。网页明确返回 409，提示移回输入框后用新请求 ID 发送；
普通 busy 重试及尚未确认拒绝的准备等待继续沿用既有行为。已验证接收和可靠终态
仍优先于旧 negative/HTTP/队列快照，历史无交付标记的记录继续 unknown。

支持运行中插入的 Provider 从网页插入 CLI 队列项时，也须在 Provider I/O 前
锁定原 CLI 请求并记录派发标记；原队列 UUID、独立 steer messageId 和 attemptId
各自保留，不能混用。已验证 accepted 的插入交付按 source_queue_id、owner/Chat/run
及发送者关联确认原 CLI 请求，pending/unknown 不证明未派发。关闭请求的网页重试
在重开队列事务内再次校验；旧 worker 已重开时仍由 I/O 前锁阻止发送，保留 failed
及明确错误供移回输入框，不隐藏或丢弃原草稿。


## 共享续聊消息归属（2026-10-29）

普通 `turn` 和现有 `steer` 支持可选 `messageId?: string`（兼容别名
`clientUserMessageId`，两者同时存在时 `messageId` 优先），格式为
`[A-Za-z0-9_-]{1,160}`。省略保持旧协议。此 ID 仅用于原生消息关联和头像展示，
不向模型正文或系统提示注入发送者，不改变 owner、session、凭据及执行权限。
普通 `started` 和插入 `message-accepted` 返回该 ID；历史 user 事件在
`payload.messageId` 提供同一逻辑 ID。Platform 按 `(chatId,messageId)` 解析实际发送者，
资料由 Platform 保存，Agent 不保存头像或接收客户端 actor 覆盖。
仅有旧 `clientUserMessageId` 且格式不匹配时，普通 turn 忽略归属 ID 并继续执行，
兼容 `auto-continue:<actionId>` 等既有自动队列；显式非法 `messageId` 仍拒绝。

Codex app-server 的 `turn/start` 与 `turn/steer` 透传
`clientUserMessageId`。实时 user item 的原生 `clientId` 和 rollout
`event_msg.item_completed.item(UserMessage).client_id` 是关联事实，原生 `item.id`
仍作为 `nativeMessageId` 保留，不假定它等于客户端 ID。
同一原生 turn 存在权威 UserMessage 记录时，历史直接逐条恢复这些记录，跳过旧版
user_message 文字副本。response_item 中的 input_image/base64 视觉块仅按明确 native ID
或 client ID 补入对应 canonical userMessage，保留原始字节及完整视觉字段；start 与视觉
progress 共享 nativeMessageId，前端按显式 ID 合为同一 prompt，不重复文字或用户气泡。
不会按正文、时间、消息位置或整轮 turnId 推断图片发送者。

当前 Chat 的有效资源描述符优先显示，缺失元数据时由原生内嵌图片恢复。实时 user item
与原生 history 的视觉块新增可选展示字段 `weaconImageSha256`，按实际内嵌字节计算，
不读取外部图片、不修改发给模型的 input 或原生 session。只有已按明确消息 ID 关联的
prompt 内才用该 hash 与当前 ready resource.sha256 逐图比较，隐藏可证明的同图副本；
部分资源元数据失效时保留未覆盖的内嵌图片，不能因还有一张有效资源图就抑制整组。
旧 Agent 缺 digest 或 legacy 仅按文字配对时保留视觉，不推断相同表示。

最终 accepted/steering 回执归并复用同一逐图规则：只有明确消息 ID 匹配的原生资源
快照能覆盖缓存 receipt 附件，包含部分列表与显式空列表，防止旧 ready 元数据让失效
图片复活后再次压掉内嵌 fallback。canonical start 与视觉 progress 都携带当前资源
事实，image-only 输入同样有效；live 尚无原生快照时保留 receipt 附件。旧版只按文字/
时间展示配对的空快照不清除 receipt 的资源，未知字节身份也不吞图片。
普通 live started 与在途原生历史重叠时，同一明确消息 ID 的归约组也使用最新原生资源
快照，并仅保留一个 started 展示代表；保留原 live actionId 以维持 pending/Stop 关联。
不同 native item、thread/session 及无 ID 的 legacy 输入不因同文或 client 别名被合并。
该 explicit-ID 去重投影同时用于用户气泡和 pending baseline 计数，避免 A 的 live/history
副本虚增计数后吞掉下一条 B。新普通 optimistic 携带 request/message ID，可靠 client
别名或本次 action 可确认自身 B；别人的 C 即使同文也不能按总数确认 B。仅 baseline
之后新出现且确无 client 别名的旧输入继续使用旧 count 兼容，已有历史带 ID 不影响
新旧混合会话。history 合并保留 local 与 pending 状态使用同一确认函数；无 thread
的本地 B 可按精确 request/client 别名接回原生图片与附件，不通过文字继承 actor。

展示同时支持 `input_image.image_url`、原生 `image.url` dataURL 和 Claude base64 图片块；
MIME 仍限 png/jpeg/gif/webp，非法 base64/空数据拒绝，远程 URL 不获取、不生成 digest。
按字节的副本判断只作用于同一个已关联 prompt，不能跨真实输入合并多人同图。localImage
绝对路径继续仅通过当前 Chat 的资源目录、realpath、普通文件及元数据校验，不读取或
生成其他 Chat 的资源描述符。没有明确 ID 关联或 native/client ID 冲突的 response 图片
保留为独立的无发送者原生视觉画廊，移除文字和消息身份，不吞图片或猜 actor。
多人同轮发送同一图片仍是不同输入，不能按像素相同跨消息合并；因此极端无 ID 的副本
宁可保留独立视觉表示，也不把另一个真实输入的图片错误去重。旧版无 canonical 记录的
session 保留原 response_item 视觉与文字恢复行为。
持久 steering 凭据可依据原生 `client_id` 恢复实际 nativeMessageId。

Provider capability `messageAttribution:1` 仅在 generate-ts 同时证明
TurnStartParams/TurnSteerParams.clientUserMessageId 和 ThreadItem.clientId 时声明；
exec fallback 及旧 app-server 声明 0，普通旧聊天继续可用。

消息归属扩展不创建新的 action、完成结论或通知类型，沿用当前
started/progress/chat-done/chat-failed、callback outbox、执行记录与 owner 通知链路。
Platform 需先部署分享字段及发送者元数据迁移，再升级 Agent 后启用分享；旧请求兼容。

## 主会话及 Subchat 资料引用（2026-10-28）

普通 turn 和现有 steer 的 chat mention 新增可选服务端 `subchats`，保持子项原 Provider；
Platform 在普通发送、队列出队及插入时统一枚举同 Task/owner 的平台子会话，准备全部原生 session。
Agent 生成包含主/子关系、受控文件路径、快照时间和缺口的本地 JSON 索引，prompt 仍使用
`weacon-chat-session`，以 `format="session-index" subchat-count="N"` 标明索引路径。
只有实际包含子会话的引用要求消费 Agent `chatSessionGroups:1`；旧版明确提示升级，
普通单会话引用保持兼容。来源 Subchat 当前开关不影响历史资料读取。
完整 payload、落盘路径、缺失/失败处理及读取边界见
[`chat-session-transfer`](./chat-session-transfer.md#主会话及-subchat-资料引用2026-10-28)。
需更新 Platform 与消费 Agent，无 CLI/migration 变化；沿用原 callback、执行记录及通知。

## Stop 暂停子会话结果回注（2026-10-28）

Platform 的 `/command {command:"stop"}` 按 Chat 串行化回注与停止，先保存
`settings_json.subagentInjectionPauseId` 再下发原有停止命令。暂停写入失败仍尝试中断
当前 turn，本进程先用内存标记阻止自动回注，由既有队列恢复 worker 重试写入。
数据库不可写且进程在补写前退出时，未落盘标记无法跨重启保留；恢复写入后不再依赖内存。
Agent 返回没有活跃 turn、停止失败或超时，都不会主动解除暂停。

首轮及工具续聊结果继续保存在原队列，不取消子会话、不丢弃结论。回注准备结束后重读
暂停标记；已在途回注结束接收等待后才下发 Stop。回注接收等待为 8 秒，超时保留待回注
并沿用原接收去重，不把传输超时当作远端已经停止的证明。

网页发送、网页/User Bot 耐久队列、普通 Bot 私聊、平台 Bot prompt 卡片及 User Bot
表单续聊共用恢复入口。在接收输入时固定持久或临时暂停 ID，附件/权限准备及排队
期间不重新获取恢复授权；即时续聊也可解除尚未补写的临时暂停，不会被稍后补写重新挂起。
仅停止后新用户请求成功接收才恢复；自动继续、停止前队列项及
迟到的旧成功回执不能解除较新的 Stop。新建表单 Chat 不继承来源 Chat 的暂停/恢复标记。

用户 turn 在 Provider I/O 前按稳定 action ID 保存 `subagentInjectionResumeRequests`
恢复意图，记录自己看到的暂停 ID；意图写入失败不派发消息，允许用户安全重试。
HTTP 确认接收后比较并清除暂停；清除暂时失败不把已接收消息误报为发送失败。
既有 `started/chat-done/chat-failed` callback 校验 Task/Chat/Provider/Agent 与记录的
用户 action，再重试恢复。数据库错误向 callback route 传播，由 Agent 持久 outbox
重投，重启后也不需要重发用户消息。未确认接收的请求不会仅凭意图自行恢复。

新 Stop 使旧恢复意图失效；普通设置保存精确保留服务端恢复记录，不接受旧/伪造快照
追加记录。恢复后由既有回调或扫描继续 FIFO 回注，原用户消息队列调度语义不变。
仅修改 Platform 编排，不新增 migration 或 Agent payload/result/callback/通知格式，
无需发布 Agent/CLI。滚动部署需使负责回注的 Platform 进程全部使用此版本。

## 平台 Subchat 通知（2026-10-27）

主会话调用 `resume_subagent` 后，Platform 消费既有 `started` callback，持久入队一张
“子会话已续接”平台 Bot 卡片。回调仅等待数据库入队；独立 worker 负责飞书发送、退避重试
和租约过期恢复，不等待飞书响应后再启动 Agent。通知使用独立的 40 字符哈希幂等键，
与同轮完成通知区分，避免发送层截断 UUID 后冲突。

子会话正常 `chat-done`（首次派发、工具续聊及手动续聊）走已有成功完成通知链路，
生成站内 bell 和带结论、子会话链接的飞书卡片。结果回注动作本身不推送；主会话随后
完成自己的 turn 时仍走原通知。子会话失败/主动停止的通知抑制保持原行为。

先应用 Platform migration `061_subagent_notification_outbox.sql` 再部署；续聊端点在
预留轮次和派发前精确校验该迁移。新后台 worker 在迁移缺失时跳过扫描，不影响旧能力。
本次不改 Agent payload/result/callback，无需发布 Agent/CLI。

## Platform 会话引用校验（2026-10-26）

Platform 普通发送、耐久队列和运行中插入在解析引用及下载 session 前，统一清理正文中已删除的 Chat token 对应元数据；保留旧调用方及内部调用的无 token 引用。真实自引用继续拒绝，浏览器 API 返回 `CHAT_SELF_REFERENCE` 参数错误。已明确因自引用校验失败、且尚未派发的队列项，在用户重试时事务清理残留引用；正文仍有自引用则保留失败状态供修改，不改变 FIFO 或未决派发的处理规则。

旧插入凭据的草稿指纹仅在比较时清理残留引用，不改写原消息 ID、内容或指纹；`pending/unknown` 保持发送锁并查询原交付，确认后仅清空匹配草稿。完整引用后允许英文冒号等标点，粘贴链接时补齐必要的左侧分隔空格，避免有效引用被静默清除。

此为 Platform 派发前校验修复，Agent payload/result/callback 格式不变，无需升级 Agent/CLI 或新增 migration。校验失败不启动 Provider、不传输 session，也不新增执行记录或通知。

## 本轮发起人身份（2026-10-21）

普通 `turn` 新增可选服务端字段 `turnContext`：

```ts
{
  version: 1;
  actor:
    | { kind: 'user'; ssoId: string; name: string | null; email: string | null }
    | { kind: 'app'; id: string }
    | { kind: 'automation' | 'unknown' };
}
```

仅 User Bot 网关为普通消息、引用续聊、`/tasks` 与 User Bot 表单生成此字段，按实际发送者解析，
与消息一起进入耐久队列。不能使用 Chat owner、首轮发起人或用户正文覆盖；旧 User Bot 队列可按
原始 inbox 恢复身份，无法确认时使用 unknown。网页、定时任务、自动继续和 Weacon 官方 Bot
不产生此字段，也不参与身份能力协商；历史非 User Bot 队列中误带的身份字段在出队时忽略。
浏览器 API 不接受调用方提供的 turnContext。运行中 steer 和交互回答不属于该新增 turn 契约。

Agent 将身份作为 `<weacon-turn-context authority="platform">` 注入本轮系统级提示，
真人仅包含“本轮发起人 SSO ID / 姓名 / 邮箱”，不追加解释性规则。Codex/TraeX app-server
在首轮通过 developerInstructions 注入；resume 完成后、turn/start 前通过原生
`thread/inject_items` 追加仅含本轮身份的 developer message，不替换历史约束，也不产生用户消息。
只更新 thread/resume 的 developerInstructions 无法保证已加载线程生效，不能用它替代该注入。
CLI 明确不支持原生注入接口时仅记录一次兼容日志并继续原会话；参数非法或传输错误仍按原有失败处理。

User Bot 首轮 system prompt 同时带纯人员信息，旧 Agent 不需要识别新增字段也能读取首轮身份。
新 Agent 去除这个首轮人员块后保存静态规则，随后用结构化 turnContext 注入本轮身份，避免人员信息累积。
Claude/Pi 的原生系统提示参数可用时，在 resume 组合静态规则和本轮身份；旧 Claude CLI 不支持该参数时
沿用原有续聊。Codex exec fallback 无法可靠更新已恢复会话的 developer history，因此声明 Provider 级
`turnContext:0` 并使用旧协议，不通过 `-c developer_instructions` 假定身份更新成功；普通 exec 对话继续可用。
旧 Agent、旧 CLI、exec 模式的跨人续聊身份精度维持旧行为，升级到支持原生注入的模式后才改善。

新 User Bot 会话的静态快照位于 Task `sessions/weacon-prompts/<provider>-<chatId>.json`，普通会话不创建。
fork 同步复制并改写 Chat/session ID，失败回滚，delete-native 清理对应快照。非法身份字段仍拒绝执行。

Platform 对身份字段做可选能力协商：Provider 级 turnContext 覆盖 Agent 级标记；旧 Agent 缺少标记、
当前模式不支持或能力探测失败时，只从实际派发副本中去掉 turnContext，继续原消息，不阻断或要求升级。
原始队列的身份快照保留，后续重试仍可重新协商。新 Agent 接收无该字段的旧请求保持原有语义。
不新增 action、数据库迁移、生命周期 callback 或通知类型。


## Chat 业务状态自动流转（2026-10-19）

Platform 消费普通 `turn`（含省略 operation）的既有 callback：`started` 将当前 Chat
置为「进行中」(`in_progress`)，成功终态 `chat-done` 置为「待审核」(`in_review`)。
适用于普通、需求、协同、子会话及后台触发的 turn。中间文本、提问和非 turn 的
command/compact/history/options 不触发该流转；`chat-failed`（包括主动停止）
只封存该轮生命周期，不转待审核。app-server 与 exec fallback 共用该规则。

Platform 在发布 SSE、触发队列下一轮及原有终态通知前，在事务内校验 Task/Chat/Provider/
DevBox 归属并写状态；失败返回非 2xx，由既有 outbox 重试。
`settings_json.chatStatusLifecycle` 保存 action ID、原始事件时间、阶段及最近 32 个被后续
轮次替代的 action ID，用于跨重启消重和拒绝迟到旧轮次；Composer 保存保留该服务端字段。
不落 callback 正文、不新增 action trace/通知。不改变 payload/result/callback 格式，
无需升级 Agent 或新增 migration；缺失有效 `createdAt` 或身份字段的旧回调保持原处理，
不参与自动状态更新。既有历史对话在下一轮执行时开始流转，不批量回填状态。

## 运行中直接插入（2026-10-08）

- `steer` 新契约：`{ operation:'steer', taskId, chatId, sessionId, messageId, expectedRunId, text, resources?, mentions?, cwdRepo?, cwdPath? }`。`messageId` 是稳定逻辑消息 UUID，与 action attempt ID 分离；`expectedRunId` 必须来自该 Agent 的 `interaction-state`，不是 Platform action ID。
- `steer-status`：`{ operation:'steer-status', taskId, chatId, messageId }`，查询相同消息的发送凭据；必要时只读检查原生历史并更新本地交付状态，不会重新写入 Provider。
- 返回 `result.delivery:{status,messageId,runId,nativeTurnId?,nativeMessageId?,reason?}`。`status` 为 `accepted | pending | rejected | unknown`；仅 `accepted` 时 `ok:true`。同步最多等待 1 秒，随后返回 `pending`，后台继续确认。超时/断线为 `unknown`，明确前置校验或原生 JSON-RPC 拒绝为 `rejected`。pending/unknown 不能用新 UUID 自动重发。
- `interaction-state` 增加顶层 `runId/canSteer/reason`，以及 `steering:{supported,runId,canSteer,reason,resourceKinds}`。没有活动 turn、正在等待用户、不可插入命令 turn 或 CLI 不支持时关闭入口。
- Agent 在 task-local `message-deliveries/<chatId>/<messageId>.json` 原子持久化发送凭据与内容摘要。重复 ID 返回原结果；ID 对应内容或目标变化拒绝；凭据在 Provider I/O 前同时保存 provider/session 恢复标识；重启遗留 pending/unknown 只通过相同原生 session 的明确用户消息 ID 对账，确认后持久化 accepted，不会再次发送。Claude 使用原生 user UUID；Codex 仅在 rollout 保存了明确且匹配的原始 user item ID 时确认，排除生成的 native-N；TraeX 暂无可靠映射时保持 unknown。旧凭据缺恢复标识也保持 unknown，不信任查询请求补传的 session。
- Provider 确认后通过原 run 的可靠 callback 发出 `message-accepted`，包含 messageId/runId/nativeMessageId（若可确认）、text/mentions/公开 resources；不会另起 turn、订阅或终态通知。平台命令不能作为 steer 文本发送。

Codex 复用原生 `turn/steer`，传递 active `expectedTurnId` 与稳定 `clientUserMessageId`。旧平台仅发送 clientUserMessageId 的 steer 保留旧响应契约；新调用必须带 messageId/expectedRunId。exec fallback 不支持直接插入。

Codex 的普通 turn 与 steer 都允许未知 `/name` 文本作为 prompt。Agent 在发送前按当前 cwd 用 `skills/list` 精确匹配首个斜杠 token（支持 `plugin:skill` 名称），命中启用且有路径的 Skill 时附带原生 skill input，原始文本保持不变。自动查询最多等待 2 秒；未命中、禁用、查询失败或超时均回退为纯 prompt，不依赖浏览器 Skill 快照。显式 `mentions` 中的 Skill 仍严格校验。steer 仅拒绝平台命令 `model/plan/goal/compact/review/stop/skills/new`，普通发送保留这些命令的原有处理。

该行为需要配套更新 Platform 和 Agent；旧 Agent 的 steer 仍会拒绝斜杠 prompt。请求字段不变，旧 Platform 与新 Agent 的既有 turn、显式引用和交付凭据兼容。


## 功能与契约

Chat mention 不设固定数量上限，所有引用均解析为 `weacon-chat-session` 路径标签；逐会话校验及传输大小限制保持不变。需同时升级 Platform 与 Agent，旧 Agent 仍只处理前三个引用。

在 task worktree 内承载 Codex thread 对话、Composer options 与受控 slash command。默认由按 task 管理的 `codex app-server --stdio` 通过 JSON-RPC v2 驱动；同 task 的 chat 共享进程并按 thread 隔离，不同 task 使用各自的 `CODEX_HOME`。app-server 崩溃后下一次交互自动重启并用持久 thread id resume。显式设置 `WEACON_CODEX_APP_SERVER=0` 时，普通 turn 回退原 `codex exec --json`，options/command 不可用。

payload 按 `operation` 分七种：

- `turn`（默认，兼容旧平台）：`{ operation?:'turn', taskId, chatId, sessionId?, text, cwdRepo?, cwdPath?, mentions?, resources?, settings?, fullAccess? }`。`fullAccess` 默认 `true`；开启时使用 `approvalPolicy:'never'` + `danger-full-access`，关闭时使用 `approvalPolicy:'on-request'` + `workspace-write`，exec fallback 则不再追加 `--dangerously-bypass-approvals-and-sandbox`。`cwdPath` 默认 `.`，相对于选定的 cwd 基准目录。`mentions` 为 `{kind:'file',path}`、`{kind:'skill',name}`，或经 Platform 鉴权补全的 `{kind:'chat',chatId,taskId,sessionId,provider,source,label}`；chat mention 会解析为本机原生或已下载 session 路径，并以 `weacon-chat-session` XML 标签置于 prompt 开头。`resources` 支持最多 4 个 `[{resourceId,kind:'image'}]`，文字和图片至少有一个。文件 path 已由 `file-list` 搜索并以当前 cwd-relative 文本留在 prompt，Skill name 在 agent 端用 `skills/list` 重新解析为 `{type:'skill',name,path}`，图片 resourceId 在 agent 端重新解析为 app-server `{type:'localImage',path}`，均不信任浏览器绝对路径。`settings` 支持 `{model,effort,collaborationMode:'default'|'plan'}`。首轮 `thread/start`，后续 `thread/resume`，然后 `turn/start`；当文本为 `/goal <目标>` 时，会在同一正常 turn 前调用原生 `thread/goal/set`，因此既设置 thread goal，也保留可见对话和流式回复。
- `options`：`{ operation:'options', taskId, chatId?, sessionId?, cwdRepo?, cwdPath? }`，同步返回经裁剪的 `{models,skills,currentModel?,currentEffort?}`。已有 session 优先通过只读 `thread/read(includeTurns:false)` 查询配置；元数据缺失或新 session 通过 `config/read(cwd,includeLayers:false)` 查询用户有效配置并按模型目录补默认值。只透出模型与强度，不暴露完整配置或 Skill 绝对路径；每次元数据 RPC 最多等待 2 秒；所有读取路径均不可用时才省略未知值。Platform 按 Codex Chat/session 隔离 options 缓存，显式 Chat settings 优先于运行时值。
- `steer`：`{ operation:'steer', taskId, chatId, sessionId, text, cwdRepo?, cwdPath?, mentions?, resources?, fullAccess?, clientUserMessageId? }`。仅用于已有活动 turn；Agent 读取当前 `turnId` 作为 `expectedTurnId` 调用原生 `turn/steer`，把队列 prompt 注入同一个 turn。Platform 将稳定的队列项 UUID 同时作为 action id 与原生 `clientUserMessageId`，使重试和跨标签页竞态保持同一用户消息身份。文字、图片、文件、Skill 与 chat mention 使用普通 turn 相同的校验和输入格式。成功同步返回 `{steered:true,chatId,sessionId,turnId}`，Platform 立即插入可去重的本地 user 事件，在右侧展示该 query；turn 结束后的原生 history 对账确认新增 user turn 后替换本地事件。不建立第二个事件订阅、不产生独立终态 callback 或通知；turn 已结束、不可 steer 或并发前置条件失效时返回失败，Platform 保留原队列项且不展示 user 事件。协同队列项不显示注入入口，服务端也拒绝带协同目标的 steer。
- `history`：`{ operation:'history', taskId, chatId, sessionId }`。优先查找 `~/.weacon/tasks/<taskId>/sessions/codex/sessions/**/rollout-*-<sessionId>.jsonl`，存量对话透明回退 `${CODEX_HOME:-~/.codex}/sessions/**/rollout-*-<sessionId>.jsonl`，把原生 user/agent/tool 记录转换成现有 app-server 回放事件并同步返回。用户消息的 `local_images` 会还原为公开 `resources` 描述符；只接受当前 chat 私有资源目录中仍有 ready metadata 的图片路径。原生 message 中的 `input_image` data URL 会保留在回放事件中，原生 `ImageView` 工具事件也会保留其 `file://` 图片路径，供 Platform 多模态渲染。历史文件不设大小硬上限：累计不超过 64 MiB 沿用内存解析，超过后转入 Worker 分块逐行解析（详见下方资源边界）；去重索引轻量扫描与事件生成分离，不保留全部原始行。不启动 app-server、不修改 rollout、不产生 callback/通知；Platform 刷新使用该结果，旧 Agent 或改造前会话才读 `callbacks` 兜底。
- `command`：`{ operation:'command', taskId, chatId, sessionId, cwdRepo?, cwdPath?, command, args? }`。白名单为 `goal`（原生 `thread/goal/get|set|clear`）、`stop`、`compact` 与 `review`。`goal`、`compact`、`review` 执行前先 `thread/resume`，保证 Agent/app-server 重启后从磁盘恢复的历史 thread 可直接执行命令；`stop` 只操作当前活动 turn，不为休眠 thread 启动 app-server。任意 app-server method 不透传。
- `interaction-state`：`{ operation:'interaction-state', taskId, chatId, sessionId }`。返回当前 app-server 内存中的 `{ pending, active }`，用于页面刷新、SSE 重连或 Platform 蓝绿切换后恢复尚未回答的 `item/tool/requestUserInput` 卡片。
- `answer-interaction`：`{ operation:'answer-interaction', taskId, chatId, sessionId, requestId, answers }`。`answers` 以原生 question id 为 key，值为字符串或多选字符串数组；Agent 无损组装 `ToolRequestUserInputResponse` 并回复最初的 JSON-RPC request，已失效或重复提交返回错误。

原来源 thread 默认使用 `approvalPolicy:'never'` + `danger-full-access`，保持原 `--dangerously-bypass-approvals-and-sandbox` 行为；关闭 `fullAccess` 后改用按需审批与工作区沙箱，headless app-server 会拒绝额外提权请求，避免静默恢复为全授权或无限等待。原来源新 thread 的 app-server 设置 `CODEX_HOME=~/.weacon/tasks/<taskId>/sessions/codex`，sessions、shell snapshots、tmp 等运行数据归 task 所有；auth、config、hooks、plugins 和 skills 直接软链用户常规 Codex home，始终使用全局配置。旧 Task 独立配置首次迁移时保留 `.task-backup`。若 thread id 只存在于旧全局 home，则为它复用旧 home 对应的 app-server，history/resume 不受切换影响。新会话的 `cwdPath` 始终相对于任务共享 `worktree/` 根目录；`.` 永远就是 `~/.weacon/tasks/<taskId>/worktree`，单仓也不例外。单 repo 目录由 platform 显式写入 `cwdPath`，浏览器旧 repo-relative 记忆不会跨版本复用。`cwdRepo` 仅为已启动旧会话保留兼容，使实际目录不漂移。agent 通过 `realpath` 拒绝绝对路径、`..`、非目录以及越过基准目录的软链接。platform 只允许在首条消息前选择并持久化目录，之后所有 turn/command 复用该值。异步 operation 成功接收后立即返回 `{ started:true, operation, chatId, sessionId? }`；首轮 id 尚未生成时省略 sessionId，由首个 callback 持久化。

Platform 只等待接收确认，不等待 Codex turn：接收等待超时即返回 504，默认值及调用方显式覆盖规则见 [ACTION.md](../../ACTION.md)；
过期租约或熔断状态返回 503；失败只影响当前 DevBox。

### 全局 hooks 自动信任（2026-10-14）

app-server 路径在非临时线程的 `thread/start` / `thread/resume` 前，通过
`hooks/list` 读取当前定义，为继承的用户全局 `hooks.json` 和 `config.toml`
内联 hooks 写入原生 `hooks.state.<key>.trusted_hash`。新 Task 路径产生的
新 key，以及下一轮发送前修改的 hook，均自动授权；与 `fullAccess` 开关独立。
只处理启用且未受管的用户级 hooks，来源文件必须经 realpath 对应全局文件，
Task `config.toml` 也必须与全局配置是同一文件。全局禁用会同步到 Task key，
原生记录按来源文件真实路径与 event/group/handler 位置匹配，兼容全局目录的
路径别名；其他 Task 的禁用记录不作为全局策略。禁用项不自动授权。
Task Home 的 `weacon-global-hook-disables.json` 只记录 Agent 继承产生的禁用，
在原生配置写入前原子保存，版本冲突时撤回本次记录。全局恢复启用时，
只撤销这些继承的禁用，可跨 Agent/app-server 重启恢复；Task 原本独立禁用
的 hook 保持禁用。被移除的 hook 会清理继承记录。
不自动信任项目级、插件或其他来源，不打开 hooks feature 开关。

授权使用 `config/batchWrite` 的版本校验与原子写入，同一 Agent 对共享配置
串行编辑，版本冲突最多重试三次。使用 `reloadUserConfig:true` 更新已加载
线程的 hook 定义；其他 Task 或终端已授权的定义更新、禁用与移除同样在
该 manager 下一次 start/resume 时重载。原生配置重载也会应用 Codex 支持的
其他用户运行配置；当前 Chat 的显式模型/权限参数仍由既有 turn 参数传入。
只读 options/history、正在运行 turn 的 steer、临时标题生成不触发授权。
不使用对当前 app-server 无效的 CLI hook-trust bypass 参数。

旧 Codex 不支持 `hooks/list` 时，仅在 Agent 日志提示一次并保留原生行为；
已支持接口的查询、权限或写入失败通过既有 action 失败路径回报，不静默
宣称已授权。exec fallback 保持原生信任规则。该准备步骤不新增 action、
callback 阶段或通知；普通 turn 的准备失败沿用 `chat-failed` 与已有终态通知，
成功后 hook 执行事件继续通过原生 app-server progress 传递。

## Callback、执行记录与通知

Platform 的 Codex 模型/强度级联选择器独立于 TraeX 实现，保存当前 Chat 的
`settings.model` 与 `settings.effort`，供后续 `turn/start` 消费。显式空字符串
`effort:''` 表示恢复运行时默认；显式切换模型而未指定强度时，也不得继承旧模型
的线程强度。Agent 在这两种情况下传递 `effort:null` 与
`collaborationMode.settings.reasoning_effort:null`。未设置模型/强度的旧会话仍
继承原线程配置。模型选择只产生即时 UI 反馈，不创建模型 turn 或完成通知。
Platform 在同一进程内按 Chat 串行化设置保存与自动队列派发，派发前重读设置；
已进入派发的轮次及当前 turn 的 steer 不被新选择修改。该串行范围与现有队列
drainer 一致，不提供跨 Platform 进程的分布式锁。

旧线程缺少模型/强度元数据或 `thread/read` 不可用时，options 继续通过
`config/read` 读取用户在当前 cwd 下的有效配置；已知线程模型优先，不把另一
模型的用户默认强度混入其中。缺省强度由选中模型的目录默认值补齐。Platform
选择框与顶部模型标签使用同一套 Codex 显示解析，只回填显示、不持久化用户默认值。

app-server callback payload 都含 `chatId, taskId, sessionId, seq, operation, protocol:'codex-app-server-v2'`：`started` 另含 `{cwd,text?,mentions?,resources?,command?}`，图片只有公开描述符、不含绝对路径；`progress.event` 为 `{method,params}` JSON-RPC notification，并保留 `thread/tokenUsage/updated`、`contextCompaction` item 与旧版 `thread/compacted`，供 Platform 展示当前上下文占用和压缩记录；`turn/completed` 派生终态 `chat-done` / `chat-failed`，成功的 `chat-done` 另携带截断后的 `answer`，供 Platform 重启后的通知重试恢复使用。exec fallback 使用 `--image <path>` 并继续原 JSONL `{event}` / stderr 结构，平台读侧同时兼容两代历史；两种执行模式在用户终止时均发送 `chat-failed { interrupted:true, error:'当前对话已终止' }`，不触发成功回复通知。

父 thread 的旧版 `collabToolCall/spawn_agent` 或新版
`collabAgentToolCall/spawnAgent` 产生 child thread id 后（兼容单 ID 与
`receiverThreadIds` 数组），Agent 会继续转发该 child thread 的
`turn/started`、`turn/completed`、tool item、message 和 warning 事件，并保留原生
`threadId`。Platform 据此把 child 消息和工具调用收进父对话内的 subagent 折叠树；
child turn 不派生父对话终态，父 thread 的完成/失败语义保持不变。未知 thread 的事件
仍然丢弃，避免同一 app-server 中其他 chat 的内容串入当前 action。

父子关联和 child 事件持久化到 Task-local `weacon-subagents/<sessionId>.jsonl`，
后续 turn 从该记录恢复可信后代集合。Platform 同时解析 `agentsStates` 的状态和
结果；父 turn 完成不再推断子线程成功。history 对存在可信 spawn 记录的 child
补读同一 Codex home 下的原生 rollout，仅补 spawn 时间之后的非 user 输出，
并按 item ID / turn ID 去重，保留正文相同的不同消息；合并事件时间后重新分配
回放 seq，防止较早的补读 started 覆盖完成状态。单次补读最多 128 个 child，不限制累计字节数；sidecar 的写入、读取和 fork 也不按大小截断。
fork 复制的 sidecar 标记为继承快照，只供回放，不参与实时后代发现和原线程历史补读。
没有可信关联记录的存量会话不自动恢复 child，以避免跨 Chat 内容混入。

`item/tool/requestUserInput` 不再自动返回空答案。Agent 保留原 JSON-RPC id，发出 `interaction-request` callback 并保持 turn 挂起；回答后发出 `interaction-resolved`。Platform 与 Claude Code 共用交互卡片和 `/interaction` API，并按 `taskId + chatId + toolUseId` 在浏览器缓存未提交草稿，同时向会话 owner 发送待回答飞书卡片。敏感问题使用密码输入且不进入 localStorage。pending 状态只存在 Agent/app-server 进程内；Agent 重启会使原生 turn 与请求一起失效，不伪造可继续回答的卡片。原生 rollout 中成对出现的 `request_user_input` function call 与 output 会恢复为已回答卡片，未配对记录不恢复为可回答状态。

与 Claude 对话一致，该 action 不写 Platform `action_dispatches`；Agent `0.0.31+` 的 callback 也不写 `callbacks`，platform 只在内存中消重、聚合最后一条 `item/completed(agentMessage)` 并发布 chat SSE。成功终态仍生成小型 Weacon bell 通知，并按 `task_chats.owner_sso_id → users.email → 飞书 open_id` 私聊当前用户。网络、限流等可重试发送失败令 callback 返回 500，由 agent outbox 使用同一 `eventId` 重投；明确内容拒收和禁收按本文补丁处理。飞书发送使用 `actionId` 作为 `uuid` 幂等键。outbox flush 单飞且按 `eventId` 去重排队，避免旧失败事件在内存队列中反复追加并饿死新 callback；HTTP 非 2xx 会记录截断后的响应正文。历史无 `answer` 的终态在 Platform 重启后按 stale 事件确认并跳过通知，避免形成永久毒事件。

callback 在网络发送前仍进入 DevBox 持久 outbox；Agent `0.0.31+` 时 Platform 确认后不落库，实时增量只走内存 SSE。滚动升级期间，旧 Agent 临时继续落 callback 作为刷新兜底；升级后自动改从 Codex 原生 rollout JSONL 恢复完整历史。

运行态与 Claude 共用 agent 实例/active-chat 租约，Platform 直接展示 `running/stale/idle`，不回查 callback。优雅关闭会 interrupt app-server 的全部 active turn、终止 exec fallback 子进程并等待终态落入 outbox。

Platform 对话页在运行态由 `running` 收敛为 `idle`、以及移动页面重新回到前台时，会重新读取原生 rollout JSONL 并用完整快照校正当前消息流。这是纯内存 SSE 在移动网络切换、浏览器后台挂起或 Platform 蓝绿切换期间丢失增量时的读侧补偿；不会产生 callback 或通知。

DevBox 必须安装并登录 Codex CLI。bypass approvals/sandbox 允许 Codex 在用户 worktree 完整工作，属于高危能力，仅限可信 LAN。

## 上下游依赖

- 上游：platform task 对话 UI；对话 owner 与已登记的协同发起者均可续接同一 thread，团队旁观者保持只读；provider 选择通常由 `aiagent-capabilities` 决定。
- 实现：`weacon-agent/src/actions/tasks.ts`、`src/codex-app-server.ts`，由 `src/actions/index.ts` 分发；依赖 `task-create` 的 worktree、本机 Codex CLI/登录态，以及 `file-list` 提供的文件 mention 搜索。
- 下游：platform callback route 只持久化 thread id 元数据并发布 chat SSE；新 Agent 的对话内容仅持久化在 DevBox Codex rollout JSONL，旧 Agent 临时使用 callbacks 兜底，运行态来自 agent `active_chats`。

## 历史读取资源边界

原生 JSONL 不设单文件或累计字节数硬上限。单次读取累计不超过 64 MiB 时沿用主线程内存解析；
超过后整次读取转入 Worker，判断覆盖主会话、sidecar 和实际补读的子会话。Worker
对大文件按 1 MiB 分块扫描，长行片段只在行结束时合并一次；两遍扫描复用同一个
文件描述符与起始字节范围，期间追加的数据留待下次刷新。最终仍一次返回原有事件结构。

每个 Agent 最多同时运行 1 个历史 Worker，另允许 8 个请求排队；相同 provider、
home、session、chat 与资源目录的并发请求共用结果，完成后不缓存。排队与执行合计
45 秒超时，超时或异常后终止 Worker 并释放文件描述符；Platform 历史请求等待上限
为 60 秒。超出队列容量会返回可重试错误，沿用 Platform 现有 callback 回退逻辑。
逐行 JSON.parse 仍需容纳最大单行，最终事件和响应序列化也会占用内存。

## 通用 Subchat（2026-09-22）

`turn` 增加可选 `subagentEnabled?: boolean`，缺省为关闭。
开关仅控制工具挂载，不追加 Subchat system/developer prompt；工具描述要求仅在用户明确要求
使用 `dispatch_subagent` 时调用，不引导替代 Provider 原生 subagent。
开启时顶层主会话可调用 `dispatch_subagent({prompt,label?,provider?})`，工具只等待派发确认，
不等待子任务完成。`provider` 可选 `claude-code | codex | traex | pi`，省略时沿用主会话 Provider。
子会话使用独立原生 session、同一 Task/cwd；同 Provider 继承派发 turn 的模型、权限与计划设置，
跨 Provider 使用目标端默认模型、不复制源 model/effort，仅继承目录和权限/计划约束；`parent_chat_id` 非空及协同 turn 不得再派发。

Provider 只持有每 turn 独立的 Task/Provider/Chat opaque token，经本机
`POST /internal/subagents` 调用 Platform；绑定凭证不进入 Provider。
本机从 token 解析归属和派发 turn 权限快照，不采信模型提供的身份或权限。
开关关闭后禁止新派发，已启动的子会话仍完成并回传；仅首个派发 action 的结论回注。

自动回注使用稳定的 `subagentInjectionId`；每次传输重试生成新的 action ID，避免
reverse SSE/WS 返回上次 busy 拒绝的缓存结果。action ID 保持 80 字符以内，
callback 可从 attempt ID 还原逻辑回注 ID，也兼容旧的稳定 action ID。Agent 在 Task-local
`subagent-injections/<chatId>/` 保存接收凭据，重复请求返回既有结果；明确 busy 拒绝可重试。
生命周期 callback 也可确认接收。若 Agent 恰在接收保留与实际启动之间崩溃且没有任何
确认记录，保留 unknown、不自动重复执行，需根据原 action/session 对账。
Platform 只在确认接收后标记 injected，并定期重试数据库中的待回注项。

聊天 trace/history 沿用现有约定。子会话成功、失败或主动停止均收敛 run，
子会话成功终态走普通 bell/飞书完成通知；回注动作本身不推送，主会话后续完成仍沿用原通知链路。
终态数据库写入失败必须让 callback 重试。已有 schema 与设置字段不迁移。

通过每 thread 临时 `config` 挂载 stdio MCP。已加载的 thread 会忽略 resume 的新 MCP
配置，因此普通续接先对空闲目标 `thread/unsubscribe` 再 `thread/resume`，不重启共享
app-server；旧 CLI 不支持该操作时需要升级。首次 thread ID 由原生返回，不能预造 UUID。
exec fallback 使用仅本进程的 `-c mcp_servers.weacon-subagent.*` 配置；禁用条目也
提供有效的 command/args/env transport，开启时显式设置 enabled=true，覆盖可能残留的禁用值。
`started` 增加 `subagentFullAccess`，用于异步回注恢复实际权限。

`started.subagentFullAccess` 仅在 callback 携带有效原始 `createdAt` 时更新平台权限快照；
更新与 `settings_json.subagentPermissionAt` 的时序比较在同一条 SQL 中完成。
迟到事件不覆盖较新的 turn，同时间戳优先保留限制，无时间戳事件不作为新授权。
模型、目录等普通设置保存保留数据库中最新的这两个运行时字段，不能用旧快照覆盖。

## Subagent 续聊（2026-10-14）

开启现有 Subagent 开关后，顶层主会话同时可用
`resume_subagent({subagentId,prompt,requestId?})`。`subagentId` 为派发工具返回的 Chat ID；
`requestId` 是可选 UUID，工具首次调用自动生成，传输超时后必须复用返回的 ID。
工具只等待接收确认，续聊复用子会话原 Chat、原生 session、model 和 cwd。
执行权限受当前主 turn 约束；任一会话为 Plan 时保持 Plan，Claude 受限续聊使用 manual。
子会话与协同 turn 不挂载两个工具；服务端校验归属同主会话、Task 和 owner，按子会话原 Provider 续聊。
正在执行、等待用户、首次派发未终态、未知接收状态、已归档 Task 或缺少 session 时拒绝新一轮。

本机 broker 新增 `POST /internal/subagents/resume`，仅接受持有 Subchat 权限快照的
Task/Chat opaque token，过滤模型提供的身份/权限后代理平台 `POST /api/subagent/resume`。
平台 action 继续使用现有 `turn`，增加可选 `subagentRequestId`，设置 `resume:true`、
原 `sessionId`、`subagentEnabled:false`；该字段缺省不影响普通聊天。
`aiagent-capabilities.result.subchatResume === 1` 为旧 Agent 门禁。

Platform migration **056** 新增 `weacon_subagent_turns`，每个工具续聊轮次有独立
run/action ID 与结论回传状态；原 `weacon_subagent_runs` 的首轮记录保持不变。
新功能精确校验 056 checksum；未应用时旧派发、普通对话和原回调仍可运行。
同一子会话在事务中锁定 Chat 预留轮次；同 requestId/正文重试只返回已有状态，
ID 对应目标或正文变化拒绝。状态为 dispatched/unknown/done/failed/rejected；
明确未发送或 Agent 拒绝为 rejected，不回传结果；超时和断线保留 unknown，不重复执行。

Agent 在 Task-local `subagent-resumes/<chatId>/<requestId>.json` 保存接收凭据，
明确拒绝可重新尝试；接收未知保留凭据、生命周期 callback 可确认接收，重启不自动重放。
`chat-done/chat-failed` 仍按现有 outbox 投递，Platform 以 action ID 仅结束对应轮次。
工具续聊的成功、失败和主动停止均产生本轮结果回传，手动打开子会话续聊不自动回传。
回传队列合并首轮与续聊轮次，续聊以 runId 作为 `subagentInjectionId` 去重；
主会话忙时持久等待，定期恢复。结果标签保留原 subagent-chat-id，增加 run-id/status。
子会话成功终态走普通 bell/飞书完成通知；回注动作本身不推送，主会话后续完成仍沿用原通知链路。

涉及 `platform` 与 `weacon-agent`，无需更新 `weacon-cli`。
先应用增量 migration 并部署 Platform，再发布 Agent；旧调用契约保持兼容。

## Skill 来源标签（2026-10-21）

`options` 返回的 Skill 条目新增可选 `origin`：
`{ scope:'system'|'user'|'project'|'unknown', official?:boolean, plugin?:boolean, pluginName?:string }`。
Claude 在 `commands` 的 Skill 项携带该字段，其余 Provider 在 `skills` 项携带。
`scope` 统一表示系统、开发机用户级或项目级来源；有效 Weacon 托管 marker 归为
`system + official`，插件标记与 scope 独立。Provider 原生 scope 优先，已知目录用于补齐；
Task Home 的全局软链按真实来源识别。无法确认时为 unknown，不按名称猜测。
来源识别只在 DevBox 读取元数据，不向浏览器新增暴露 Skill 绝对路径。

Platform 两套 Composer 共用来源标签组件，覆盖 `@`、`$`（已有入口）和 `/` Skill
选择；普通命令不加 Skill 标签。旧 Agent 缺 origin 时仅使用其已有可靠 scope/location
补齐，否则显示「来源未知」。新 Agent 与旧 Platform 保持兼容；不新增 migration。
本变更只扩展已有只读 options 结果，不创建模型 turn、callback、执行记录或通知。
完整来源识别需部署 Platform 并升级 weacon-agent，weacon-cli 无变更。

## 跨 Provider Subagent（2026-10-27）

`dispatch_subagent({prompt,label?,provider?})` 新增可选 `provider`，值为
`claude-code | codex | traex | pi`；例如 Claude 主会话可指定 `provider:"codex"`。
不传保持原行为；非法值在工具、本机 broker 和 Platform 校验时拒绝，不静默回退。
本机 broker 只透传目标 Provider，主会话身份和权限仍取当前 turn 的 opaque token。
Platform 按目标 Provider 建 Chat、选择已有聊天 action、初始化原生 session 和系统身份。

同 Provider 保留模型等设置。跨 Provider 只继承 cwd 与权限/计划约束，模型和 effort
采用目标端默认配置；不携带源 Provider 模型名及运行时元数据。Claude 的 Plan 映射为
目标端 Plan；其他受限 Claude 模式跨 Provider 收敛为 fullAccess=false。
目标为 Claude 时使用 fullAccess/manual/plan 对应权限模式，不扩大主 turn 授权。
`resume_subagent` 保留子会话 Provider、模型、cwd 和原生 session，继续受当前主 turn 限制。

结果按主会话 Provider 回注原 session，沿用现有 callback、接收去重、执行记录和通知
链路；不新增 action、callback、通知或数据库 migration，子会话仍不能嵌套派发。
目标 CLI 需在同一开发机安装并完成认证，缺失时沿用已有聊天 action 错误路径。
已确认派发后的首轮 `chat-failed`（含启动/认证失败、主动停止）会原子保存 failed 状态与
失败原因，再经既有结果队列回传主会话；主会话忙、回传失败或重启后继续重试，保持原回注 ID。
重复/迟到 callback 不改写已终态的原因；手动续聊不产生新的自动回传结果。
同步派发拒绝由工具直接报错，不重复回传；历史 failed 且无 answer 的记录不补发。
此修复只需更新 Platform，沿用已有 callback 字段和数据库列，无需 migration 或额外通知类型。
需要先部署新 Platform，再发布/升级 weacon-agent；旧 Agent 仍按原协议派发同 Provider。
新 Agent 不应先接旧 Platform（旧端不识别 provider，无法保证跨 Provider 路由）。

## 个人 API 模型 / LiteLLM 直连（2026-10-28）

个人设置仍通过 `/api/user/codex-api` 保存 owner-scoped 服务商、加密 Key、手工模型
列表及启用开关；沿用 migration 061，不新增或修改 SQL 字段。原 `verifiedAt` 忽略，
不执行模型探测、能力验证或服务商模型发现。原来源会话保留全局 Provider 与登录方式。

用户选择个人 API 模型后，公共 `dispatchAction` 从 Chat 重新取得来源绑定，检查最新
总开关、模型启用、声明能力、Agent/Task 归属和 `providers.codex.personalApi === 2`。
`turn` 及 `command:compact|review` 的 `codexApi` 只含 `{binding, alias, actionId}`，
其中 binding 为 `{providerId,version,modelId}`；不携带 Key、上游地址或推理票据。
派发副本的 settings.model 转换为上游 Model ID，持久 Chat 仍保存前端别名。

Platform 下发前持久化最小 `weacon_action_dispatches` 索引，Agent 使用绑定凭据请求
`POST /api/agents/codex-api-config`。接口校验 Agent、Task、Chat、owner、有效派发记录、
已派发模型绑定和当前配置后，以 no-store 响应返回所选 Key、Base URL、Model ID、该
服务商的启用模型及当前 Weacon chatId。Key 仅经该接口交给 Agent，不进入 action、
反向通道队列或本地 action audit；同来源切换下轮模型不会改变已派发轮次的模型。

Agent 在 `<task-codex-home>/personal-api/<chatId>/` 管理独立 CODEX_HOME：

- `config.toml` 从全局配置解析为副本，保留 MCP 等其他配置，覆盖 model、review_model、
  model_provider=`litellm` 和 model_catalog_json；移除可能覆盖所选来源的全局 profile、
  继承的 effort/context/service-tier 默认值。配置不软链回全局，也不继承 auth.json。
- `[model_providers.litellm]` 写入用户选择的 base_url、env_key=`LITELLM_API_KEY`、
  wire_api=`responses`、requires_openai_auth=false、supports_websockets=false。
- `http_headers` 写入 x-pass-extra（session_id 为 Weacon chatId）及
  x-model-max-output-tokens=`32000`。新建服务商默认 Base URL 为用户指定的 LiteLLM 网关。
- `model_catalog.json` 按该服务商的启用模型、名称、图片及 effort 声明生成，启动时原生加载。
- 所选 Key 仅注入本 Chat 的 Codex 子进程环境变量，不写 config、catalog、全局环境或 shell rc。
  config/catalog/来源 marker 原子写入，权限为 0600；stderr、RPC 错误及通知的文本字段对当前 Key 脱敏。
  method、原生 ID、模型名、type/status 等协议字段及交互选项值保持原样，避免短 Key
  碰撞协议内容导致路由、终态、审批或交互回答失效。

每轮先停止本 Chat 空闲 app-server，再更新配置和 Key、重启并恢复原 thread。
`thread/start` / `thread/resume` 显式使用所选 model 和 modelProvider=`litellm`，避免旧
thread 元数据恢复旧模型或旧平台代理 Provider。活动 turn 不改源；stop、交互和历史
仍复用该 Chat manager。原生 rollout 与 Task sessions 共享，Fork 保留来源绑定；
独立进程空闲 30 秒退出。缺授权的个人 turn 拒绝执行，也不回退 exec 或原来源。

推理链路为 `Codex → 所选 LiteLLM /v1/responses`，由 Codex 原生处理 SSE、工具结果、
reasoning 和压缩。不再经过 Platform 转发、请求改写、短期推理票据或压缩 hash 校验；
旧 `/api/agents/codex-api-ticket` 与 `/api/agents/codex-api/*` 返回 410，不接触上游。
已发布 migration 061 保持不变，compactions 旧表保留、不再读写，避免破坏旧库兼容。

Chat 来源锁和摘要换源规则保留。个人 API 队列遇到明确忙碌拒绝后，Platform 在更换 action ID 的
事务内同步消息归因，保留原消息 ID 供后续建聊和 Subchat 校验。Bot 队列重试同时迁移其消息和回复
Outbox 关联。已接收及结果未知仍沿用原派发 ID。普通 turn 沿用原有
callback、SSE、业务状态、audit 和完成通知，不新增 action/callback/通知类型。

部署先更新 Platform，再发布/升级 weacon-agent。只有 personalApi:1 的旧 Agent 无法
执行新个人 API 轮次，会明确提示升级；新 Agent 不应接旧 Platform 的代理配置。
原来源与其他 Provider 无需新能力。新平台停止旧代理，切换时旧代理活动请求可能中断，
应在相关个人 API 轮次空闲后切换；已有原生 session 可由新 Agent 继续恢复。
CLI 无改动，本轮无需新增 migration，不修改全局 config/auth 或 shell 启动文件。

本机 Codex 0.162.1 的离线检查覆盖配置和模型目录原生加载、直接 HTTP Responses、
两个自定义 header、工具调用及结果续接、更新 Key/模型后恢复原 thread 与空闲退出；
不使用真实 API Key 或访问收费网关。

## 定时配置立即触发（2026-10-28）

Platform 的手动触发创建独立 run/config 快照后，复用定时 runtime 调用本 action。
不新增 payload、callback 或 Agent action 能力门禁；仍创建新 Chat，按既有规则准备
原生 session、Task/Chat 可信身份和 scheduled trigger 关联 ID。运行来源及请求 ID
保存在 Platform 的独立手动运行表（migration 062，仅新增表、不改变原自动运行表或索引），
重复提交不重复派发。新 Platform 在 062 缺失时保留原自动链路，手动入口明确提示迁移。手动运行不消费自动计划，
通知、关注人、callback 终态收敛和 action 本地审计沿用现有链路。Platform 的手动
Prompt 事件使用已有 trigger=user，自动运行仍为 scheduled。
新命令需发布/升级 weacon-agent 与 weacon-cli；平台网页调用不要求升级执行端 Agent。

## 用户 Bot 原生文件附件

用户 Bot 当前/直接引用消息中的原生文件附件复用已有 `resources` 与文件路径输入，普通 @、`/tasks` 行为一致；单文件 10 MB、每轮共 4 个附件。群聊直接引用的卡片和合并转发可携带可读正文、可下载附件及缺失提示，范围见 [chat-resource](./chat-resource.md#用户-bot-原生文件附件)。URL 和飞书文档链接不自动下载或导出。Agent payload、callback 和通知不变。

## 本地终端会话（2026-11-12）

本地 Codex 会话的 `history` 携带 `localSession:{locatorId,providerHomeKey,sessionId}`，复用既有原生解析器和大文件 worker；已登记本地 Chat/Task 的运行控制在 Agent 分派前拒绝，且不创建托管 Provider Home。

本地登记和生命周期元数据走独立鉴权业务 API，不新增 Action trace 或 callback；原生正常完成可携带完成标识及最终回答，复用平台原有完成通知。通知发送失败由本地持久队列重投，本地卡片只提供查看入口，不开放续聊；已有 Action 的执行记录与通知语义保持不变。协议、升级顺序及来源边界见 [本地终端接入](../../docs/guidance/local-terminal-chats.md)。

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

## CLI 操作本人对话（2026-12-07）

现有 Chat 的 CLI 请求按调用机绑定的 Weacon SSO ID 核对目标 Chat 归属，可跨 Task 和 DevBox。
`sourceContext` 用于校验与记录请求来源，已有 `sourceTurn` 格式继续兼容。网页分享续聊单独授权，
旧队列项按入队时记录处理。目标设备、Task 状态及本 Provider 的能力约束仍适用。部署 Platform
即可使用新的鉴权规则，收敛到现有 action、callback、执行记录和通知。完整规则见
[CLI 操作本人对话](./task-chat-send.md#cli-操作本人对话2026-12-07)。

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
托管对话复用原 session 发起普通续聊轮次，`resources` 支持图片和普通文件。
已开放续聊的本地终端只接受普通文字，仍按原运行实例调用 `local-send`，未知结果查询 `local-receipt`。
确认接收后更新原卡为「已回复」，结果未知时只核对原提交。沿用原 action、callback、执行记录与完成通知。
合批与附件限制见 [平台 Bot 引用完成卡片](./chat-resource.md#平台-bot-引用完成卡片)。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-16 | 平台 Bot 私聊支持直接引用可回复的完成卡片续聊，沿用原有接收回执和通知。 |
| 2026-12-16 | 用户 Bot 群聊直接引用中的可读资源复用既有附件输入，协议不变。 |
| 2026-12-15 | 按 Chat 和原生 session 识别挂载的桌面对话，同一托管 Task 的其他对话仍可正常查询和发送。详见[桌面对话的 Task 边界](../../ACTION.md#desktop-mounted-task)。 |
| 2026-12-14 | 网页支持在光标处追加不同的 DevBox／Task 标签，发送、排队和历史回显保留全部目标。 |
| 2026-12-11 | Orchestrator 按来源 DevBox 校验托管 Chat 的派单权限。 |
| 2026-12-10 | Codex 插件 Agent 派发复用顶层 Chat 的首轮接收协议。 |
| 2026-12-09 | 普通托管轮次支持 Orchestrator 专用凭据。 |
| 2026-12-08 | 个人 Bot 按群聊协同开关授权已注册的 Weacon 用户跨团队使用绑定的 Agent。 |
| 2026-12-08 | 个人 Bot 群聊登记 Agent 来源与配置版本，支持跨团队工作区，续聊复用经首轮接收凭据确认的 Chat 快照。 |
| 2026-12-08 | 个人 Bot 绑定个人 Agent 的群聊新会话支持按 DevBox 能力走旧建聊和资产派发，团队 Agent 保留隔离要求。 |
| 2026-12-08 | 个人 Bot 绑定团队 Agent 时，首轮资产和 Provider 作用域按 Chat 隔离，续聊复用快照，Task 资产切换保留快照。 |
| 2026-12-07 | `mentions` 可使用 `provider:'antigravity'`、`source:'downloaded'` 与 `transferId` 消费已校验的 [Antigravity 会话资料](./chat-session-transfer.md#antigravity-会话资料引用2026-12-07)，复用已有轮次 callback、执行记录和通知。 |
| 2026-12-07 | 现有 Chat 的 CLI 读取与控制按调用机绑定账号校验目标归属，网页分享续聊单独授权。 |
| 2026-12-07 | 网页 `@Agent` 子对话首轮通过 CLI 建聊时，记录其首条消息为创建来源。 |
| 2026-12-07 | 个人 API 队列重试在同一事务中更新消息归因的派发 ID，保留后续建聊和 Subchat 的来源消息。 |
| 2026-12-07 | 用户 Bot 群 @ 的成功轮次由平台 Bot 私聊实际发起人，附本轮回复及原消息入口。 |
| 2026-12-04 | 网页 DevBox／Task 引用随普通消息进入模型，原生历史可恢复目标标签。 |
| 2026-12-04 | 托管 Chat 的 CLI 创建复用 Task token，支持排队消息和消息卡片触发的轮次。沿用原回调和通知契约。 |
| 2026-12-03 | 有本人轮次授权的网页或 CLI 活动轮次可操作本人私有 Chat。沿用原回调和通知契约。 |
| 2026-12-02 | 支持 Chat 级 Agent 资产及显式 @Agent 派发和结果回填。 新发 @Agent 可恢复回填，首轮明确失败后可重发原消息。 |
| 2026-12-02 | 为网页普通 turn 增加可选的 CLI 创建授权，保存原有运行回调与通知。 |
| 2026-12-02 | Agent 运行包新增 agentsMd/files，任意目录与二进制资产完整落盘；旧配置兼容，新资产要求 agentAssets:1，生命周期和通知保持。 |
| 2026-12-01 | 未应用的 Bot 控制表迁移合并到 074，按统一存储维护窗口发布；action payload/result、callback 与通知语义保持不变。 |
| 2026-12-01 | Platform 修复 Stop 每次传输重试、首次无操作暂停撤回及替换终态卡片更新；目标和插入交付身份保持，不改 Agent 协议。 |
| 2026-12-01 | User Bot 卡片增加按源 action/run 校验的停止；interaction-state 声明目标，旧卡不能中断新 turn，准备失败清理 pending stop。Platform 复用队列与交付账本，控制请求依赖合并 migration 074。 |
| 2026-11-30 | 网页 @Agent 按发送者个人/当前团队授权加载配置；首轮系统提示、续聊消息上下文及既有 Skills 运行包复用原协议，队列派发重新校验，拒绝直接插入。 |
| 2026-11-30 | Agent 运行包容量放大十倍：2000 文件、单文件 10 MiB、合计 50 MiB；已鉴权直连请求支持较大的运行包，原生命周期保持兼容。 |
| 2026-11-20 | 侧边对话首轮及续聊按 Platform 四状态模板注入主 session 实际路径；Agent 只定位和机械替换，后续文案可只发布 Platform。 |
| 2026-11-20 | 可选 temporaryChat 代次作用域复用现有完整聊天操作，隔离临时 Home、旧请求及生命周期。 |
| 2026-11-16 | 修复本地共享服务检查遗漏已加载会话分页；区分失败原因并按 action ID 记录安全诊断，回执存储故障使用独立阶段、不误报原生身份问题；握手关闭、异常协议响应及总超时有界收敛，发送未知结果不重放。仅更新 Agent，兼容既有 Platform，无 CLI/migration 变化。 |
| 2026-11-15 | 新增 owner 专用 local-control/local-send/local-receipt，连接既有原生共享服务续聊/插入；持久去重和未知结果查询；普通发送改用原生队列消除跨端竞态，支持运行中排队；草稿独立持久化，共用输入组件与平台 Bot 完成卡片回复表单，托管路径不变。更新 Platform 与 Agent，无 CLI/migration 变化。 |
| 2026-11-12 | 接入本地终端会话的私有 locator 与只读边界，复用现有核心链路；详见本地终端会话章节。 |
| 2026-11-08 | Platform 数字员工可按授权人权限跨 User Bot 群聊协作；保留实际员工身份，复核队列和回答授权。可选 migration 067，Agent/CLI 协议不变。 |
| 2026-11-05 | Platform 用户 Bot 接入原生文件附件；继续复用原资源协议和限制，其他内容行为不变。 |
| 2026-11-04 | Platform 终态卡片拒收后补发简版，永久拒收/禁收按接收人跳过；临时故障及持久化失败仍重试。简版独立稳定 UUID 修复重启后的卡片登记，默认 5 秒请求取消超时释放在途重试。无迁移或 Agent/CLI 运行升级。 |
| 2026-11-02 | Platform 区分已执行失败与未发送失败；终态输入退出待发送队列，保留错误回执并继续后续 FIFO，兼容旧记录和迟到页面操作。无需 Agent/CLI 发布或迁移。 |
| 2026-10-30 | 可选 botContext 支持专属 Skill 和历史召回；token 按 turn 隔离，Bot 续聊刷新当前 Chat 的工具进程并保留原 session；依赖 migration 065。 |
| 2026-10-30 | CLI 来源身份修复及消息来源气泡；migration 064、运行时隔离、查看权限与官方 Skill 见跨对话消息来源章节。 |
| 2026-10-30 | accepted/steering 最终归并按明确消息 ID 优先当前原生资源快照（含空列表），逐图保留内嵌缺口，避免缓存旧附件复活或 legacy 配对吞图。 |
| 2026-10-29 | 多图按实际字节 SHA 逐图消除已存在资源副本，保留 partial metadata 缺口；支持原生 image.url dataURL，实时与刷新一致，未知身份/旧 Agent 不猜测或吞图。 |
| 2026-10-29 | CLI negative receipt 在请求行锁内重验最新派发事实；未派发终态原子关闭逻辑请求，阻止后发执行和同 ID Retry，保留 accepted/可靠终态优先。 |
| 2026-10-29 | CLI receipt 区分接收事实与执行终态；按真实 action/发送者处理乱序终态回调，持久标记区分未派发取消和派发未知，保持 accepted 单调及旧记录 unknown。 |
| 2026-10-29 | 修复 canonical user 历史丢失 response_item 内嵌图片；按 native/client ID 精确补齐，未知关联保留无 actor 视觉画廊，维持当前 Chat 资源边界及旧 session 兼容。 |
| 2026-10-29 | 新增可选 messageId 与共享续聊头像归属；原生 ID 精确关联，能力门禁及旧版本行为见消息归属章节；生命周期与通知保持不变。 |
| 2026-10-29 | Platform 直连默认接收超时调整为 20 秒，默认值说明引用共享传输约定；显式接收超时及 callback/通知语义不变。 |
| 2026-10-28 | 定时配置支持手动立即触发，复用原聊天 action 和生命周期；Platform 持久化独立 run/source/请求幂等，不消费原计划。 |
| 2026-10-28 | 个人 API 仅对展示文本和错误说明做 Key 脱敏，保留原生协议标识与交互值；修复短 Key 导致 turn 无法结束的问题，仅需更新 Agent。 |
| 2026-10-28 | 替换平台推理代理为工作区 config.toml/model_catalog.json + LITELLM_API_KEY 的 Codex 直连链路；旧代理/票据入口返回 410，personalApi:2 门禁，需更新 Platform 和 Agent，无新 schema。 |
| 2026-10-28 | 个人 API 取消连通性/能力测试和服务商模型列表获取，手动保存的启用模型可直接选择；忽略旧验证标记，旧页面 verify/models 操作明确拒绝。仅更新 Platform，无需发布 Agent/CLI 或新增迁移。 |
| 2026-10-28 | 个人 API 支持混合公网/私网 DNS 记录，只选择并固定合法公网地址；保留 TLS 域名校验、私网阻断及禁止重定向，仅修改 Platform。 |
| 2026-10-28 | 个人 API 队列遇到明确忙碌拒绝后，用新派发 ID 恢复同一消息并原子迁移 Bot 回复关联；已接收和结果未知请求保留原 ID。仅需更新 Platform，Agent/CLI 运行代码及 migration 无变化。 |
| 2026-10-28 | @ 主会话联动准备全部平台 Subchat session 并生成父子关系索引；三个发送入口统一编排，混合 Provider、缺口显式标记及消费 Agent 能力门禁。需更新 Platform 与消费 Agent，无 CLI/migration 变化。 |
| 2026-10-28 | Platform Stop 暂停首轮/续聊结果回注；暂停写入失败仍下发中断并补写，网页/Bot/卡片续聊统一持久记录恢复意图，由可靠 callback 重试恢复，防止旧回执和设置覆盖。无需升级 Agent/CLI 或迁移。 |
| 2026-10-28 | 增加每 Chat 独立个人 API Provider、限轮次短期票据和网关；统一发送门禁、收费来源选择、可读摘要换源与压缩状态来源校验。默认关闭，依赖 migration 061 与新 Agent，CLI 无改动。 |
| 2026-10-27 | 平台 Bot 新增子会话续接状态卡片及子会话正常完成通知；续接状态持久入队异步发送，依赖 migration 061，无需升级 Agent/CLI。 |
| 2026-10-27 | dispatch_subagent 增加 provider，支持跨 Provider 派发和原生续聊；跨端使用目标默认模型，首轮异步失败也持久回传原因并支持重试恢复。 |
| 2026-10-26 | Platform 统一清理已删除的 Chat 引用并拦截自引用，支持明确未派发的旧自引用失败队列项清理重试；Agent 协议和发布要求不变。 |
| 2026-10-22 | 身份能力改为可选协商：旧 Agent/不支持的模式/探测失败均降级原协议，保留首轮可读身份；普通对话不受影响。 |
| 2026-10-21 | 新增可选 turnContext，首轮与每轮 resume 注入实际发送者身份；保留静态约束，并通过能力标记控制滚动升级。 |
| 2026-10-21 | options 的 Skill 条目新增可选 origin 来源元数据；Composer 统一展示系统/个人/项目及官方/插件标签，兼容旧 Agent，无新增 callback 或通知。 |
| 2026-10-19 | Platform 按普通 turn 的 started/chat-done 自动设置进行中/待审核，持久化消重与迟到保护；失败/停止及非 turn 操作不转待审核，沿用原通知与 outbox。 |
| 2026-10-14 | 修复全局禁用 key 不匹配 Task 路径的问题：同步禁用状态、跳过授权，恢复启用时只撤销继承产生的禁用，支持重启恢复并保留独立 Task 禁用。 |
| 2026-10-14 | app-server 在 start/resume 前自动信任继承的全局 hooks；支持新 Task key、定义修改与运行线程重载，保留禁用状态，并兼容无 hooks/list 的旧 Codex。 |
| 2026-10-14 | 新增 resume_subagent：续接原子会话，按轮次持久记录/回传、权限收敛与接收去重；旧首轮派发记录保持兼容。 |
| 2026-10-13 | Codex 普通发送和运行中插入支持斜杠 Skill 自动匹配；未匹配或自动查询失败时保留 prompt 发送，steer 只拒绝平台命令。 |
| 2026-10-10 | 移除 chat mention 数量截断，完整处理所有会话引用；payload、callback 和通知结构不变。 |
| 2026-10-08 | 支持运行中直接插入、稳定消息 ID、目标 run 校验、持久接收凭据与只读确认；沿用原轮次回调及通知。 |
| 2026-09-24 | 移除历史文件及子会话累计大小硬上限；保留 64 MiB Worker 分流、并发和超时保护，响应结构兼容现有 Platform。 |
| 2026-09-22 | 移除 Subchat 主动派发 SP 注入，保留工具挂载并限定为用户显式要求调用。 |
| 2026-09-22 | 接入通用 Subchat，同 Provider 后台子会话、权限继承、终态回注及逻辑接收去重；传输重试使用独立 attempt ID，权限快照按 callback 原始时间防止迟到覆盖。 |
| 2026-09-18 | 原生历史上限放宽至 200 MiB；累计超过 64 MiB 转入受限 Worker，长行线性分块解析，双遍固定文件快照，增加并发合并与超时清理。 |
| 2026-09-17 | 兼容新旧 subagent 协议、跨 turn 关联恢复、新版状态结果及有可信关联的 child 历史补偿。 |
| 2026-09-15 | 补齐旧线程的用户默认配置读取；紧凑选择框与顶部标签统一显示模型和推理强度。 |
| 2026-09-15 | 支持独立模型/推理强度级联选择器；options 只读返回当前配置；显式默认或切换模型时清除旧线程强度，保留未配置会话的继承行为。 |
| 2026-09-15 | 历史回放保留 Codex 原生 `ImageView` 事件，供 Platform 渲染当前 Task 工作区或 `/tmp` 下的本地图片。 |
| 2026-08-12 | 允许不关联 repo 的任务直接以空 `worktree/` 为 cwd 发起 Codex 对话；仍保留目录存在性、相对路径与 realpath 边界校验。 |
| 2026-08-11 | 新增 `steer` operation，队列 prompt 可通过原生 `turn/steer` 注入当前 Codex turn；注入本身不派生第二个终态或通知。 |
| 2026-08-07 | Codex thread 级 `goal`、`compact`、`review` 命令统一先 `thread/resume`，修复 Agent/app-server 重启后首次手动压缩返回 `thread not found`。 |
| 2026-08-03 | 历史恢复仅在 request_user_input output 含全部问题的非空答案时生成 `interaction-resolved`；错误或不完整 output 不得显示为已回答。App Server 异常退出时主动清理该 thread 的 pending interaction 并上报 `chat-failed`，避免会话永久 loading。 |
| 2026-08-03 | 跟踪 `spawn_agent` 创建的 child thread 并转发其 turn/tool/message 事件，Platform 可在父对话内展示 subagent 执行树。 |
| 2026-08-02 | 接入原生 `item/tool/requestUserInput`：Agent 挂起并恢复 pending 请求，Platform 展示共用回答卡片、支持刷新恢复和非敏感草稿缓存，提交后按 question id 回复 app-server。 |
| 2026-07-31 | Platform Composer 增加当前会话 `Default/Plan` mode 标签，点击即可切换；全部授权仍作为独立审批/沙箱开关。 |
| 2026-07-31 | 转发 thread token usage 与上下文压缩通知；原生 history 恢复最后一次 token usage 和压缩 item，供 Platform 无 RDS 状态展示。 |
| 2026-07-29 | turn 新增默认开启的 `fullAccess` 开关；关闭时 app-server 改用按需审批与工作区沙箱，exec fallback 不再传危险 bypass 参数。 |
| 2026-07-27 | Provider 配置改为直接软链用户全局 Codex home，Task home 仅保留 session 与 Weacon 运行元数据；旧 Task 配置安全备份。 |
| 2026-07-23 | 原生 history 保留 message 内嵌的 `input_image`，Platform 可回放 base64 多模态内容。 |
| 2026-07-22 | `/goal <目标>` 改走正常 turn，并在 turn 前接入 app-server 原生 `thread/goal/set`；移除平台 `/status`。 |
| 2026-07-21 | 成功终态携带最终回复；outbox 改为单飞去重并记录错误正文，Platform 可跨重启重试通知并排空无法恢复答案的历史终态。 |
| 2026-07-27 | 非用户主动终止的 `chat-failed` 终态会通过 callback outbox 触发飞书 error Bot 卡片和 Weacon 站内通知。 |
| 2026-07-20 | 多仓任务缺省 `cwdRepo` 时改以共享 `worktree/` 为 cwd 基准；单仓任务继续使用唯一 repo 根目录。 |
| 2026-07-20 | `mentions` 支持 chat 描述符；agent 将本机或已下载 session 路径编码为 prompt 开头的 `weacon-chat-session` 标签。 |
| 2026-07-20 | Platform 在终态租约同步和移动页面回前台时用原生 history 对账，自动补回断线期间漏掉的 SSE 结论。 |
| 2026-07-20 | Platform 允许已登记的协同发起者继续操作目标 Codex thread；不改变 action payload/callback 契约。 |
| 2026-07-20 | 原生 history 从 rollout `local_images` 恢复图片 resource 描述符，刷新后继续展示历史图片。 |
| 2026-07-20 | Codex app-server 改为按 task/CODEX_HOME 管理，新 rollout 写入 task-local provider home；存量全局 thread 保持可回放和 resume。 |
| 2026-07-19 | 增加 Agent 版本门禁：`<0.0.31` 临时保留 callback 兜底，避免滚动升级期间刷新丢历史。 |
| 2026-07-19 | Codex 聊天 action/callback 停止写 Platform DB；SSE 改为内存增量，刷新以 DevBox rollout JSONL 为主。 |
| 2026-07-19 | 增加只读 `history` operation，建立 DevBox 原生 Codex rollout JSONL 回放链路。 |
| 2026-07-17 | stop 改为幂等；增加实例/active-chat 租约、重启自动对账和优雅关闭终态持久化。 |
| 2026-07-17 | 运行中的发送按钮切换为终止图标，`stop` 同时覆盖 app-server 与 exec fallback。 |
| 2026-07-17 | 飞书完成通知改为 `Weacon` JSON 2.0 卡片，展示 20 字会话标题、最终回复和完整会话链接。 |
| 2026-07-17 | 飞书发送失败改为触发 callback outbox 重投；仅在发送成功后写入进程内去重状态。 |
| 2026-07-17 | Codex 新会话支持选择 repo worktree 内的相对 cwd，首条消息后锁定并由 agent 做 realpath 边界校验。 |
| 2026-07-17 | platform 在 Codex 成功终态后通过飞书 Bot 向 chat owner 推送最后一条 AI 回复；Weacon bell 语义不变。 |
| 2026-07-17 | callback 接入持久 outbox/幂等投递，SSE 支持 callbackId 断点补发。 |
| 2026-07-16 | 增加统一图片 resource 引用、app-server localImage/exec --image 适配和历史图片描述符。 |
| 2026-07-16 | platform 对话列表消费最新 callback 阶段，展示可跨页面切换恢复的「对话中」状态；callback 契约不变。 |
| 2026-07-16 | Composer 增加 `@`/`/` 可见候选浮层、空查询文件浏览与键盘上下选择；action 契约不变。 |
| 2026-07-16 | 改用单例 app-server v2，新增 options、文件/Skill mention、model/plan settings 与 status/stop/compact/review 命令；保留 exec fallback。 |
| 2026-07-15 | 新增 Codex JSONL task 对话、thread id 回传/续接、自定义 chat 终态和 SSE。 |

- 自托管版更新：直连请求从首次访问起校验设备绑定凭据。未绑定时返回 HTTP 401，执行记录与通知语义保持不变。
