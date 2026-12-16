# `task-chat-send`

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

`interaction-state.result.turnControl` 新增 `{version:1,actionId:string|null,runId:string|null}`。
`actionId` 是当前活动轮次的 Platform 派发身份，`runId` 是原有 Agent 进程代次作用域的运行身份；
两者不能互换。停止命令增加可选 `expectedActionId` 和 `expectedRunId`，只要提供的任一身份
与当前运行实例不一致，就同步返回 `{command:'stop',interrupted:false,reason:'run-changed'}`，
不终止新实例。无活动轮次保持 `not-active`；未提供目标字段的网页/CLI Stop 保留原行为。

Platform User Bot 卡片以服务端保存的源消息、Bot/群、action/run 和卡片 revision 定位操作，
停止仅允许 Bot owner；排队消息撤回允许原发送者或 owner，插入首期仅允许 owner 消息进入
同 Bot/Chat 下 owner 发起的当前轮次。插入复用现有交付账本及 pending/unknown 查询，
不新建模型 turn 或独立交付状态机。旧 Agent 未返回 turnControl:version=1 时隐藏停止/插入按钮。

按钮请求由合并 migration 074 的控制表持久保存，重启后恢复；卡片更新走已有 Outbox。
停止沿用 Platform 子会话回注暂停编排：逻辑暂停身份按控制请求/revision 固定，传输 action ID
每次重试重新生成，避免 reverse SSE/WS 的已封存失败阻止再次投递；原始 expectedActionId/
expectedRunId 不变，插入仍复用原交付 ID 且未知只查询。首次明确返回 not-active/run-changed
时，仅撤回本次暂存暂停并恢复先前暂停与续聊回执，不覆盖后来 Stop 或已接收的用户续聊。
暂存暂停持久化失败时不发送该按轮次 Stop；已有网页/CLI Stop 保留原失败兜底行为。
已尝试但结果未知（包括重启）时保守保留暂停，重试不轮换暂停身份、不清除新续聊回执；
用户后续被接收的续聊仍可恢复回注。替换卡片模式会 patch 已有终态消息，并保留发送期间
出现的 pending 状态更新，避免结论卡停在“正在确认操作”。上述修复仅更新 Platform 消费端，
无新增 migration 或 Agent/CLI 运行协议变化。
Agent 本地 action audit 记录控制请求及同步结果；
不为按钮额外生成执行记录或 bell/平台 Bot 完成通知，避免重复，原模型轮次继续通过可靠
chat-done/chat-failed callback 收敛原结论卡及既有通知。停止卡片不能代表其他排队消息被取消。
合并 migration 074 同时包含统一配置存储扩展，发布采用停写窗口：停止旧 Platform 全部写入者，
应用 074 并复制、校验和激活统一存储，再只启动新版 Bot 网关/恢复 worker，最后发布/升级 Agent。
旧请求兼容，无需升级 weacon-cli。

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

## 启动失败恢复输入（2026-11-30）

`chat-failed` 增加可选 `inputNotDelivered:true`，仅当本轮尚未成功创建 Claude
子进程且非主动停止时携带。成功取得子进程 PID 后的错误、模型失败及接收未知均不带该标记。
`started` 仍表示 Agent 接收并预留 turn，不证明模型已消费输入。每轮只发送首次终态，
避免 `spawn` 的 `error` 被随后 `close` 的负退出码覆盖；启动异常同时报告实际 `sessionExists`，
让首轮缺失的 session 可按既有协议清理，再次发送不会误用 `--resume`。

Platform 只对 Claude 的明确未交付终态保留队列 `failed` 且 `completed_at=NULL`，
并将可信未交付标记保存在原 payload JSON。已消费失败仍退出队列；未交付失败不自动重试。
队列查询仅向原网页发送者提供自动恢复标记，CLI/Bot/其他协作者不自动恢复。
网页先取得队列取消并恢复的安全回执，再将原始正文、附件、引用回填输入框，提示
“Claude 暂时无法启动，提示词已回填到输入框，请稍后重试。”附件不可用时保留队列供手动处理。
已有新草稿时保留原输入等待空闲；取消期间新输入的内容合并保留，不覆盖或自动发送。
首条直发输入按 Task/Chat 在浏览器暂存，收到对应未交付失败后同样恢复；刷新后可用
耐久失败事件关联该暂存。切换 Chat 的迟到恢复写回原 Chat 草稿，不填入新 Chat。
恢复请求在浏览器保留待确认副本；已确认未交付且取消的原队列项允许幂等确认，
避免取消响应丢失时丢掉输入。重新派发前清除旧未交付标记，结果未知和已执行失败
不能使用旧证明恢复；网络失败按轮询重试确认，状态冲突则保留草稿并提示核对。

继续使用现有 callback outbox、执行结论、失败通知与原消息队列；恢复失败可从队列手动
移回输入框，无新 action、通知或 migration。需先部署 Platform，再发布/升级 weacon-agent；
weacon-cli 无变更。旧 Agent 缺少标记时维持原有已消费判据，不猜测输入是否被执行。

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

## 当前对话推理强度（2026-11-20）

- `options` 增加 `efforts:string[]` 与 `currentEffort:string`。有能力时返回
  `['default', ...本机 claude --help 声明的档位]`，已知原生档位为
  `low/medium/high/xhigh/max`；缺少能力或探测失败返回 `[]`，不猜测旧 CLI 支持。
  `currentEffort` 为当前 Chat 显式选择，未设置为 `default`，不冒充原生实际默认档位。
- `command` 新增 `{command:'effort', args:{effort:'default'|'low'|'medium'|'high'|'xhigh'|'max'}}`，
  同步返回 `{command:'effort', effort:string}`。首轮前及运行中均可保存；无效输入和
  CLI 不支持的显式档位在写盘前拒绝。`default` 删除 Chat 覆盖，保留 CLI 原生配置。
- 值随 model 原子存于 Task Claude home 的 `chats/<chatId>.json`，不修改共享用户配置。
  普通首轮及 resume 都从该文件读值并追加 `--effort <level>`；运行中保存不改变
  当前子进程，下一 turn 生效。存储缺该字段的旧配置保持原行为。
- Platform `/effort` 无参打开与发送按钮左侧相同的下拉，有参提交上述命令；
  保存期间禁止发送及引导，Stop 保持可用。保存成功才更新展示，失败保留草稿。
  命令沿用 Chat operator 权限及本地只读边界，协同模式与模型切换使用相同限制。
- 这是同步设置操作，不产生模型 turn、用户消息、callback、完成通知或额外执行记录；
  普通 turn 继续使用原有生命周期和通知。旧 Agent 缺字段时页面关闭选择能力。
  先部署 Platform，再发布/更新 weacon-agent；无需迁移或发布 weacon-cli。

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

普通 turn 可携带服务端字段 `botContext?: {version:1, botId:string, appId:string, turnId:string}`。
Platform 按 migration 065 的 Bot 创建来源及真实 Task/Agent 绑定重新推导，移除调用方同名字段；
turnId 等于本次 actionId。Agent 只在成功预留普通 turn 后建立 Chat/Provider 作用域，并注入
`weacon-bot-context` Skill 的名称、描述及包内路径，不内联 Skill 正文，不安装到全局 Skill 目录。
Claude/Pi 使用系统提示，Codex/TraeX 初次使用 developerInstructions、续聊使用 thread/inject_items；
旧 CLI 不支持原生注入时保留原聊天兼容行为，不能承诺已加载会话新增提示生效。

CLI 的 list/download 使用 Chat token 经本机 broker 调用平台专用鉴权入口。
该 token 保存创建时的 botContextTurnId，broker 要求它与当前 scope 的 turnId 一致；
旧轮次及未绑定 Bot turn 的 token 均不能通过读取最新 Chat scope 获得新授权。
平台从 Inbox/消息归因恢复实际发起人，清单和下载均限定同 Bot 的授权群聊历史；
DevBox owner 不替代发起人，第三方 Bot/未知身份不授予跨群读取。
普通平台 Chat 不注入且 API 拒绝；共享的 Task/Provider Home 不安装该 Skill。
steer 保守撤销本轮召回 scope，下一普通 turn 重建，避免新发起人沿用旧授权。
缺省字段维持旧行为；不新增 callback、执行记录或通知。启用需先应用 065、部署 Platform，
再升级 weacon-agent；保守历史回填与 CLI 用法见 [操作说明](../../docs/guidance/bot-context.md)。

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

Claude 普通执行环境现在同时绑定 Task 与 Chat，不依赖是否启用 Subchat MCP。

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

Claude 的初始 stream-json user UUID 直接使用 `messageId`；运行中插入继续使用已有
稳定 UUID。历史正文 user 事件同时提供 `payload.messageId` 和
`event.weaconMessageId`；图片 user 事件提供 `payload.messageId`。queued attachment
按原生 `source_uuid` 恢复，不能用附件自己的 UUID 或相同正文推断发送者。
Provider capability `messageAttribution:1` 要求本机 CLI 支持 `--replay-user-messages`。

Platform 的 pending 确认与历史合并区分原生 UUID 和可证明的客户端请求 ID：
旧 Claude 历史恢复的 messageId/weaconMessageId 可能只是随机原生 UUID，仅在
Platform 归因账本命中、提供可信 actor 时列为 client 别名；原生 UUID 始终保留在
nativeMessageIds，可精确确认自身请求。无 client 证据的新增旧输入保持 count 兼容，
新 C 的可信身份不能靠总用户数确认 B。command 转 Skill 的 user 展示继承相同
client/actor 元数据；两种来源仍只用于展示与接收确认，不进入模型提示。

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
适用于普通、需求、协同、子会话及后台触发的 turn。中间文本、`response-ready`、
提问和非 turn 的 command/compact/history/options 不触发该流转。
`chat-failed`（包括主动停止）只封存该轮生命周期，不转待审核。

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
- 迟到 UUID 回显的凭据读写/通知失败不会逃出 stdout 处理器；写盘失败不发布 accepted，原未决凭据保留，可在存储恢复后由原生历史对账。日志仅记录错误码与消息标识，不包含正文、图片或原始凭据。
- Provider 确认后通过原 run 的可靠 callback 发出 `message-accepted`，包含 messageId/runId/nativeMessageId（若可确认）、text/mentions/公开 resources；不会另起 turn、订阅或终态通知。平台命令不能作为 steer 文本发送。

Claude 用现有 stream-json stdin 写入带 UUID 的 user 消息，并按 `--replay-user-messages` 精确回显确认；写入管道成功不表示已接收。图片使用原生 base64 image content block，不增加目录权限；普通文件附件暂不支持。初始输入的精确 UUID 回显会被过滤，避免重复展示。旧 result 与注入相撞时等待回显后的顶层 assistant 或匹配结果；ACK 超时保留 unknown，迟到回显可收敛 accepted，异常收尾最多等待 120 秒。CLI 已实测回显图片块，当前网关模型的视觉识别能力未验证通过。


## 功能与契约

Chat mention 不设固定数量上限，所有引用均解析为 `weacon-chat-session` 路径标签；逐会话校验及传输大小限制保持不变。需同时升级 Platform 与 Agent，旧 Agent 仍只处理前三个引用。

在 task 的一个 worktree 内运行一轮 Claude Code 对话，将 `stream-json` 事件经 callback 和 SSE 流式推送到浏览器。

当 assistant 事件包含 `AskUserQuestion` tool use 时，只有在 Claude CLI 产生
`can_use_tool` 且 Agent 完成 schema 校验后，才发送 `interaction-request` callback
（并保留通用的 `chatId/taskId/sessionId/seq` 字段）。Platform 据此向会话 owner
发送飞书 Bot 待回答卡片；卡片包含问题、选项和会话深链。未经校验的原始
tool use 只作为 `progress` 传递，不触发通知。callback outbox 与飞书消息 uuid
共同保证重试幂等；通知发送失败会令 callback 重试，但不会阻断 Claude 子进程。

payload 由 `operation` 区分；缺省 operation 仍按 `turn`，兼容旧 platform：

- `turn`：`{ operation?:'turn', taskId, chatId, sessionId, text, resume?, cwdRepo?, cwdPath?, mentions?, resources?, settings? }`。`settings.claudePermissionMode` 是当前 Claude chat 独享的权限模式，支持 `fullAccess`（默认，追加 `--dangerously-skip-permissions`）、`acceptEdits`、`auto`、`manual`、`plan`（后四者映射为 `--permission-mode <mode>`）。`taskId`、`chatId`、`sessionId` 必填；`cwdPath` 默认 `.`，相对于下述 cwd 基准目录；`mentions` 支持 `{kind:'file',path}`，以及经 Platform 鉴权补全的 `{kind:'chat',chatId,taskId,sessionId,provider,source,label}`。chat mention 会解析为本机原生或已下载 session 路径，并以 `weacon-chat-session` XML 标签置于 prompt 开头。`resources` 支持最多 4 个 `[{resourceId,kind:'image'}]`。文字和图片至少有一个，允许纯图片 turn。`subagentEnabled?:boolean` 由 Platform 仅对「用户已开启 subagent 能力的顶层 main claude-code 会话」置 `true`：为 `true` 时本 turn 额外挂载 `--mcp-config`（指向 task-local `subagent-mcp.<chatId>.json`，声明本机 `weacon-subagent-mcp` stdio server），使 main agent 可调用 `dispatch_subagent` 工具把子任务派发到后台；缺省或 `false` 时不挂载。subagent 自身的 turn 与协同（collaboration）turn 一律传 `false`，因此 subagent 的 Claude 物理上看不到 `dispatch_subagent`，无法再派发——嵌套由此禁止，无需运行时检测。
- `options`：`{ operation:'options', taskId, chatId, sessionId?, cwdRepo?, cwdPath? }`。同步返回 `{ interactive:true, commands, skills, plugins, models, currentModel, efforts, currentEffort, mentionKinds:['file','skill'] }`，供 platform Claude Composer 的 `/`、Skill、`/model` 和 `/effort` 菜单初始化；`sessionId` 用于让存量会话沿用与 resume 相同的 Claude home。该操作会用无持久化的本地 `/help` 探测读取 Claude `system/init` 能力，但不启动模型 turn、不产生 callback/执行记录/通知。
- `history`：`{ operation:'history', taskId, chatId, sessionId }`。优先查找 `~/.weacon/tasks/<taskId>/sessions/claude/projects/*/<sessionId>.jsonl`，存量对话透明回退 `${CLAUDE_CONFIG_DIR:-~/.claude}/projects/*/<sessionId>.jsonl`（`WEACON_CLAUDE_CONFIG_DIR` 优先），把原生 user/assistant JSONL 行、上下文 compact boundary 及 `<sessionId>/subagents/*.jsonl` 转换成现有 stream-json 回放事件并同步返回；subagent 行保留 `parent_tool_use_id` 以恢复执行树。由 Agent 写入的固定图片提示会还原为原始用户文字和公开 `resources` 描述符；只接受当前 chat 私有资源目录中仍有 ready metadata 的图片路径。历史文件不设大小硬上限；累计不超过 64 MiB 沿用内存解析，超过后转入 Worker 分块逐行解析并累积回放事件（详见下方资源边界）。不修改 session，不产生 callback/通知；Platform 刷新使用该结果，旧 Agent 或改造前会话才读 `callbacks` 兜底。
- `context`：`{ operation:'context', taskId, chatId, sessionId, cwdRepo?, cwdPath? }`。同步执行一次无持久化的 Claude `/context` 探测并返回 `{refreshed, context_window?}`，供 Platform 在历史首屏完成后异步静默刷新上下文占用；活动 turn 存在时返回 `{refreshed:false, reason:'active-turn'}`，新 turn 到达时则立即取消正在运行的探测，保证真实对话永不等待或并发 resume。该可选请求不影响 Agent 熔断器，也不产生 callback、执行记录或通知；探测失败保留已有快照。
- `interaction-state`：`{ operation:'interaction-state', taskId, chatId, sessionId? }`。同步返回 `{ pending, active, turnActive, phase, backgroundTasks }`，供页面刷新或 SSE 丢帧后恢复尚未回答的 AskUserQuestion，以及当前前台回复/后台任务阶段。`phase` 为 `idle | responding | background | awaiting-user`；`backgroundTasks` 只暴露 Claude 提供的 `taskId/taskType/description`，不包含命令正文或输出。`pending` 来自 task-local `sessions/claude/interactions/<chatId>.json`；只有对应 Claude 子进程和 control request 仍在当前 Agent 内存中时 `active:true`。旧 Agent 缺少新增字段时 Platform 保持原运行态展示。
- `answer-interaction`：`{ operation:'answer-interaction', taskId, chatId, sessionId, requestId, answers }`。仅接受当前活动 turn 的 request/session；校验每个问题均已回答后，通过 Claude stream-json `control_response` 把 `{ behavior:'allow', updatedInput:{questions,answers}, toolUseID }` 回填给同一个 AskUserQuestion 工具调用。重复、过期或 Agent 重启后的回答 fail-closed，不会伪造新 turn。
- `command`：支持 `stop`、`model`、`effort` 与 `compact`。`/goal ...` 不走平台 command：它和 Skill 等 Claude Code 原生命令一样通过普通 `turn` 原样发送，产生正常用户消息、callback 与模型回复。chat-local JSON 保存 model 与可选 effort。

新会话的 `cwdPath` 始终相对于任务共享 `worktree/` 根目录；因此 `.` 永远就是 `~/.weacon/tasks/<taskId>/worktree`，单仓也不例外。若 worktree 顶层只有一个 repo 目录，platform 会把该目录显式选为 `cwdPath`。浏览器的旧 repo-relative 目录记忆不会跨版本复用。`cwdRepo` 仅为已经持久化并启动过的旧会话保留兼容，使其实际执行目录不因升级漂移；它不是新会话工作目录模型的一部分。agent 通过 `realpath` 拒绝绝对路径、`..`、非目录以及越过基准目录的软链接；platform 只允许在首条消息前选择并持久化目录，之后所有 turn 复用该值。首轮使用 `claude --session-id <sid>`，后续使用 `claude --resume <sid>`，多轮上下文由 Claude session 文件维护。新对话设置 `CLAUDE_CONFIG_DIR=~/.weacon/tasks/<taskId>/sessions/claude`，由该 task 独享 `projects/session-env/sessions/shell-snapshots/tasks` 等运行数据；`settings.json`、凭证及 agents/commands/plugins/skills 直接软链用户常规 Claude home。Task 创建时还会从用户全局 `.claude.json` 白名单复制界面偏好与用户级 `mcpServers`，形成一次性快照，之后不随全局文件变化。进入已有 Chat 的 `context` operation 与每个成功 turn 结束后的刷新共用同一个 Context 获取函数：agent 以同一 session 执行只读 `claude -p /context --no-session-persistence` 探测，严格解析 Claude 自己输出的 `Tokens: used / window (percent%)`，并原子保存到 Task-local `weacon-context/`。进入 Chat 的结果同步返回 Platform，turn 结束的结果经 SSE 上报；格式变化、超时或失败时统一保留最后一次有效快照，不回退为自行估算。旧 Task 独立配置首次迁移时保留 `.task-backup`。若 session id 只存在于旧全局 home，history/resume 继续使用旧目录，不搬迁也不中断。图片由 `chat-resource` 预先传入 `~/.weacon/tmp/resource`；agent 重新解析 ready 资源，给 Claude 增加受控 `--add-dir` 并在 prompt 中要求先用 Read 读取本地图片。

Composer 命令优先来自与实际 turn 相同 cwd、Claude home 的无持久化 `/help` 探测，读取 `system/init.slash_commands`、`skills` 与 `plugins`。本地枚举当前仓库/用户 `.claude/skills`、兼容的 `.claude/commands`，以及 `<CLAUDE_CONFIG_DIR>/plugins/cache/**/skills/*/SKILL.md`；读取 frontmatter 的 name、description 和 `user-invocable`。插件缓存中的可调用 Skill 即使未出现在 runtime skills 摘要中也保留，并在 UI 标记为 `Plugin Skill`；探测失败时使用保守内置集合和磁盘枚举回退。只向 UI 暴露可作为 headless prompt 下发的命令，不模拟依赖终端 picker 的 TUI。文件 mention 在 agent 侧通过 `realpath` 二次校验，拒绝绝对路径、`..`、越过 worktree 的软链接和非文件目标；校验后仍将原始 `@相对路径` 文本交给 Claude Code 解析，不由 platform/agent 内联文件内容。
Claude 的 runtime slash command 列表不包含 TUI `/plan`，Platform 因而固定补充同名本地命令。Composer 的模式标签可在五种当前会话模式间循环；`/plan` 在 Plan 与进入 Plan 前的模式间往返，下一 turn 应用。

实际命令使用 `spawn` 双向流式执行：`claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio --verbose --include-partial-messages --forward-subagent-text (--session-id|--resume) <sid> [--model <model>] [--effort <level>] [--dangerously-skip-permissions | --permission-mode <mode>]`。两个 subagent 流式 flag 通过本机 `claude --help` 探测后按能力启用，旧客户端自动降级。首条用户消息作为 stream-json 写入 stdin；普通事件从 stdout 推送，AskUserQuestion 的 `can_use_tool` control request 挂起等待 Platform 回答；`ExitPlanMode` 的 control request 由 Agent 自动允许以完成计划 turn；其他没有 Platform 交互面的工具授权请求立即返回 error，保持 fail-closed 且不允许 Claude 子进程无限等待。每轮启动前按 `chatId` 读取 task-local 模型与权限模式配置，因此两者作用域都与当前 Claude chat/session 一致，首次启动和后续 resume 都应用同一选择，其他 chat 不受影响。cwd 为选定 worktree，HOME 被归一。成功接收后立即返回 `{ started: true, chatId, sessionId }`。

Claude print mode 默认只等待后台 Workflow 或 Task/subagent 10 分钟，超时会终止
尚未完成的任务再退出。agent 启动 Claude 时固定设置
`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0`，取消该 ceiling，让原 Claude CLI 持续接收
`task_progress` / `task_notification` 并保持 chat active，直到后台任务自然到达终态。
因此不会在中间态发送 `chat-done`，也不需要启动第二个 resume 进程；用户 `/stop`
仍会终止当前 Claude 进程及其后台任务。

Platform 只等待接收确认，不等待模型 turn：接收等待超时即返回 504，默认值及调用方显式覆盖规则见 [ACTION.md](../../ACTION.md)；
过期租约或熔断状态返回 503。失败只影响当前 DevBox，Platform 基础页面和其他
DevBox 继续工作。

## Subagent MCP 派发（受用户开关控制）

`subagentEnabled:true` 的 main turn，spawn 前生成 task-local `subagent-mcp.<chatId>.json`
并追加 `--mcp-config`。该 config 用当前 node 二进制拉起随包发布的 `weacon-subagent-mcp`
（`dist/mcp/subagent-server.js`）stdio server，并通过 `env` 显式注入归属与回调信息：
`WEACON_AGENT_LOCAL_URL` 和 `WEACON_TASK_CONTEXT_TOKEN`。token 绑定当前 turn 的 Task、Provider、Chat
及权限快照；长期绑定 key 只留在 resident Agent。开启能力却缺少 server 文件或本机 context 时明确失败。

MCP server 暴露 `dispatch_subagent` 与 `resume_subagent`；派发工具 `dispatch_subagent`（入参 `{prompt, label?, provider?}`）。main agent 调用后，
server 向本机 `POST /internal/subagents`（opaque token Bearer）请求派发，resident Agent 校验后
以绑定 key 代理到 Platform `POST /api/subagent/dispatch`，
Platform 同步返回 `subagentId` 后工具立即回 `{subagentId, status:"dispatched"}` —— **不阻塞**
等待 subagent 跑完，main agent 的当前 turn 正常结束。subagent 是同 task、新 chatId+sessionId
的一次全新目标 Provider 聊天 turn（由 Platform 以 `subagentEnabled:false` 发起，故不再挂 MCP）。
subagent 完成后其结论由 Platform 在 `chat-done` 时作为一条新 user turn 注入 main chat（空闲直接
续接、正忙排队），不经本 action 的入参回传。

## Callback、执行记录与通知

callback payload 都含 `chatId, taskId, sessionId, seq`：

- `started`：另含 `{ cwd, text, mentions, resources }`，用于稳定回放用户消息、文件引用和图片；`resources` 只有公开描述符，不含 DevBox 绝对路径。
- `progress`：stdout JSON 事件按 300ms 窗口保持原序聚合为 `{ events:[...] }`，Platform 兼容旧 Agent 的 `{ event }`。subagent 事件携带 `parent_tool_use_id`，页面据此展示可嵌套的文本、工具与结果执行树；stderr 块仍为 `{ stream:'stderr', text }`，seq 单调递增。
- `interaction-request`：`{ interaction:{ type:'ask-user-question', requestId, toolUseId, questions, createdAt } }`，页面据此渲染交互卡片并推送飞书待回答通知；该阶段同时保存 task-local pending snapshot。未经 Claude 和 Agent 校验的原始 tool use 不触发通知。
- `interaction-resolved`：`{ requestId, answers }`，回答成功写回同一个 Claude 进程后发出，用于实时锁定卡片；原生 session JSONL 最终仍以 AskUserQuestion 的 tool_use/tool_result 作为刷新历史。
- `interaction-cleared`：AskUserQuestion 产生 error tool_result 时携带 `{ requestId?, toolUseId, error, recoverable? }`。输入 schema 校验错误最多两次标记 `recoverable:true`，卡片失效但保留 Claude 进程，让模型在同一 turn 自行修正并重新提问；超过预算、交互流中断等真正未回答错误仍立即终止 turn，绝不让模型把推荐默认值当作用户回答继续执行。
- `response-ready`：Claude 已产生成功 `result`、可见回复已经完成时携带 `{ backgroundTasks }`；任务清单可为空（例如遗留子进程占住 stdio，或 CLI 正在退出收尾）。这是非终态：Platform 结束“思考中”，有任务时展示后台任务、无任务时展示进程收尾；Composer 仍按 active turn 加入队列，不触发完成通知，也不提前释放同 session 的并发保护。
- `response-resumed`：`response-ready` 后 Claude 因后台结果继续生成 assistant 内容时携带 `{ backgroundTasks }`，Platform 恢复“思考中”。同样是非终态，不派生通知。
- `chat-done`：`{ ok:true, code, sessionId, answer? }`；`answer` 是截断后的最终可见回复，供 Platform 重启后的通知重试恢复使用。
- `chat-failed`：`{ ok:false, error, code?, stderr?, interrupted? }`；用户终止时 `interrupted:true` 且错误文案为“当前对话已终止”。

该 action 不写 Platform `action_dispatches`；Agent `0.0.31+` 的 callback 也不写 `callbacks`，platform callback route 只在内存中消重、聚合最终回复并 `publishChatEvent` 到 SSE。成功的 `chat-done` 仍生成小型 Weacon bell 通知，并按 chat owner 的邮箱解析飞书 `open_id` 后私聊。网络、限流等可重试发送失败令 callback 返回 500，由 agent outbox 使用同一 `eventId` 重投；明确内容拒收和禁收按本文补丁处理，飞书请求以 `actionId` 作为 `uuid` 幂等键。outbox flush 单飞且按 `eventId` 去重排队，避免旧失败事件在内存队列中反复追加；HTTP 非 2xx 会记录截断后的响应正文。历史无 `answer` 的终态在 Platform 重启后按 stale 事件确认并跳过通知，避免永久阻塞后续 callback。

`started` 与 `chat-done/chat-failed` 在发送前持久化到 DevBox outbox；高频
`progress` 使用最多 8 个并发请求的易失实时通道，不写磁盘，过载时主动丢弃。
Platform 确认后不落库，实时增量只走内存 SSE；断线或丢帧由 Claude 原生 session
JSONL history 对账恢复，避免平台故障期间 progress 文件堆积反过来拖垮 DevBox。

agent 每 5 秒随 report 上报进程实例 ID 与 active chat 快照，Platform 直接用该租约展示 `running/stale/idle`，不回查 callback。agent 收到 SIGTERM 时先终止活动 Claude 子进程并把终态写入 callback outbox，再允许 supervisor 重启。

Platform 对话页在运行态由 `running` 收敛为 `idle`、以及移动页面重新回到前台时，会重新读取原生 session JSONL 并用完整快照校正当前消息流。这是纯内存 SSE 在移动网络切换、浏览器后台挂起或 Platform 蓝绿切换期间丢失增量时的读侧补偿；不会产生 callback 或通知。

task worktree 不存在时失败。子机需安装并登录 Claude Code。默认 `fullAccess` 会传入 `--dangerously-skip-permissions`，允许模型在 worktree 自由读写和执行，属于高危能力，仅限可信 LAN；其余模式使用 Claude 原生权限控制。

## 上下游依赖

- 上游：platform task 对话 UI、provider-neutral composer/mentions API；对话 owner 与已登记的协同发起者均可续接同一 session，团队旁观者保持只读；provider 选择通常由 `aiagent-capabilities` 决定。
- 实现：`weacon-agent/src/actions/tasks.ts`，由 `src/actions/index.ts` 分发；依赖 `task-create` 生成的 worktree 与本机 Claude Code CLI/登录态。
- 下游：platform `/api/callback` 和 chat SSE；新 Agent 的会话内容仅持久化在 DevBox Claude session JSONL，旧 Agent 临时使用 callbacks 兜底，运行态来自 agent `active_chats`。
- 下游（subagent）：`subagentEnabled` turn 挂载的 `weacon-subagent-mcp` 经本机 scoped broker 代理到 platform `POST /api/subagent/dispatch` 发起 subagent；subagent 结论由 platform `/api/callback` 的 `chat-done` 分支经数据库待回注记录（`module/tasks/subagent-inject.ts`）作为新 user turn 注入 main chat。归属记录在 `weacon_subagent_runs`，`weacon_task_chats.parent_chat_id` 支撑对话列表 main→subagent 树。

## 历史读取资源边界

主会话中的 `attachment.type=queued_command` 且 `commandMode=prompt` 表示运行中已消费的插入消息，
history 将其 `prompt`（字符串或 content blocks）还原为既有 user progress 事件。
优先以 `source_uuid` 作为用户消息 UUID，使接收凭据和实时回显使用同一身份；缺失时沿用 attachment UUID。
同一 UUID 的 user/queued_command 记录只回放一次，不按正文去重；sidechain 与其他 attachment 不进入主对话。
该转换只读、不修改原生文件，响应结构兼容既有 Platform，不产生额外 callback、执行记录或通知。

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

保留 `--mcp-config` 与 `--append-system-prompt` 挂载方式，共用工具定义和
scope 生命周期；每 turn token 独立，上一轮清理不得撤销下一轮 token。
新的共用实现位于 `src/subagent-runtime.ts` 与 `src/subagent-tool.ts`。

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

本地 Claude 会话的 `history` 携带 `localSession:{locatorId,providerHomeKey,sessionId}`，复用既有原生解析器；已登记本地 Chat/Task 的发送、续聊、插入、审批、停止在 Agent 分派前拒绝。缺失或错误 Chat/session 身份不能借本地 Task 回退托管运行时。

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

## Agent 子对话建聊来源

已鉴权的网页 `@Agent` 子对话首轮复用已有字段 `agentMentionTurn:true`、`resume:false`、
`subagentInjectionId` 与本次 `actionId` 相同，以及 `messageId` 与子对话 `chatId` 相同。
Agent 在该轮接纳后启用短期轮次凭据，记录 Task、Chat、Provider、Action 和消息 ID。
此凭据只在与同一 Chat 的 Task token 配对时为 `weacon-agent chat create` 提供来源。
绑定机主的普通轮次继续使用 `chatCreationContext:1` 提供建聊来源凭据。

Platform 按来源 Chat、消息及派发 ID 核验 `sourceTurn`，将已核验的消息 ID 随建聊事务写入
migration 077 的 `weacon_chat_creation_links`。旧 Agent 沿用原有请求格式。缺少可核验轮次时，
托管 Chat 仍可按 Task token 建聊，关系记录保存已验证的来源 Chat，消息 ID 留空。
先应用迁移并升级 Platform，再升级 weacon-agent。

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

`weacon-agent chat` 使用宿主机控制凭据或托管 Chat 的 Task token 进入本机 broker。Platform 从
通过鉴权的 Agent 绑定取得 Weacon SSO ID，并按该 ID 查找目标 Chat 的 `owner_sso_id`。
归属一致的 Chat 可跨 Task、跨 DevBox 读取、查看状态、发送、排队、引导、停止和查询目标回执。
归属不一致时即使目标开启网页分享也拒绝 CLI 请求。`chat read` 复用既有传输链路和来源限制。
其余目标操作还检查 Task 未归档、未删除中和调用账号有权使用目标 DevBox，随后按 Provider 能力执行。
本地终端会话沿用已有只读边界。

`sourceContext` 用于校验来源 Chat、Task、Provider 和 DevBox，并记录消息来源。托管 Chat 里的
CLI 请求使用所在机器的绑定账号，来源 Chat 归属和网页消息发起人不参与目标鉴权。已有 `sourceTurn`
字段仍校验格式及与 `sourceContext` 的一致性。建聊使用的 `chatCreationContext:1` 及短期轮次凭据
沿用原协议。`chat targets`、`chat create` 及其回执按创建入口的规则处理。

新 CLI 消息按调用机绑定账号记发送者，保留来源 Chat、耐久队列和幂等回执。「分享续聊」只决定网页
访客的续聊权限。关闭分享时，依赖分享授权的待发消息按入队时记录处理，包含升级前已写入分享标记的
CLI 队列项。本次变更由 Platform 上线生效，已有 Agent 请求格式兼容，官方 Skill 随 Agent 更新。
复用现有 action、callback、执行记录及通知。鉴权在分派前失败时直接返回请求错误，无独立执行记录或
完成通知。本次无需新增数据库迁移或发布 weacon-cli。

## 团队 Orchestrator 派单

Platform 按来源 DevBox 的当前 Orchestrator 配置验证托管 Chat 轮次，并校验团队内目标 Task
与 Chat 的分享授权。对话创建保存原生运行所需的元数据，首条普通输入沿用对应 Provider
的 turn 派发。队列保存服务端授权版本，在实际派发前复核。消息归因保留来源 Chat 和
实际发起人，执行记录、回执和终态通知沿用原聊天链路。

跨 DevBox 首轮和续聊需要目标 DevBox 所有者逐次审批。Platform migration 080
保存原输入、派单授权快照和审批状态，平台 Bot 通过私聊卡片展示完整输入及同意、拒绝按钮。
审批期间不进入目标 Chat FIFO。所有者在 24 小时内同意后，后台复核原授权并使用原请求 ID
走普通发送或排队。拒绝、过期或审批发送失败通过回执返回，不产生聊天 action 执行记录或终态通知。
该门禁适用于所有 Orchestrator 支持的 Provider。

已配置 Orchestrator 派单的 DevBox 上，真实 Chat 所有者发起的可信托管轮次可收到
`orchestratorTurnContext:1`。Agent 通过当前轮次凭据授权 Orchestrator 专用入口。
Platform 从消息归因解析发起人，复核发起人当前的团队和来源 DevBox 权限。
该字段由 Platform 派发层注入。普通 CLI 建聊和机主操作沿用各自的凭据范围。

机主也可以在配置过 Orchestrator 的 DevBox 上通过本机终端发起派单。Agent broker 校验本机控制凭据，
Platform 以绑定机主身份核验团队配置，并在审批、出队时复核来源。终端发起的请求按机主和 DevBox 归因，
仅实际存在来源 Chat 时登记调用链。目标授权、审批、执行记录和完成通知沿用普通 Chat 派发。快捷建聊 Task 可选。

托管发布会检查运行中的 Platform 队列版本。在旧消费者退出前，保存启用和提交派单返回
兼容性错误。回退到旧队列消费者前关闭派单入口，并处理未收敛的 Orchestrator 审批和队列项。

## 用户 Bot 群聊完成通知

对通过用户 Bot 在群里明确 @ 发起的真人轮次，Platform 核对原始入站记录后，在首次成功
`chat-done` 结算事务中登记平台 Bot 私聊。后台按轮次与原始发起人去重发送，卡片可回到原
@ 消息，发起人仍在原群时可查看本轮最终回复。用户 Bot 群回复和站内铃铛继续走原流程。
上线需 Platform migration 077，沿用现有 action 字段、执行记录和 Agent callback outbox。

## Codex 插件 Agent 派发首轮

Platform 先按模板建 Task，再创建顶层 Agent Chat。worktree 和阻塞 setup 就绪后，
合并后的用户输入以 `resume:false` 发送，复用 `agentMentionTurn:true`、`subagentInjectionId`
及 `agent-mention-` action ID 的持久接收凭据。回执超时继续核对原 action。首轮与后续续聊
沿用普通 Agent Chat 执行记录、权限和通知。Platform migration 081 与队列消费端切换后启用。

Agent 配置了指定工作区时，派发在既有 Task 下创建独立 Chat，首轮按实际发起人复核 Task、DevBox 和 Agent 授权。
Platform 发送该轮时读取 Agent 最新保存版本，复用 Chat 作用域的完整资产包同步到目标机。
绑定工作区使用 Platform migration 081 和原有 Agent Chat 能力。Provider、执行记录及通知沿用普通 Agent Chat。

Platform migration 081 启用网页工作区派发。网页提交与排队首轮使用同一 Agent 配置路由、独立 Chat 和首轮回执。
原消息附件按目标 Chat 分块登记，调用链关联来源 Chat 和触发消息。已创建的 Subchat 仍可接收既有回填。

## 平台 Bot 引用完成卡片

平台校验当前用户直接引用的完成卡及原 Chat 权限。卡内表单和飞书原生回复共用一次提交机会。
托管对话复用原 session 发起普通续聊轮次，`resources` 支持图片和普通文件。
确认接收后更新原卡为「已回复」，结果未知时只核对原提交。沿用原 action、callback、执行记录与完成通知。
合批与附件限制见 [平台 Bot 引用完成卡片](./chat-resource.md#平台-bot-引用完成卡片)。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-16 | 平台 Bot 私聊支持直接引用可回复的完成卡片续聊，沿用原有接收回执和通知。 |
| 2026-12-16 | 用户 Bot 群聊直接引用中的可读资源复用既有附件输入，协议不变。 |
| 2026-12-15 | 按 Chat 和原生 session 识别挂载的桌面对话，同一托管 Task 的其他对话仍可正常查询和发送。详见[桌面对话的 Task 边界](../../ACTION.md#desktop-mounted-task)。 |
| 2026-12-14 | 网页支持在光标处追加不同的 DevBox／Task 标签，发送、排队和历史回显保留全部目标。 |
| 2026-12-12 | Orchestrator 支持机主从本机终端派单，以及不设快捷建聊 Task 的 DevBox 配置。 |
| 2026-12-11 | Orchestrator 按来源 DevBox 授权，覆盖该机的普通 Task 和需求分析托管对话。 |
| 2026-12-10 | 网页 `@Agent` 按工作区设置创建独立 Chat，沿用 Agent 首轮接收协议。 |
| 2026-12-10 | 支持指定工作区下的 Codex 插件派发和首轮 Agent 资产同步。 |
| 2026-12-10 | Codex 插件 Agent 派发复用顶层 Chat 的首轮接收协议。 |
| 2026-12-15 | 数字员工跨 DevBox 首轮和续聊增加平台 Bot 私聊机主审批，审批通过后复用原 action 和 FIFO。 |
| 2026-12-09 | 托管 Task 的可信 Chat owner 轮次可获得 Orchestrator 专用凭据，派单接入队列版本门禁。 |
| 2026-12-08 | 个人 Bot 按群聊协同开关授权已注册的 Weacon 用户跨团队使用绑定的 Agent。 |
| 2026-12-08 | 个人 Bot 群聊登记 Agent 来源与配置版本，支持跨团队工作区，续聊复用经首轮接收凭据确认的 Chat 快照。 |
| 2026-12-08 | 个人 Bot 绑定个人 Agent 的群聊新会话支持按 DevBox 能力走旧建聊和资产派发，团队 Agent 保留隔离要求。 |
| 2026-12-08 | 个人 Bot 绑定团队 Agent 时，首轮资产和 Provider 作用域按 Chat 隔离，续聊复用快照，Task 资产切换保留快照。 |
| 2026-12-07 | `mentions` 可使用 `provider:'antigravity'`、`source:'downloaded'` 与 `transferId` 消费已校验的 [Antigravity 会话资料](./chat-session-transfer.md#antigravity-会话资料引用2026-12-07)，复用已有轮次 callback、执行记录和通知。 |
| 2026-12-07 | 现有 Chat 的 CLI 读取与控制按调用机绑定账号校验目标归属，网页分享续聊单独授权。 |
| 2026-12-07 | 网页 `@Agent` 子对话首轮通过 CLI 建聊时，记录其首条消息为创建来源。 |
| 2026-12-07 | 用户 Bot 群 @ 的成功轮次由平台 Bot 私聊实际发起人，附本轮回复及原消息入口。 |
| 2026-12-04 | 网页 DevBox／Task 引用随普通消息进入模型，原生历史可恢复目标标签。 |
| 2026-12-04 | 托管 Chat 的 CLI 创建复用 Task token，支持排队消息和消息卡片触发的轮次。沿用原回调和通知契约。 |
| 2026-12-03 | 有本人轮次授权的网页或 CLI 活动轮次可操作本人私有 Chat。沿用原回调和通知契约。 |
| 2026-12-02 | 支持 Chat 级 Agent 资产及显式 @Agent 派发和结果回填。 新发 @Agent 可恢复回填，首轮明确失败后可重发原消息。 |
| 2026-12-02 | 为网页普通 turn 增加可选的 CLI 创建授权，保存原有运行回调与通知。 |
| 2026-12-02 | Agent 运行包新增 agentsMd/files，任意目录与二进制资产完整落盘；旧配置兼容，新资产要求 agentAssets:1，生命周期和通知保持。 |
| 2026-12-01 | 未应用的 Bot 控制表迁移合并到 074，按统一存储维护窗口发布；action payload/result、callback 与通知语义保持不变。 |
| 2026-12-01 | Platform 修复 Stop 传输重试、首次无操作暂停撤回与替换终态卡片更新；保留未知结果暂停和用户续聊回执，不改变 Agent 协议。 |
| 2026-12-01 | User Bot 卡片复用队列/交付账本控制停止、撤回、插入；interaction-state 声明当前 action/run，停止可选目标校验防止旧卡误停新轮次。Platform 控制请求依赖合并 migration 074，旧 Agent 隐藏相应入口。 |
| 2026-11-30 | 网页 @Agent 按发送者个人/当前团队授权加载配置；首轮系统提示、续聊消息上下文及既有 Skills 运行包复用原协议，队列派发重新校验，拒绝直接插入。 |
| 2026-11-30 | Claude 启动前失败携带可选 inputNotDelivered，保留首次终态与 session 存在性；Platform 保留未发送输入并回填原文、附件及引用，提示稍后重试。 |
| 2026-11-30 | Agent 运行包容量放大十倍：2000 文件、单文件 10 MiB、合计 50 MiB；已鉴权直连请求支持较大的运行包，原生命周期保持兼容。 |
| 2026-11-20 | 侧边对话首轮及续聊按 Platform 四状态模板注入主 session 实际路径；Agent 只定位和机械替换，后续文案可只发布 Platform。 |
| 2026-11-20 | 新增 chat-local `/effort`、发送前强度下拉与 options 能力字段；首轮/resume 应用原生参数，运行中改动下轮生效，旧 CLI 保持普通聊天可用。 |
| 2026-11-20 | 可选 temporaryChat 代次作用域复用现有完整聊天操作，隔离临时 Home、旧请求及生命周期。 |
| 2026-11-12 | 接入本地终端会话的私有 locator 与只读边界，复用现有核心链路；详见本地终端会话章节。 |
| 2026-11-08 | Platform 数字员工可按授权人权限跨 User Bot 群聊协作；保留实际员工身份，复核队列和回答授权。可选 migration 067，Agent/CLI 协议不变。 |
| 2026-11-05 | Platform 用户 Bot 接入原生文件附件；继续复用原资源协议和限制，其他内容行为不变。 |
| 2026-11-04 | Platform 终态卡片拒收后补发简版，永久拒收/禁收按接收人跳过；临时故障及持久化失败仍重试。简版独立稳定 UUID 修复重启后的卡片登记，默认 5 秒请求取消超时释放在途重试。无迁移或 Agent/CLI 运行升级。 |
| 2026-11-02 | Platform 区分已执行失败与未发送失败；终态输入退出待发送队列，保留错误回执并继续后续 FIFO，兼容旧记录和迟到页面操作。无需 Agent/CLI 发布或迁移。 |
| 2026-10-30 | 可选 botContext 支持历史召回和专属 Skill；token 固定绑定原 turn，拒绝旧 token 继承新身份；steer 撤销混合轮次授权，依赖 migration 065。 |
| 2026-10-30 | CLI 来源身份修复及消息来源气泡；migration 064、运行时隔离、查看权限与官方 Skill 见跨对话消息来源章节。 |
| 2026-10-30 | pending 区分可信 client 请求 ID 与旧原生 UUID，历史合并/等待状态共用确认口径；command→Skill 保留可信 client 元数据，旧无归因历史继续 count 兼容。 |
| 2026-10-29 | CLI negative receipt 在请求行锁内重验最新派发事实；未派发终态原子关闭逻辑请求，阻止后发执行和同 ID Retry，保留 accepted/可靠终态优先。 |
| 2026-10-29 | CLI receipt 区分接收事实与执行终态；按真实 action/发送者处理乱序终态回调，持久标记区分未派发取消和派发未知，保持 accepted 单调及旧记录 unknown。 |
| 2026-10-29 | 新增可选 messageId 与共享续聊头像归属；原生 ID 精确关联，能力门禁及旧版本行为见消息归属章节；生命周期与通知保持不变。 |
| 2026-10-29 | Platform 直连默认接收超时调整为 20 秒，默认值说明引用共享传输约定；显式接收超时及 callback/通知语义不变。 |
| 2026-10-28 | 定时配置支持手动立即触发，复用原聊天 action 和生命周期；Platform 持久化独立 run/source/请求幂等，不消费原计划。 |
| 2026-10-28 | @ 主会话联动准备全部平台 Subchat session 并生成父子关系索引；三个发送入口统一编排，混合 Provider、缺口显式标记及消费 Agent 能力门禁。需更新 Platform 与消费 Agent，无 CLI/migration 变化。 |
| 2026-10-28 | Platform Stop 暂停首轮/续聊结果回注；暂停写入失败仍下发中断并补写，网页/Bot/卡片续聊统一持久记录恢复意图，由可靠 callback 重试恢复，防止旧回执和设置覆盖。无需升级 Agent/CLI 或迁移。 |
| 2026-10-27 | 平台 Bot 新增子会话续接状态卡片及子会话正常完成通知；续接状态持久入队异步发送，依赖 migration 061，无需升级 Agent/CLI。 |
| 2026-10-27 | dispatch_subagent 增加 provider，支持跨 Provider 派发和原生续聊；跨端使用目标默认模型，首轮异步失败也持久回传原因并支持重试恢复。 |
| 2026-10-26 | Platform 统一清理已删除的 Chat 引用并拦截自引用，支持明确未派发的旧自引用失败队列项清理重试；Agent 协议和发布要求不变。 |
| 2026-10-22 | 身份能力改为可选协商：旧 Agent/不支持的模式/探测失败均降级原协议，保留首轮可读身份；普通对话不受影响。 |
| 2026-10-21 | 新增可选 turnContext，首轮与每轮 resume 注入实际发送者身份；保留静态约束，并通过能力标记控制滚动升级。 |
| 2026-10-21 | options 的 Skill 条目新增可选 origin 来源元数据；Composer 统一展示系统/个人/项目及官方/插件标签，兼容旧 Agent，无新增 callback 或通知。 |
| 2026-10-19 | Platform 按普通 turn 的 started/chat-done 自动设置进行中/待审核，持久化消重与迟到保护；失败/停止及非 turn 操作不转待审核，沿用原通知与 outbox。 |
| 2026-10-14 | 新增 resume_subagent：续接原子会话，按轮次持久记录/回传、权限收敛与接收去重；旧首轮派发记录保持兼容。 |
| 2026-10-10 | 移除 chat mention 数量截断，完整处理所有会话引用；payload、callback 和通知结构不变。 |
| 2026-10-10 | 修复 Claude 运行中插入消息以 queued_command attachment 落盘后历史漏显；保留 source_uuid 对账并按消息 ID 去重。 |
| 2026-10-08 | 支持运行中直接插入、稳定消息 ID、目标 run 校验、持久接收凭据与只读确认；沿用原轮次回调及通知。 |
| 2026-09-24 | 移除历史文件及子会话累计大小硬上限；保留 64 MiB Worker 分流、并发和超时保护，响应结构兼容现有 Platform。 |
| 2026-09-22 | 移除 Subchat 主动派发 SP 注入，保留工具挂载并限定为用户显式要求调用。 |
| 2026-09-22 | 接入通用 Subchat，同 Provider 后台子会话、权限继承、终态回注及逻辑接收去重；传输重试使用独立 attempt ID，权限快照按 callback 原始时间防止迟到覆盖。 |
| 2026-09-18 | 原生历史上限放宽至 200 MiB；累计超过 64 MiB 转入受限 Worker，长行线性分块解析，双遍固定文件快照，增加并发合并与超时清理。 |
| 2026-08-17 | 区分前台回复和后台任务：成功 result 仍有后台任务时发送 `response-ready`，继续生成时发送 `response-resumed`；`interaction-state` 增加 phase 与安全裁剪后的后台任务清单，供页面刷新恢复并展示运行中的 Bash/Agent。 |
| 2026-08-12 | 允许不关联 repo 的任务直接以空 `worktree/` 为 cwd 发起 Claude 对话；仍保留目录存在性、相对路径与 realpath 边界校验。 |
| 2026-08-07 | 所有 Context 来源统一进入 chat 级单飞调度；重复请求复用同一 Promise，新 turn 与 Agent shutdown 都会取消并等待唯一探测退出。Platform 同时排除熔断器影响并拒绝非 Claude provider。 |
| 2026-08-07 | 进入 Chat 与 turn 结束后的 Context 获取收敛到同一个 Agent 函数，统一命令、解析、落盘及失败时保留旧快照的语义。 |
| 2026-08-07 | 新增 `context` operation；Platform 进入已有 Claude Chat 时在历史首屏后异步静默刷新 Context，且不与活动 turn 并发。 |
| 2026-08-06 | Claude 原生后台 Agent 运行期间的阶段性 `result` 不再关闭 stream-json stdin；后台任务完成后可继续进入 AskUserQuestion 并等待用户回答。 |
| 2026-08-05 | AskUserQuestion 的 `InputValidationError` 不再触发 SIGTERM，允许 Claude 在同一 turn 消费错误结果并用合法 schema 重试；交互通道中断仍 fail-closed。 |
| 2026-08-05 | AskUserQuestion 待回答通知改由通过 schema 校验的 `interaction-request` 触发；旧 Agent 的未校验 `chat-attention` 会被忽略。 |
| 2026-08-05 | `subagentEnabled` turn 除挂 `--mcp-config` 外，追加 `--append-system-prompt <引导>` 让 Claude 主动识别多子任务/可并行请求并一次性并行派发 subagent；MCP tool `description` 同步强化触发场景 + 反例。旧 claude CLI 不支持 `--append-system-prompt` 时按 `--help` 探测降级。 |
| 2026-08-05 | 新增 `subagentEnabled` turn 字段：为 `true` 时挂载 `weacon-subagent-mcp` stdio server（`--mcp-config`），暴露 `dispatch_subagent` 工具供 main agent 后台派发 subagent；派发不阻塞，结论异步作为新 user turn 注入 main chat。subagent 与协同 turn 传 `false`，物理禁止嵌套。受用户维度开关（`weacon_user_settings.subagent_enabled`）控制。 |
| 2026-08-03 | AskUserQuestion 的 error tool_result 改为 fail-closed：清理 pending、标记卡片失效并终止 turn；Platform 不再把失败结果显示成“已回答”。 |
| 2026-08-03 | `ExitPlanMode` control request 自动允许；其他不受支持的工具授权请求立即 fail-closed，避免 Claude 子进程永久等待并令页面持续 loading。 |
| 2026-07-31 | Claude 全部授权 Switch 改为当前会话 Mode 标签，支持 `fullAccess/acceptEdits/auto/manual/plan`，默认全部授权；`/plan` 保留往返切换。 |
| 2026-07-29 | turn 新增默认开启的 `fullAccess` 开关；关闭时不再传 `--dangerously-skip-permissions`。 |
| 2026-07-29 | Claude print mode 取消后台任务 10 分钟等待上限，使 Workflow/Task 在原 CLI 内持续运行并把进度、终态通知送回同一对话。 |
| 2026-07-28 | Claude stream-json 启用 partial 与 subagent text 转发，Agent 侧按 300ms 批量 callback；Platform 按 `parent_tool_use_id` 展示 subagent 执行树，历史补读 nested subagent transcript。 |
| 2026-07-27 | Provider 配置改为直接软链用户全局 Claude home，Task home 仅保留 session 与 Weacon 运行元数据；旧 Task 配置安全备份。 |
| 2026-07-27 | Claude turn 改为双向 stream-json，新增 AskUserQuestion 的 pending 状态、回答 operation、交互 callback 与刷新恢复。 |
| 2026-07-23 | Composer 增加 Claude 插件缓存 Skill 枚举，合并 runtime 与本地项目/用户/插件 Skill，并在平台标记 Plugin Skill。 |
| 2026-07-22 | `/goal` 改为通过普通 turn 原样交给 Claude Code 原生命令处理；移除平台 `/status`。 |
| 2026-07-22 | 增加 chat-local `/model`：模型配置原子保存到 task-local Claude home 的 `chats/<chatId>.json`，每次首轮/resume 前应用，Composer 返回模型列表与当前值。 |
| 2026-07-21 | `chat-done` 携带最终回复；outbox 改为单飞去重并记录错误正文，Platform 可在重启后可靠重试通知且会排空无法恢复答案的历史终态。 |
| 2026-07-27 | Platform 为 Claude `Skill` 与 `Task`/`Agent` tool use 提供专用活动流卡片，按 tool id 合并结果状态；原生 history 不再把 subagent sidechain 内部消息混入主对话。 |
| 2026-07-27 | 非用户主动终止的 `chat-failed` 终态会通过 callback outbox 触发飞书 error Bot 卡片和 Weacon 站内通知。 |
| 2026-07-27 | 识别并汇总同一 assistant 事件内的 `AskUserQuestion`，发送一次 `chat-attention` callback，由 Platform 向会话 owner 推送一张飞书待回答卡片。 |
| 2026-07-20 | 多仓任务缺省 `cwdRepo` 时改以共享 `worktree/` 为 cwd 基准；单仓任务继续使用唯一 repo 根目录。 |
| 2026-07-20 | `mentions` 支持经 Platform 鉴权后的 chat 描述符；agent 将本机或已下载 session 路径编码为 prompt 开头的 `weacon-chat-session` 标签。 |
| 2026-07-20 | Platform 在终态租约同步和移动页面回前台时用原生 history 对账，自动补回断线期间漏掉的 SSE 结论。 |
| 2026-07-20 | Platform 允许已登记的协同发起者继续操作目标 Claude 会话；不改变 action payload/callback 契约。 |
| 2026-07-20 | 原生 history 从受控 attachment prompt 恢复图片 resource 描述符，刷新后继续展示历史图片。 |
| 2026-07-20 | 新 Claude 会话改为写入 task-local provider home；共享登录/配置，存量全局 session 保持可回放和 resume。 |
| 2026-07-19 | 增加 Agent 版本门禁：`<0.0.31` 临时保留 callback 兜底，避免滚动升级期间刷新丢历史。 |
| 2026-07-19 | Claude 聊天 action/callback 停止写 Platform DB；SSE 改为内存增量，刷新以 DevBox session JSONL 为主。 |
| 2026-07-19 | 增加只读 `history` operation，建立 DevBox 原生 Claude session JSONL 回放链路。 |
| 2026-07-17 | stop 改为幂等；增加实例/active-chat 租约、重启自动对账和 SIGTERM 前终态持久化，避免页面永久“运行中”。 |
| 2026-07-17 | 运行中的发送按钮切换为终止图标，新增 `command:'stop'` 以停止当前 Claude 子进程。 |
| 2026-07-17 | 飞书完成通知改为 `Weacon` JSON 2.0 卡片，展示 20 字会话标题、最终回复和完整会话链接。 |
| 2026-07-17 | platform 在 Claude Code 成功终态后通过飞书 Bot 向 chat owner 推送最后一条 AI 回复，并复用 callback outbox 重试。 |
| 2026-07-17 | Claude 新会话支持选择 repo worktree 内的相对 cwd，首条消息后锁定并与 Codex 共用目录条交互和 realpath 边界校验。 |
| 2026-07-16 | 增加统一图片 resource 引用、纯图片 turn、Claude 本地 Read 适配和历史图片描述符。 |
| 2026-07-16 | platform 对话列表消费最新 callback 阶段，展示可跨页面切换恢复的「对话中」状态；callback 契约不变。 |
| 2026-07-16 | 增加 `options` Composer 查询、headless slash command/Skill 列表、结构化 `@文件` mention 与 worktree 边界校验。 |
| 2026-07-13 | 新增 Claude Code task 对话、逐事件 callback、自定义 chat 终态和 SSE。 |
| 2026-07-14 | 默认复用用户 Claude 登录态；仅显式配置时隔离目录；stdin 改为 ignore。 |
| 2026-07-15 | `started` callback 补充用户原文，支持历史回放。 |
| 2026-07-17 | callback 接入持久 outbox/幂等投递，SSE 支持 callbackId 断点补发。 |

- 自托管版更新：直连请求从首次访问起校验设备绑定凭据。未绑定时返回 HTTP 401，执行记录与通知语义保持不变。
