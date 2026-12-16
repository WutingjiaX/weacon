# `task-chat-send-dsh`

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

## 按主对话隔离的临时对话（2026-11-20）

Platform 注入 `temporaryChat:{generation:number,mainChatId:string}`，Provider 必须与主 Chat 一致。
复用本 action 的消息、历史、选项、停止及既有交互能力；原有不支持的功能继续明确拒绝。
Agent 校验当前 manifest，将原生历史隔离在
`sessions/temporary/chats/<mainChatId>/current/<provider>`，不把主 Chat 或用户全局历史当作临时历史；主 Chat 记录仅按上述侧边上下文定位供按需读取。
DSH 的 receipts、patch、native-index 也位于该作用域的 `current/dsh-metadata`。
新建只停止该临时 Chat 并清理该 main 的历史；进程组写入独立持久 journal，重启可回收。
主 Chat 删除时永久封禁该 scope 并回收资源。普通 Chat 的存储与协议保持。
需 Platform 与 Agent 同时支持 `temporaryChatByChat:1`；先升级 Platform，再升级 Agent。
无新增 action、callback 或通知，weacon-cli 无改动。


## 功能与运行形态

在 Task worktree 中运行 DeepSeek Harness，Provider 标识为 `dsh`。网页、共享续聊、用户 Bot、
定时任务、需求对话和平台 Subchat 复用同一 action。模型调用发生在开发机，Platform 不代理推理。

使用隔离 Node 24 Worker 驱动官方 SDK stdio；当前精确锁定 `0.2.2-alpha.2`，完整依赖由
`weacon-cli/runtime/dsh/package-lock.json` 冻结。不要安装不带版本的 SDK `latest`。
每 Chat 同时最多一个 runtime，每轮结束退出，后续使用原生 session/resume。

已发布 SDK 没有 session/query 和单 session cancel。Weacon 的 Cordis 插件通过私有 Unix socket
调用原生权限、Plan、Compact 服务；socket 所在随机目录为 0700、socket 为 0600，无新 HTTP 端口。
此 action 独立于 Codex app-server，不接受 Codex 原生协议。

## payload / result

普通轮次：

```ts
{
  operation: 'turn'; taskId: string; chatId: string; sessionId: string;
  text: string; resume?: boolean; cwdRepo?: string; cwdPath?: string;
  settings?: { model?: string; effort?: string; collaborationMode?: 'default' | 'plan'; dshPlanRevision?: string };
  messageId?: string; clientUserMessageId?: string;
  fullAccess?: boolean; resources?: Array<{resourceId: string; kind: string}>;
  mentions?: unknown[]; requirementSystemPrompt?: string; turnContext?: unknown;
  taskAgentRuntime?: unknown; botContext?: unknown; subagentEnabled?: boolean;
  subagentInjectionId?: string; subagentRequestId?: string;
  turnOrigin?: 'interactive' | 'scheduled';
}
```

创建 Chat 只保存元数据。首轮由 Platform 预留 UUID sessionId，SDK 以该 ID 创建；resume
必须恢复已有 session，不存在/损坏/占用时明确失败，不静默创建替代会话。
异步 turn 返回 `{started:true,chatId,sessionId}` 表示 Agent 已受理，执行结果通过 callback 收敛。
准备、原生接收和执行终态分别保存；同 actionId 的重投复用凭据，不重复执行，正文或设置冲突明确拒绝。
崩溃留下的未决接收不得自动重放。Native 未创建 session 的终态携带 sessionExists=false，
Platform compare-and-clear 该预留 ID；损坏/读取失败不能当作不存在。

其他 operation：

| operation | 入参与结果 |
| --- | --- |
| `history` | taskId/chatId/sessionId；通过只读 Worker 返回共用历史 events，不调用模型，不取得写锁 |
| `options` | taskId/chatId/cwdRepo?/cwdPath?；离线返回原生模型、Skill、命令及图片能力，不创建 session |
| `interaction-state` | taskId/chatId/sessionId?；返回 active、turnActive、phase、pending 及不支持 steer 的状态 |
| `answer-interaction` | taskId/chatId/sessionId、requestId；问答传 answers，审批传 decision |
| `command` | taskId/chatId/sessionId、command；支持 stop 和 compact，compact 使用已保存 settings/resume |
| `credentials-update` | 开发机 owner 配置接口使用 `{updates:{[credentialRef]:string}}`；不携带 Task/Chat；原生 credential provider 按 key 加锁写入 |

只读 SDK 查询全 Agent 最多并行 2 个，等待队列上限 32；排队超时或取消明确失败，
不合并不同时间的 history 请求，避免把过期快照用于终态刷新。

模型 ID 是 `dsh:<encoded-provider>:<encoded-model>` 路由 ID，Agent 还原原生 provider/model。
不按模型名称猜能力，失效路由/不支持的 effort 明确失败。effort 空串表示恢复原生默认，
prepare 显式清除 session 中旧的显式选择；未设置时保留原生继承语义。
Plan 切换在 Platform 保存到当前 Chat，下轮由原生 Plan service 应用；独立于全授权开关。
原生 `plan/mode` 通过共用 `collaboration-mode-changed` callback 回写当前模式；终态重复最后
的 nativeMode/modeRevision/modeSeq，确保 FIFO 读取前已落库。Platform 校验 Task/Agent/session、
活动 action、用户模式版本及原生序号；过期回调不能覆盖新选择。版本存于既有 settings_json，
无需 migration。其他 Provider 不消费这些 DSH 字段。
DSH 与 Codex/TraeX 共用偏好锁：队列准备完成后重新读取模型与模式，持锁至派发受理；
Composer 在慢 options 查询后重读已提交设置。首轮回执只合并 cwd，不回写旧模型或模式快照。

Compact 异步受理，私有控制 socket 的 30 秒截止时间仅覆盖握手与接受；原生接受后等待
真实压缩完成，不以固定时长中断摘要。执行中通过 progress 上报，结束用既有命令终态收敛，
Stop 继续终止所属 runtime/工具进程组。
不支持 steer、Fork、Shell 恢复命令、Goal、个人 API、逐 token 展示和任意插件安装。
未声明的 operation/command 明确拒绝，不作为普通用户消息发给模型。

## callback、历史与通知

- 使用既有 started/progress/chat-done/chat-failed、interaction-request/resolved/cleared。
- progress 将已提交的正文、思考、工具、压缩转换为共用面板事件；正文按消息提交更新。
- 压缩 item 的原生 failed/interrupted/cancelled 状态优先于完成事件，实时与历史均显示失败，
  不将 item/completed 单独视为压缩成功；已有 Provider 未携带该状态时保留原判定。
- 原生入队回执仅证明接收；完成必须等待根会话、托管后代、输出和原生存储收敛。
- 非 completed、错误、token 上限、用户停止不发成功终态；本轮错误不能被之后的成功覆盖。
- runtime 和工具退出、接收凭据保存完成后，先释放 Chat 独占和撤销本轮 token，再发终态，
  允许 callback 内的 FIFO/Subchat drainer 立即派发下一轮。
- 用户停止携带 interrupted:true，沿用既有停止/失败通知抑制及 Subchat 回注暂停规则。
- 普通 turn 复用完成/失败通知、业务状态流转和既有埋点，正文不写 RDS。
- history/options/interaction-state、审批回答和 credentials-update 不派生 Chat 完成通知；
  Compact 带 operation=command，不当作普通用户 turn。
- 聊天 action 沿用内存 SSE 和 DevBox 原生历史约定，不增加 Platform action trace。

原生历史使用锁定版本 reader/codec，读取稳定已提交前缀；忽略模型上下文替换副本和系统注入，
保留真正的 user message。消息归属通过原生 `plugin:weacon/message-attribution` ignorable 记录，
在 pre-step 记录 client/native ID 映射，既不注入模型，也不靠正文/数量猜测。Actor 权限来自 Platform。
实时与历史使用相同转换器和稳定 key；图片 resource 关联保存在 Chat 接收凭据中。

## 交互、权限与隔离

- 每次问答/审批向 Platform 暴露独立随机 requestId；原生 process-local ID 不作跨重启身份。
  多个 pending 分别管理，允许按 requestId 回答；刷新逐项恢复，取消只清理对应请求。
- 审批只接受 allowed-once/rejected/cancelled，普通文字或问答结果不能变成执行授权。
- Plan detail 保留在网页卡片；执行审批与带 detail 的计划确认只在网页处理，避免飞书盲批。
  普通问答复用既有飞书卡片及真实发起人权限复核。
- Stop 覆盖准备、模型、Bash/MCP、问答/审批阶段；有界 SDK close 后升级终止所属进程组，
  确认退出前不释放轮次。旧请求的迟到答案不会恢复执行。
- fullAccess=false 使用 workspace-write + ask；Plan 不改变该沙箱授权。定时输入不等待无人回答的交互，
  需要人工审批的操作明确拒绝，不提升权限。
- cwd 使用 Task worktree realpath 边界。进程只接收必要环境、所选凭据引用和本轮 opaque token，
  不传平台绑定 auth 或无关 Provider Key。缺少本机 Task context 时拒绝启动。
- 模型、凭据与 Skills 使用声明式全局原生配置；每 Chat 有独立 DSH_HOME/session/附件。
  权限、可信上下文及必要的 Weacon overlay 不由浏览器/模型提供文件路径覆盖。
- 系统上下文使用 interpolate=false 的原生 section，保留 {{...}} 字面量；每轮更新可信身份。
  静态提示与本轮身份复用 `chat-turn-context.ts`；旧 context.json 首次续聊时剥离身份后迁入
  共用快照，保留 Bot 与需求规则。缺少本轮身份时显式标记未识别，不继承上一位发起人。
- 强制关闭额外 session-log 上传、自带 schedule 和模型可调用的插件安装管理。
  平台 Subchat 仅按 owner 开关挂载受控 MCP，子会话禁嵌套，权限快照继承。

## 配置与兼容

`weacon-cli setup --dsh` 或 `setup --coding-agent dsh` 显式准备隔离 runtime。
不会改变现有默认 Node；普通 start/update 不隐式安装 dsh。Runtime manifest 与 lock 指纹不匹配时拒绝使用。

`~/.dsh/cordis.patch.yml` 是模型配置入口，当前只接收无可执行 tag 的 llm-deepseek/llm-pi-ai
patch。`~/.dsh/.credentials.yaml` 使用原生 version=1 refs/records 格式；配置 UI 只读脱敏引用，
保留 <stored>、空字符串删除、其他值按原生 provider.set 写入，保留未编辑项和原生锁语义。
凭据文件不会复制到其他开发机，更新后的新值不留在配置编辑器返回数据中。

旧 Agent 不识别 dsh，新 Platform 按 capability 隐藏不可运行入口。已有四种 Provider 的 action、
历史格式和默认行为保持。Native 格式未知/损坏明确失败；不把空历史当作成功恢复。
发布需要协调 Platform、weacon-agent、weacon-cli；不新增数据库 migration。

## 关键入口

- `src/actions/dsh-chat.ts`：action、作用域、接收和生命周期。
- `src/dsh/{worker,native-plugin,runtime}.ts`：SDK、原生控制和进程管理。
- `src/dsh/{config,options,events,bundle,transfer}.ts`：配置、目录、历史、完整快照。
- `platform/app/tasks-app-server-chat-panel.tsx` 和 DshModelSelector/DshApprovalCard：共用面板。
- `weacon-cli/src/dsh-setup.ts`：安装与锁定依赖。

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

## 本地终端历史与续聊

通过本机启动器显式启用的 DSH 原生 headless 会话可以关联到 Weacon Agent。`history` 通过当前绑定下的
原生 locator 读取根会话，验证原生 ID 和文件身份。默认启动器按单轮执行，沿原生规则关闭输入。
增加 `weacon-agent local-chats launch --provider dsh --stay-open`，首轮成功并关联原生历史之后，
保持终端打开的机主可以从终端、网页或平台 Bot 完成卡片发起下一轮。启动器在每轮重新核验当前
绑定、已登记的 Weacon Agent 和原生文件，以原有环境和权限严格 `--session-id` 恢复同一会话。
原生会话的写入锁负责避免并行打开。首次完成卡片可能先于启动器开放，此时保留查看入口。

`local-control` / `local-send` / `local-receipt` 使用 `{taskId,chatId,sessionId,localSession}`，
`local-send` 接受 `{text,messageId,expectedRunId,intent:'send'}`。仅会话和设备机主可发普通文本，
空闲且启动器存活才准入，不支持同时发送、引导或停止。以原生同一会话 `turn_start` 确认接收，
前置检查超时会拒绝发送并取消检查。发送后断线时，仅按原消息 ID 查询本机接收或拒绝凭据，
不自动重发。原生工具权限继续生效，终端用原生最终答复补齐长文本。
本地续聊保留设备接收凭据和本机审计。完成消息继续通过本地原生事件和现有通知 outbox 派生，
未新增托管 action callback 或执行记录。旧启动器和托管行为兼容，无需迁移或升级 weacon-cli。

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
托管对话复用原 session 发起普通续聊轮次，`resources` 支持图片。
已开放续聊的本地终端只接受普通文字，仍按原运行实例调用 `local-send`，未知结果查询 `local-receipt`。
确认接收后更新原卡为「已回复」，结果未知时只核对原提交。沿用原 action、callback、执行记录与完成通知。
合批与附件限制见 [平台 Bot 引用完成卡片](./chat-resource.md#平台-bot-引用完成卡片)。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-16 | 平台 Bot 私聊支持直接引用可回复的完成卡片续聊，沿用原有接收回执和通知。 |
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
| 2026-12-07 | 用户 Bot 群 @ 的成功轮次由平台 Bot 私聊实际发起人，附本轮回复及原消息入口。 |
| 2026-12-07 | 显式 `--stay-open` 启动器支持 owner 网页和平台 Bot 继续同一原生会话，前置超时可确认拒绝，终端显示完整长答复。 |
| 2026-12-04 | 增加通过本机启动器登记的 DSH 会话只读历史。 |
| 2026-12-04 | 网页 DevBox／Task 引用随普通消息进入模型，原生历史可恢复目标标签。 |
| 2026-12-04 | 托管 Chat 的 CLI 创建复用 Task token，支持排队消息和消息卡片触发的轮次。沿用原回调和通知契约。 |
| 2026-12-03 | 有本人轮次授权的网页或 CLI 活动轮次可操作本人私有 Chat。沿用原回调和通知契约。 |
| 2026-12-02 | 支持 Chat 级 Agent 资产及显式 @Agent 派发和结果回填。 新发 @Agent 可恢复回填，首轮明确失败后可重发原消息。 |
| 2026-12-02 | 为网页普通 turn 增加可选的 CLI 创建授权，保存原有运行回调与通知。 |
| 2026-12-02 | Agent 运行包新增 agentsMd/files，任意目录与二进制资产完整落盘；旧配置兼容，新资产要求 agentAssets:1，生命周期和通知保持。 |
| 2026-11-30 | 网页 @Agent 按发送者个人/当前团队授权加载配置；首轮系统提示、续聊消息上下文及既有 Skills 运行包复用原协议，队列派发重新校验，拒绝直接插入。 |
| 2026-11-30 | Agent 运行包容量放大十倍：2000 文件、单文件 10 MiB、合计 50 MiB；已鉴权直连请求支持较大的运行包，原生命周期保持兼容。 |
| 2026-11-20 | 侧边对话首轮及续聊按 Platform 四状态模板注入主 session 实际路径；Agent 只定位和机械替换，后续文案可只发布 Platform。 |
| 2026-11-12 | 恢复接入实现并对齐共用上下文；原生 Plan 回写加版本/序号门控；Compact 握手后等待原生完成，保持 Stop；补齐队列/Composer/首轮偏好锁及压缩失败展示。 |
| 2026-11-02 | 新增 dsh SDK Provider，接入网页/Bot/定时/Subchat、原生归属及完整只读快照；独立 Node runtime，旧 Provider 协议保持。 |

- 自托管版更新：直连请求从首次访问起校验设备绑定凭据。未绑定时返回 HTTP 401，执行记录与通知语义保持不变。

自托管版隔离运行环境更新为 `0.2.2-alpha.2-r2`，使用 Node 24.18.1。需要此提供方的设备运行 `pnpm run cli setup --dsh`。保留原 SDK 和会话格式，安装器校验独立锁文件，旧目录保持不变。操作结果、回调与通知语义不变。
