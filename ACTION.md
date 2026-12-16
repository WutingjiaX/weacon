# Weacon Action 索引

所有直连 `POST /action` 请求使用 `Authorization: Bearer <设备绑定密钥>`。未绑定或凭据错误时立即返回 HTTP 401，不执行操作，不产生执行记录或通知。回调也须验证来源。出站 WebSocket 由平台网关验证设备身份。
终端需要预装 tmux，自动安装需显式开启。源码版 Agent 随检出目录手动更新，
精确版本安装仅供显式配置注册表的独立安装包使用。详见下方对应契约。


macOS 桌面建联使用环境凭据。Update 在 supervisor 内存更新凭据，普通 Agent 重启通过子进程环境传递，整栈 Restart 再经私有 IPC 交接到 restart worker。详见 [Update](./weacon-agent/action-doc/update-agent.md) 和 [Restart](./weacon-agent/action-doc/restart-agent.md)。

`update-agent` / `restart-agent` 的 CLI 更新命令、后台 supervisor 和重启 worker 固定使用
`~/.weacon` 工作目录，避免启动目录被删除后出现 npm `uv_cwd`。需更新并重新启动
weacon-cli；原请求、回执、执行记录和通知保持兼容，平台 Update 不升级常驻 CLI。

Codex Weacon CLI 插件的 Agent 派发按配置池选择开发机，以现有 `repo-list` 与 `aiagent-capabilities`
核验仓库和运行能力，再用 `task-create` 初始化独立 Task。Platform 在 worktree 就绪后创建空 Agent Chat，
阻塞 setup 通过后合并用户输入为一条首轮，六种聊天 action 复用既有 Agent 首轮接收凭据、执行记录与通知。
原生 `@Agent` 由插件工具与 `weacon-cli` Skill 交付用户原文。目标 DevBox 声明 `taskCreateReconcile:1` 后，
Platform 通过 `task-create` 的回执对账恢复丢失的初始化进度，确认未接收时先封存原次尝试再允许重试。上线先应用 migration 081，
待 Platform 队列消费者全部切换后开放写入。
Agent 绑定工作区时，每次插件派发在指定 DevBox 和 Task 下创建独立 Chat。首轮沿同一套聊天 action
同步最新 Agent 资产。绑定设置通过 migration 081 启用，并在队列消费和回退时校验版本。
Weacon 网页 `@Agent` 从 migration 081 起也按该配置派发独立 Chat。调用链保存来源 Chat 和触发消息，附件使用 `chat-resource` 分块交付。
同一 Task 内的这类调用边保留双方各自的侧栏位置和删除范围。已有 Subchat 继续使用原有派发与回填协议。
网页新建工作区在 `task-create` 下发前复核来源权限。确认未下发时，失败会同时写入派发和预留 Task；
可能已下发的请求继续按原 action ID 对账。

从 Platform 迁移 086 起，团队管理员可以将自己的未共享 DevBox 授权给单个团队 Agent。
网页、CLI 和 Orchestrator 派发在该配置范围内复用 `aiagent-capabilities`、`repo-list` 和 `task-create`。
绑定指定 Task 时只探测运行能力。Orchestrator 可自动选择专属授权的机器，仍需机主逐单批准。
专属授权不扩大设备目录、整机共享或团队 Bot 的使用范围。

团队 Orchestrator 按已配置并启用的 DevBox 识别来源。机主的本机终端和该 DevBox 上托管 Chat 的可信轮次都可以通过
`weacon-agent orchestrator` 派单。设备发现按团队数字员工分享范围复用
`file-read` 获取固定的 `~/.dot.md`。创建、发送、排队和回执沿用原 Chat
链路，队列在发送前复核当前配置、设备和 Chat 授权版本。授权范围内的正文查询复用
`chat-session-transfer` 与 `chat-search` 的只读快照，游标可续扫同一份快照。
六种普通托管 turn 可携带 `orchestratorTurnContext:1`，用于来源 Chat 所有者派单。配置中的快捷建聊 Task 可选。
本机终端通过本机控制凭据发起，平台复核绑定机主、团队和 DevBox。托管发布中的旧队列进程退出前，Platform 拒绝保存启用和提交派单。先升级 Platform，再升级调用端 weacon-agent。

团队 Orchestrator 的 `plan-agent` 预览和 `dispatch-agent` 派单均在机主审批前确定执行机器。
新工作区复用只读 `aiagent-capabilities` 和 `repo-list` 选机，显式指定时仅检查该机器。
机主同意后只在锁定的机器复核并执行 `task-create`。绑定工作区或通过 `--task`、`--from-request`
复用工作区时，向原机机主申请审批，同意后仅探测运行能力并新建独立 Agent Chat，跳过仓库查询与建 Task。
父 Chat 仅用于调用链。使用 Agent 专属授权前，全部 Platform 队列消费者须支持协议 14。
已有派单命令、action 参数、回调、执行记录和通知保持兼容。

CLI `requirement` 和 `task create` 经鉴权业务 API 操作。建任务时有仓库则先以 `repo-list` 核实目标机登记信息，
Platform 持久化需求关联后下发原 `task-create`。Orchestrator 派单可显式指定需求 ID，随审批锁定。
新版 CLI 传入 Meego 链接和需求字段即可直接录入，无需插件。需要迁移至 085 和队列协议 11。
需求和 Meego 操作不下发 action，工作区继续沿用现有回调、执行记录和通知。

任务侧栏和需求页删除同一 Task 的 Chat 调用分支时，Platform 核验二次确认对应的完整分支及逐 Chat 权限，
由叶节点向上逐个复用 `chat-session-transfer delete-native`。每条原生删除回执确认后移除对应的平台记录，
失败结果保留已删除清单供页面刷新与重试。已预留删除的 Chat 在 Platform 层暂缓新轮次派发。
Agent 参数、同步回执和通知契约沿用原能力。详见 [Chat 调用分支删除](./weacon-agent/action-doc/chat-session-transfer.md#chat-调用分支删除2026-12-08)。

`@Chat` 支持托管和已登记的 Antigravity 会话。Platform 在发送及出队时校验来源身份和两端
`antigravityChatReferences:1` 能力，通过 `chat-session-transfer` 传输只读消息快照。
聊天 action 继续通过 `mentions` 引用本地资料，沿用原 callback、执行记录和通知。先更新 Platform，
再升级来源与消费端 weacon-agent，无新 migration 或 weacon-cli 变更。

平台为现有聊天 action 的用户 Bot 群 @ 成功轮次增加飞书私聊完成通知。收到 `chat-done` 后
按原始入站轮次入队，平台 Bot 私聊实际发起人并提供原消息链接及有权查看的最终回复。
先应用 Platform migration 077。复用既有 callback、执行记录与站内铃铛。

六种聊天 action 的 `taskAgentRuntime` 新增 `agentsMd/files`，保留 Agent 根目录下的任意文本与
二进制文件，完整快照落在 Task `agent-runtime/files/`，Skills 入口继续兼容。Platform 对
完整 files 资产包强制检查 `aiagent-capabilities.result.agentAssets:1`，旧端拒绝而不裁剪。
先更新全部 Platform 消费者，再升级 weacon-agent；既有 JSON 列保存 format:2 包，无新 migration，
有新格式配置时禁止直接回退旧 Platform。原 callback、执行记录及通知不变，weacon-cli 无改动。

个人 Bot 在群聊工作区创建绑定个人或团队 Weacon Agent 的原生会话时，Platform 持久登记
`agent-chat`、来源和配置版本，沿六种聊天 action 共用 `taskAgentRuntime.chatScoped:true`。
群工作区沿用所选仓库模板的团队，团队 Agent 可来自其他团队。Bot 所有者始终须有 Agent 使用权。
非所有者须通过「允许当前团队成员 @ Bot」总开关。两个群聊开关同时开启时，已注册的 Weacon
用户可在群内跨团队使用绑定的 Agent，平台按 Bot 所有者校验绑定需求访问权。
明确未派发的首轮回收预留会话 ID，续聊需要首轮接收凭据。普通群消息兼容缺少数字员工迁移 066 的环境。
首轮快照按 Chat 和版本写入，续聊沿用本机快照，Task 运行包替换或清空保留快照和 Provider 目录。
原生首轮要求开发机声明 `agentAssets:1`、`agentChat:1` 和 `agentChatPreservesTaskOverlay:1`。
个人 Bot 绑定个人 Agent 时，旧机可按现有 `task-chat` 协议基于实际能力加载完整文件或旧文本 Skills。
团队 Agent 继续要求隔离能力。探测异常按暂时不可用处理，已选定的 Chat 和未知派发回执沿已有链路恢复。
兼容 Task 对话同样须收到原首轮的接收凭据后，才可从网页或飞书续聊。
兼容分流由 Platform 发布，复用既有 Action 协议、callback、执行记录和通知。
`source='bot'` 由新版 Platform 解释为首轮固定快照。需要回滚时，保留支持该来源的派发逻辑，
以免旧消费端按实时配置加载已登记的 Bot Chat。


Antigravity 通过独立 `task-chat-send-antigravity` 使用官方 ACP stdio；固定全部权限，
复用网页聊天、FIFO、基本历史、原生模型/强度、附件和普通问答。网页和平台 Bot 问答
按原生 `required` 提交同一 `answer-interaction`。失效请求返回 `INTERACTION_EXPIRED`，
卡片按原提交 ID 对账。聊天 callback/outbox、
正文与通知沿用既有边界；先部署 Platform，再升级 Agent，无需 CLI 更新或新 migration。
未开放的协作及完整原生存储生命周期边界见该 Action 详情。
Antigravity 异常 exit 立即失败并回收所属进程组，close 有界；完整本地投影保留输入、原始时间与轮次，
未取得原生 ID 时也支持 scoped history。chat-failed 的 inputNotDelivered/sessionExists 标记支持确认未提交
的网页输入恢复，不自动重发。先更新 Platform，再升级 Agent；原通知边界不变，无 CLI/migration 变更。
强度只选择原生值，不提供合成默认重置。

User Bot 的 Claude/Codex 消息卡片复用现有队列提供停止、撤回和插入；
两种聊天 action 的 interaction-state 增加 turnControl:{version:1,actionId,runId}，
停止命令接受可选 expectedActionId/expectedRunId，校验目标后再中断，旧卡不操作新轮次。
Platform 按合并 migration 074 持久化卡片控制，插入仍用原交付账本，未知只查询，卡片走 Outbox。
旧请求兼容，旧 Agent 隐藏缺少能力的按钮；074 同时包含统一配置存储扩展，发布采用停写窗口：
停止旧 Platform 全部写入者后迁移并激活，只启动新版 Bot worker，然后升级 Agent；weacon-cli 不变。
按钮不另发完成通知，原模型轮次继续通过可靠 callback 收敛结论及通知；详见两个聊天 action。
停止重试保留同一目标，每次传输使用新 action ID；首次确定无操作时撤回本次子会话回注暂停，
未知结果保守保留暂停且续聊可恢复。替换模式卡片更新已发送终态消息，保留发送期间的待更新状态。

五种聊天 action 的网页 @Agent 复用现有 `requirementSystemPrompt`、消息正文和
`taskAgentRuntime`：按实际发送者解析个人/当前团队配置，队列派发重新授权，拒绝直接插入。
Skills 继续 Task 级共享；原 callback、执行记录、通知保持不变，只部署 Platform，无 migration 或 Agent/CLI 运行代码升级。

Claude `task-chat-send` 启动前失败在 `chat-failed` 增加可选 `inputNotDelivered:true`，
保留首次具体错误、每轮只发一个终态。Platform 将该输入保留为未发送失败，网页恢复
原文、附件和引用到输入框并提示稍后重试，不自动重发。先部署 Platform，再升级 Agent；
旧字段缺省保持已消费判据，无 migration/weacon-cli 变化，详见该 action 契约。

五种聊天 action 的 `taskAgentRuntime` 容量提高到 2000 文件、单文件 10 MiB、合计 50 MiB；
携带运行包的已鉴权直连请求上限为 400 MiB，其他 action 仍为 16 MiB。结构与 callback/
执行记录/通知保持原协议；先部署 Platform，再升级消费 Agent，无 migration 或 weacon-cli 变更。
完整边界见各聊天 action 的「Agent 配置运行包容量」章节。

官方全局 Skill 收敛为 `weacon-cli` 单入口，对话操作、定时任务、飞书通知、业务状态按需
读取入口内的 references。`plugin-install` / `plugin-reconcile` 同步完整文件包并在新入口
安装成功后清理旧托管目录；`plugin-status` 检测全部子文档且不修复。Bot 专属按需注入不变。
仅需更新 Agent；原 action payload/result、callback、执行记录、通知及数据库均不变。

五 Provider 的按主对话隔离临时聊天支持可信 `temporaryChat.mainSessionId` 与四状态
`temporaryChat.systemPrompt`。Platform 控制完整 SP 文案；Agent 每轮只定位主原生记录，
将 `{{mainSessionPath}}` 替换为 JSON quoted 实际路径。模板缺省/null/对应状态空文案不注入，
不复制正文或增加权限限制。首次需更新 Platform 与 Agent，后续改 SP 文字只发布 Platform；
无 migration/CLI 变更，原 callback、执行记录与通知保持，详见各聊天 action 契约。

Claude `task-chat-send` 的 `options` 新增可选 `efforts/currentEffort`，`command`
支持当前 Chat 的 `/effort`；强度保存在 Agent 的 chat-local 配置，首轮和 resume
使用原生 `--effort`，运行中修改从下轮应用。旧 Agent/CLI 不提供强度选择，原有
聊天保持兼容；不新增 callback、执行记录或通知。需更新 Platform 与 weacon-agent，
无需 migration 或 weacon-cli 更新，详见该 action 契约。

Claude/Codex 临时对话复用聊天、资源与命名 action 的可信 `temporaryChat:{generation}`
作用域；`chat-session-transfer reset-temporary` 持久封禁并停止旧会话，清理后覆盖单份历史。
能力 `temporaryChat:1` 与 Provider 清单供 Platform 门禁，旧 Agent 不降级，CLI 无变化；
详见下方各 action 契约，不新增 callback、执行记录或通知。

本地终端对话使用 Agent 主动登记 API 与用户级 Hook，采集不新增 Action/callback。

<a id="desktop-mounted-task"></a>
**托管 Task 内的桌面对话**。Mac 通过桌面启动回执关联到托管 Task 时，平台返回
`folderId: null`。Agent 将其保存为缺省的 folderId。已有 chatId、desktopRequestId
且没有 folderId 的定位记录只约束该 Chat 和原生 session。同一 Task 的其他托管对话
和工作区操作继续按原协议分派，归档与删除仍检查正在运行的终端。属于本地分支的
桌面会话有 folderId，保留整个本地 Task 的只读限制。旧记录缺少桌面启动证据
时也保留该限制。需要升级 weacon-agent，无数据迁移，回调、执行记录和通知规则不变。

用户级插件远程安装、卸载与检查分别使用 `plugin-install`、`plugin-uninstall`、`plugin-status`，详见下表。
原生正常完成通过同一登记 API 复用平台已有完成通知；Codex/TraeX 的 owner 完成卡片复用平台回复表单，发送失败由原本地队列重试。
本地来源支持 Claude Code、Codex、TraeX、Pi；TraeX 显式使用 `plugin install --provider traex`，
其 `task-chat-send-traex history`、搜索及传输仍复用已有只读链路，托管进程跳过采集。
本地终端可通过 `weacon-cli` Skill 和已批准的 Provider 工具使用个人或团队 Agent。
常驻 Agent 核验原生身份并准备完整资产，平台通过 migration 078 下的启动回执先记录业务归属，
后续在同一条记录上关联可验证的原生历史。显式启动恢复与普通 Hook 队列独立。
DSH 和 Antigravity 显式接入后提供本地历史、运行态及正常完成通知。Antigravity 普通终端用原生 Hook
核验结束原因、空闲状态和已落盘答复。显式启动器的 DSH `--stay-open` 与 Antigravity 交互会话复用
各自 action 的 `local-control/local-send/local-receipt` 接收 owner 网页和平台 Bot 的普通文本。
DSH 严格恢复同一已结束的原生会话，Antigravity 在原 ACP 进程中继续。现有终端审批与托管会话行为继续沿用。
续聊使用本机专用 socket 和持久接收凭据，直连要求绑定 Bearer。关闭启动器后回到只读，原生资产导出仍关闭。
每次发送前复核原有 Weacon Agent 授权。前置检查超时会拒绝发送，原生确认晚到时可用原消息 ID 查回执。
升级后需重新打开显式启动器，使权限复核与回执协议生效。
先升级 Platform 和 Agent，再安装或更新插件并重新加载原生会话。
history、chat-search、@Chat 和快照传输复用原生解析器及既有协议，通过私有 locator 读取；
已登记本地会话的通用运行控制及 native 删除/fork 在分派前拒绝。
Codex/TraeX 的 owner 网页与平台 Bot 完成卡片入口可显式复用各自聊天 action 的
`local-control/local-send/local-receipt` 连接已运行的原生共享服务，普通文本使用原生队列，显式插入使用带轮次约束的 steer；
不启动第二个 CLI，不复用托管 turn/queue/Bot 路径，无新 callback 或完成通知。
Claude Code / Pi 仅采集原生进度与正常完成通知，不提供网页输入、Bot 回复表单或任何本地控制 operation。
Pi 的 `history`、搜索及传输复用私有 locator 和原生解析器，详见 [本地终端指南](./docs/guidance/local-terminal-chats.md)。
本地能力检查遍历原生已加载会话的分页；共享服务缺失、未加载、身份校验、协议、断线和超时
分别返回现有 `reason` 提示，并在 Agent 本地 audit 按 action ID 记录安全阶段、method 与错误码。
本地回执创建/保存失败单独记录为 storage，区分尚未发送与接收结果未知，不误报原生服务身份问题。
连接握手最多 2 秒、单 RPC 最多 5 秒、整次原生检查及接收最多 12 秒；失败不自动恢复或重发。
此修复只需更新 Agent，兼容既有 Platform，无新 action、callback、通知或 migration。
Platform 必须先支持新类型和 migration，再更新 Agent/CLI；详见
[`local-chats`](./docs/guidance/local-terminal-chats.md)。

四种聊天 action 的数字员工群聊输入在 Platform 按委托授权人本人的权限准入，
可使用其他用户的 User Bot；实际员工身份、目标 Bot/Task 归属分别保留。
普通 @、引用及编号续聊、卡片和历史召回沿用既有 action 协议，队列与回答实时复核授权。
可选 migration 067 须在全部 Platform 消费者更新后启用；旧快照和未启用环境保持原语义。
无需升级 Agent/CLI，详见四种聊天 action 的数字员工委托章节。

四种聊天 action 的 Platform 队列按已有 `completed_at` 区分模型执行失败与未发送失败：
已执行输入保留真实失败结论，但退出待发送列表、不占名额、不阻塞 FIFO，旧页面也不能重试或恢复它。
沿用原 callback、CLI 回执、执行记录与失败通知；旧记录自动兼容，仅部署 Platform，无需迁移或 Agent/CLI 发布。

`weacon-chat` Skill 获取对话内容改用 `weacon-agent download-session` 下载后读取，
Chat URL 与原生 session ID 都复用公开免登录下载；ID 通过已有公开导出根路由的 GET
精确解析。`weacon-agent chat read` 和控制操作使用独立的绑定 Agent 鉴权入口。
公开下载同时支持已登记的本地终端会话：Platform 从匹配的本地绑定取得 locator 并在
全部下载操作中透传，源 Agent 校验原生身份及文件边界；隐藏、缺失或不一致的绑定拒绝导出。
只读操作不开放本地会话的续聊、控制、fork 或删除，不新增执行记录、通知或 migration。

`weacon-agent chat read --chat … --output …` 按调用机绑定账号核验目标 Chat 归属，复用 @Chat 的
主会话/Subchat 准备及现有 session export/upload。消费 Agent 解析受控本地路径，CLI 在显式目录创建独立
原生 JSONL 快照和索引，供续聊前读取上下文；不发送消息、不要求开启续聊、无新 action、
callback、完成通知或 migration。部署 Platform 即可切换权限，原有消费端和源端兼容。

`task-git` 的路径校验、Git 命令与结果解析在独立常驻子进程执行，通过 IPC 返回既有结果。
相同在途查询与同仓库 status 合并，Git 命令共享 2 并发、64 等待槽；查询最多 32 个在途，
整轮 45 秒截止，超时或异常回收查询进程及其 POSIX 进程组，后续请求重新拉起。
payload/result、callback 与执行记录语义不变，仅需更新 Agent，无需更新 Platform/CLI 或迁移。

Bot 历史召回复用四种聊天 action 的可选服务端 `botContext` 上下文，以及
`chat-session-transfer` 的已有 download 操作。migration 065 登记 Bot 创建来源；
官方 `weacon-bot-context` Skill 仅对 Bot 来源 Chat 注入，不安装到 Provider 全局目录。
CLI `bot-context list/grep/download` 经本机 broker 和鉴权平台入口运行；正文 grep 扩展已有
`chat-search`，按五 Provider 提取正文并返回片段、Session ID 和快照身份，下载可复用搜索快照。
异步搜索状态与游标绑定来源 turn，短期保存在内存，过期显式失败；不新增 action、
callback、执行记录或通知。搜索协议见 `chat-search`，启用及保守历史回填见
[`docs/guidance/bot-context.md`](./docs/guidance/bot-context.md)。
Bot 召回 token 固定绑定创建时的 turn，旧轮次不能继承新发起人的权限；Codex/TraeX
在 Bot 普通 turn 前更新当前 Chat 的进程以刷新工具环境。迁移探测在建 Chat 事务外执行。

跨对话 CLI 的发送/队列/插入复用现有聊天 action，migration 064 保存无正文的
来源 Chat/Task 元数据。Platform 在实时流和历史中按查看者权限展示来源气泡与跳转；
Codex/TraeX 运行时按 Chat 隔离，Claude 补齐 Chat token 身份。官方 `weacon-chat` Skill
随 Agent 分发；已有 action payload/callback、回执与通知格式不变，详见各聊天 action。

网页分享续聊按 `allow_shared_continue` 开关授权已登录链接访问者，继续使用原 Chat、
Provider session、owner 配置及现有聊天 action。网页与 `weacon-agent chat` 共用发送、
耐久队列、引导和 Stop 编排；CLI 请求经本机 broker 与绑定 Agent 鉴权入口处理，
Platform migration 063 保存分享配置、逐消息实际发送者及无正文的 CLI 幂等回执。
发送者只补充头像，不进入模型提示；接收确认仍由原 `started/message-accepted` callback
收敛，不新建 action、完成通知或执行记录。TraeX 未证明历史消息归属前不开放分享。
Antigravity 托管对话以本地投影的稳定输入 ID 关联实时与历史消息，普通和 Agent 对话均支持网页分享续聊。

`weacon-agent chat` 对现有 Chat 的读取与控制按调用机绑定的 Weacon SSO ID 校验目标 Chat 归属，
允许跨 Task、跨 DevBox 操作同账号的 Chat。Task 调用按原有上下文校验来源，`sourceTurn` 兼容旧请求。
新 CLI 请求独立于分享续聊，存量队列项按入队时记录的授权处理。六种聊天 action 沿用原回调、执行记录及通知。
部署 Platform 即启用授权规则，官方 Skill 随 Agent 更新。无需新增迁移或发布 weacon-cli。
详见 [CLI 操作本人对话](./weacon-agent/action-doc/task-chat-send.md#cli-操作本人对话2026-12-07)。

定时任务支持独立的手动立即触发运行，继续复用四种聊天 action 的原 payload、
callback、执行记录和完成通知；不新增 action。运行来源与请求幂等由 Platform
持久化，原自动计划保持不变。CLI 触发入口需升级 Agent/CLI，依赖 migration 064。

Agent report 由独立 watchdog 监督，整轮 10 秒截止，短暂失败快速重试；原地恢复不重启会话。
`/health` 增加可选 PID 与心跳调度状态，CLI 对本机调度逾期 120 秒兜底重启并冷却 5 分钟，
上报网络失败不触发此兜底；旧 Agent/CLI 仍可滚动升级。Platform migration 063 引入
`runtime_report_at`，只有完整运行列表报告能续会话快照；callback/通道存活不续快照。
既有 action payload/result、执行记录与通知语义保持不变。

`file-read` 与 `file-list operation:read` 的反向 SSE/WS 正文结果复用既有队列消费后清理：消费即清空、超时不接受迟到回填、过期清扫兜底，仅保留投递回执与路径/操作元数据；不新增执行记录、通知、migration 或 Agent/CLI 协议。

Platform migration 076 为执行记录与反向队列过期清理增加索引。开发机详情进入时加载最新 100 条执行记录，点击刷新更新列表和已展开的时间线。反向 SSE/WS 的过期清理按待清理索引每批锁定并更新至多 200 条，保留原交付回执、回调与通知契约。

Action 的本地诊断 JSONL 改为有界异步顺序写入；过载或磁盘故障只计入丢弃/失败统计，
退出最多等待 2 秒 flush。大结果截断遍历与总量，文件列表、能力/端口/仓库探测只记结果摘要。
`action-history` 异步流式读取当天日志，保留原返回结构。`file-list`、`file-read`、
`aiagent-capabilities`、`ping` 不再写 Platform dispatch 生命周期表（包括失败）；
反向通道的交付队列仍是传输必需状态。无 schema 变更；Platform 与 Agent 可独立滚动升级。

`chat-session-transfer` 的历史 lifecycle 二进制修复改为 Platform 显式维护命令
`pnpm maintenance:scrub-session-chunks`，完成后停止，不再每分钟扫描历史 dispatch 表。
消费后清理及传输队列过期兜底保持原有语义，无需升级 Agent/CLI 或新增 migration。

Codex 个人 API 改由开发机上的 Codex 直连所选 LiteLLM 服务商。Platform 仅向绑定 Agent 提供本轮授权的配置，不再代理推理、签发推理票据或改写 Responses；新 Agent 声明 personalApi:2，旧代理入口返回 410。需先部署 Platform，再升级 Agent；CLI 无变更。

Codex 个人 API 模型仅支持手动配置，保存后启用即可选择，不再执行连通性/能力测试或从服务商批量获取模型。旧验证标记忽略，旧页面的 `verify/models` 操作明确拒绝；仅更新 Platform，无需升级 Agent/CLI 或新增迁移。

四种聊天 action 的 Platform Stop 暂停该 Chat 的子会话自动回注；暂停写入失败仍下发中断并补写。网页、Bot 私聊及卡片续聊统一持久记录恢复意图，确认接收后恢复，失败由既有可靠 callback 重试。仅改 Platform 编排，无新增 migration 或 Agent/CLI 发布要求，详见各聊天 action 文档。

四种聊天 action 的平台 Subchat 正常结束走既有完成通知；主会话调用 `resume_subagent` 后，由 `started` callback 持久入队平台 Bot 续接状态卡片，后台重试发送。结果回注动作本身不推送。部署前应用 migration 061，无需升级 Agent/CLI。

四种聊天 action 的会话引用在 Platform 普通发送、队列及插入入口统一按正文清理残留 Chat token；真实自引用在派发前拒绝。旧无 token 引用保持兼容，不改变 Agent 协议、callback、执行记录和通知。详见各聊天 action 及 `chat-session-transfer` 文档。

所有异步 action callback 先写入 DevBox `~/.weacon/callback-outbox/`，携带稳定
`eventId` 投递；网络或 platform 蓝绿切换失败时指数退避并在 agent 重启后续传。
platform 按 `eventId` 消费并更新单行 lifecycle index；完整 action timeline 只保存在
DevBox audit JSONL，由 `action-history` 实时读取。Claude Code / Codex 聊天 action
和 callback 只走内存 SSE，不写 `action_dispatches` / `callbacks`，刷新历史由 DevBox
原生 session JSONL 提供。滚动升级期间，不支持
`history` 的 Agent `<0.0.31` 临时保留 callback 兜底，升级后自动停止落库。

四种聊天 action 的只读 `options` 在 Skill 条目上提供可选 `origin` 来源元数据，
供 Composer 展示系统/个人/项目及官方/插件标签；不新增 action、callback、执行记录或通知。

用户 Bot 群初始化在 Platform 侧复用 `task-create`、`task-automation-list` 与
`task-automation-retry`：默认 DevBox、AI Agent 或模板缺失时先在原卡片补齐本群配置（migration 065），失败后按 worktree/脚本阶段
恢复原 Task，并按当前 action 隔离迟到 callback。Agent payload/callback 协议不变。
个人 User Bot 新建的初始化卡片只私发给 Bot 所有者，原群仍用于需求和 Task 绑定。
Team Bot 和已入队的卡片沿用原投递目标。

四种聊天 action 的普通 turn 由 Platform 消费已有生命周期 callback，自动更新 Chat
业务状态：`started → in_progress`，`chat-done → in_review`。失败/主动停止不转待审核，
中间输出和非 turn 操作不触发流转；通知与正文存储约定保持不变。详情见各聊天 action 文档。

Platform dispatch 以 agent 的 report/反向通道续租：超过 5 分钟未续租时 action
立即返回 503。在线 agent 的 direct HTTP 默认接收超时为 20 秒（显式指定的超时优先；反向通道默认仍为 8 秒）；传输超时只表示 dispatch 结果未知，
lifecycle 保持 `unknown` 并允许后续 callback 收敛，不会取消 agent 上已经开始的工作。不在 Platform HTTP 转发层设置
每台机器的统一并发上限，也不会用新请求取消已经下发的旧请求；direct HTTP 连续失败 5 次后熔断 30 秒，成功响应会清零失败计数，Ping 成功可提前解除熔断。
Platform 内部 `DispatchResult.notDispatched:true` 仅表示本次调用在交给 HTTP 或反向队列前已明确拒绝（离线、熔断、前置校验）。Provider HTTP 错误、队列写入结果不明、等待超时均不得据此推断未发送；直接插入只对该权威标记恢复可重试状态。

异步 action 必须快速返回接收结果，实际工作继续通过 callback/SSE 汇报，不能占住
Platform HTTP 请求。需要负载保护的具体 action 应在 agent 执行层按资源类型限流。

直接 HTTP agent 采用 platform-first 的鉴权能力握手：新 platform 在 report
响应声明 `actionAuthRequired` 后，新 agent 才全面强制绑定 key Bearer，兼容旧
platform 先于 agent 升级的滚动窗口；`terminal-ticket` 不参与降级，始终要求
Bearer。浏览器通用 action route 另有 session、agent owner 与 action allowlist。

机器传输按绑定时确定的类型分流：默认 `devbox` 保持 Platform 主动请求子机
`POST /action` 的既有链路；只有显式以 `--local-device` 绑定的 `local` 机器才由
agent 主动建立 `/api/agents/channel` SSE 反向通道。反向 action 在执行前先原子写入
`~/.weacon/action-inbox/` 并按 `actionId` 去重，ACK/result 经鉴权 HTTPS 回传；两种
传输共享本索引中的 action payload/result、callback、执行记录和通知语义。

显式 `weacon-cli start --ws` 使用第三条完全独立的 `reverse-ws` 传输：Platform
只写 `weacon_ws_actions`，Agent 只写 `~/.weacon/ws/`，action、ACK、result 与 callback
均经专用 Agent Channel WebSocket 往返。该模式不写 `weacon_reverse_actions`，不连接
reverse SSE，也不在断线时回退 direct HTTP；未传 `--ws` 的既有链路行为不变。
Platform 侧还必须显式设置 `WEACON_AGENT_WS_ENABLED=1`；默认关闭时不会启动 WS
gateway、占用额外端口或要求 WS 专属 migration 048。

WS 完整性补齐（2026-11-08，仅 `--ws`）：握手后每 5 秒通过专用通道提交完整活动 Chat
快照，连接保活不能续运行快照；CLI 等首份快照确认后返回可见。Action 与 direct HTTP
一样等待实际 `ActionResult`，默认 20 秒，接收 ACK 不作为成功结果；投递/等待结果不明
保留 unknown，迟到结果不覆盖 callback 已收敛的终态。接收、运行、结果按单个 action
顺序入库；Agent 重启恢复未执行的 accepted 请求，并为已确认结果保留不含请求/响应
正文的去重回执，防止迟到重投重复副作用。慢 Action 不阻塞控制操作。支持协商式消息
分块，原生历史可超过旧版单帧 16 MiB 限制；内容不改变，WS callback 传输回执不归档正文。
WS 设备终端通过同一 Agent Channel 的独立 stream 转发至本机既有 `/terminal`，保持
票据、tmux、输入输出及 detach/restart/terminate 契约，不要求 Platform 直连设备端口。
独立 `notify` 命令识别 WS 常驻进程，通过受鉴权本机 broker 和 WS outbox 投递/补投。
其他 Agent 主动业务 API 保持原入口；普通 direct HTTP、reverse SSE 和终端 gateway
保持既有行为。部署顺序为先更新 Platform（含配套 WS gateway/helper），再升级 Agent；
旧 peer 未声明新能力时保留 v1 framing。无需新增 migration 或升级 weacon-cli。


四种聊天 action 的普通 turn 支持可选 `turnContext`，仅 User Bot 通道在首轮和 resume 时注入
本条消息的实际发送者身份；能力标记用于可选协商，旧 Agent、不支持的模式或探测失败时
降级原协议并继续发送，首轮保留旧版可读身份。队列保留原始身份快照，Agent 保留静态约束。
具体结构与存量会话恢复边界见各聊天 action 文档。

`restart-agent` 的 Platform 状态检查仅跟踪已知 action：详情进入时查询一次，未完成时按
`actionId` 定向轮询、结束后停止；提交结果不明时最多补查 12 次。Platform 启动一次恢复未完成记录
与通知补偿，鉴权心跳按机器每分钟限频发现待接管任务；后台共用 5 并发队列，不再周期扫描全表历史。
Agent/CLI 协议保持不变，详见 `restart-agent` 文档。

`restart-agent` 的最新状态、pending 检查和序号分配改走生成列联合索引；启动恢复按
action_id 游标每批 100 条遍历待处理索引。先应用 migration 065 再启动新 Platform，
数据库自动兼容旧版本写入；排序、通知和重启协议保持原行为，无需升级 Agent/CLI。

普通输入的 pending/历史合并共用明确请求身份与去重计数口径，其他已识别发送者
不会靠总数确认本次请求；新增旧输入确无 client 身份时保留 count 兼容。Claude
旧原生 UUID 只有可信 Platform 归因命中才列 client 别名，命令转 Skill 同样继承。

Codex accepted/steering 最终归并也按明确消息 ID 的当前原生资源快照（含空列表）
处理附件，缓存回执不复活失效资源；live 未有快照及 legacy 配对继续保守保留。

Codex 实时/历史视觉块按实际字节提供可选展示 hash，在明确消息 ID 关联的单条
prompt 内逐图保留有效资源与内嵌缺口；支持原生 image.url dataURL，旧 Agent 无 hash
时不吞图，仍拒绝不支持的 MIME/非法 base64且不获取远程图片。

Codex canonical user 历史按明确 native/client ID 保留 response_item 的内嵌图片，
资源元数据缺失时恢复原生视觉；无法证明关联的图片保留无 actor 画廊，不按正文或整轮
猜发送者、不重复用户文字。现有 Chat 资源边界、旧 session 和生命周期/通知不变。

四种聊天 action 接受可选 `messageId`，供共享续聊逐条恢复实际发送者头像；
关联只用原生 UUID/client_id 或 Pi custom entry 的显式 parentId，不修改模型提示。
`aiagent-capabilities` 新增 Provider 级 `messageAttribution:0|1`：Claude/Codex 需协议支持，
Pi 使用内置非模型 extension，TraeX 当前为 0。生命周期、执行记录和通知沿用原链路，
旧请求兼容；详情见四种聊天 action 与 capabilities 文档。

平台 Bot 允许接收人在私聊中直接引用可回复的对话完成卡片，复用原 Chat 的续聊和附件协议。
表单和引用共用一次提交机会，确认接收后更新原卡。普通附件、图片和本地纯文本的支持范围见
[平台 Bot 引用完成卡片](./weacon-agent/action-doc/chat-resource.md#平台-bot-引用完成卡片)。
无需迁移或升级 Agent、CLI，启用顺序和飞书事件配置见 [Platform README](./platform/README.md#platform-bot-原生引用续聊)。

| Action name | 主要作用 | 详细文档 |
| --- | --- | --- |
| `task-chat-send-antigravity` | 通过官方 ACP 托管 Antigravity 网页和 Agent 对话，支持 @Agent、网页引用多个 DevBox／Task、历史、分享续聊、原生与 Codex Skill 搜索和引用、首轮前模型与强度选择、会话原生选项、问答和停止；交互式本地启动器支持 owner 网页和平台 Bot 续聊，支持平台 Bot 完成卡引用续聊（仅本地普通文本） | [`weacon-agent/action-doc/task-chat-send-antigravity.md`](./weacon-agent/action-doc/task-chat-send-antigravity.md) |
| `ping` | 探测 Weacon 到子机的 action 链路是否存活 | [`weacon-agent/action-doc/ping.md`](./weacon-agent/action-doc/ping.md) |
| `echo` | 原样回显 payload，调试转发与序列化 | [`weacon-agent/action-doc/echo.md`](./weacon-agent/action-doc/echo.md) |
| `exec` | 在子机执行 shell 命令 | [`weacon-agent/action-doc/exec.md`](./weacon-agent/action-doc/exec.md) |
| `update-agent` | Update All 先检查运行任务并提示中断风险。Update 和 Update All 共用持久化更新流程，通过 stdio 握手验证 Codex app-server、精确更新 Agent，按本次回执恢复并等待重连，然后更新和验证已安装 Plugin | [`weacon-agent/action-doc/update-agent.md`](./weacon-agent/action-doc/update-agent.md) |
| `shutdown` | 关停子机上的 weacon-agent 与 weacon-cli | [`weacon-agent/action-doc/shutdown.md`](./weacon-agent/action-doc/shutdown.md) |
| `restart-agent` | Restart 默认在关停前更新 PATH 中的 Codex 并通过 stdio 握手验证 app-server，未安装则直接重启 weacon-cli 与 weacon-agent；用本次回执确认检查结果和重新建联 | [`weacon-agent/action-doc/restart-agent.md`](./weacon-agent/action-doc/restart-agent.md) |
| `port-list` | 扫描子机 TCP 监听端口及所属进程 | [`weacon-agent/action-doc/port-list.md`](./weacon-agent/action-doc/port-list.md) |
| `port-kill` | 终止占用指定监听端口的进程 | [`weacon-agent/action-doc/port-kill.md`](./weacon-agent/action-doc/port-kill.md) |
| `terminal-ticket` | 为 owner-scoped Task 或 DevBox 终端签发单次连接或历史回放票据 | [`weacon-agent/action-doc/terminal-ticket.md`](./weacon-agent/action-doc/terminal-ticket.md) |
| `action-history` | 从 DevBox 本地 audit JSONL 读取单次 action 时间线 | [`weacon-agent/action-doc/action-history.md`](./weacon-agent/action-doc/action-history.md) |
| `repo-list` | 列出 clone 或关联的仓库、健康状态、基准分支和活动操作，供 CLI 和 Mac 门户建 Task，也供团队 Agent 派单核验共享或专属授权设备 | [`weacon-agent/action-doc/repo-list.md`](./weacon-agent/action-doc/repo-list.md) |
| `repo-scan` | 扫描指定目录的直接子目录并发现可关联的 Git 仓库 | [`weacon-agent/action-doc/repo-scan.md`](./weacon-agent/action-doc/repo-scan.md) |
| `repo-clone` | 将 Git 仓库克隆到 Weacon 工作目录 | [`weacon-agent/action-doc/repo-clone.md`](./weacon-agent/action-doc/repo-clone.md) |
| `repo-link` | 关联 DevBox 上已有的本地 Git 仓库 | [`weacon-agent/action-doc/repo-link.md`](./weacon-agent/action-doc/repo-link.md) |
| `repo-unlink` | 解除已有本地 Git 仓库与 Weacon 的关联 | [`weacon-agent/action-doc/repo-unlink.md`](./weacon-agent/action-doc/repo-unlink.md) |
| `repo-delete` | 删除一个已管理的本地仓库 | [`weacon-agent/action-doc/repo-delete.md`](./weacon-agent/action-doc/repo-delete.md) |
| `task-create` | 为网页、Mac 门户、CLI、审批派单和 Bot 入群创建 task 目录和仓库 worktree，支持机主批准的团队 Agent 专属授权设备，按 Git 共享目录排队刷新远端基线，并应用可选的平台托管仓库配置 | [`weacon-agent/action-doc/task-create.md`](./weacon-agent/action-doc/task-create.md) |
| `task-delete` | 异步删除 task 的 Shell、worktree 和 `~/.weacon/tasks/<taskId>` 全目录，按 Task 核实桌面终端占用 | [`weacon-agent/action-doc/task-delete.md`](./weacon-agent/action-doc/task-delete.md) |
| `task-archive` | 按仓库清单保存 worktree HEAD 后释放工作区，兼容无仓库任务与普通目录，按 Task 核实桌面终端占用，回收该 Task 的 User 会话引用副本并保留原生对话历史 | [`weacon-agent/action-doc/task-archive.md`](./weacon-agent/action-doc/task-archive.md) |
| `task-add-repo` | 为已存在的 task 增加一个仓库 worktree，复用远端基线刷新队列 | [`weacon-agent/action-doc/task-add-repo.md`](./weacon-agent/action-doc/task-add-repo.md) |
| `task-automation-retry` | 重跑 task 的一个或一组 automation step，重新汇总 setup 终态，群初始化进度更新到原卡片 | [`weacon-agent/action-doc/task-automation-retry.md`](./weacon-agent/action-doc/task-automation-retry.md) |
| `task-automation-cancel` | 取消 task 当前运行中的 automation | [`weacon-agent/action-doc/task-automation-cancel.md`](./weacon-agent/action-doc/task-automation-cancel.md) |
| `plugin-reconcile` | Update/Update All 升级和核验已安装的 Weacon Hook/Pi Extension 及 weacon-cli 整包，支持自定义 Home，父更新任务汇总结果 | [`weacon-agent/action-doc/plugin-reconcile.md`](./weacon-agent/action-doc/plugin-reconcile.md) |
| `plugin-install` | owner 手动或 Mac 启动时按需安装、修复本地会话 Hook、Claude/Codex 原生工具校验与 MCP、Pi 扩展和 weacon-cli 整包，逐 Provider 展示状态并沿用执行记录与通知 | [`weacon-agent/action-doc/plugin-install.md`](./weacon-agent/action-doc/plugin-install.md) |
| `plugin-uninstall` | owner 确认后撤销当前设备绑定在常驻 Agent 配置目录中的终端插件，逐 Provider 返回清理结果并更新执行记录与通知 | [`weacon-agent/action-doc/plugin-uninstall.md`](./weacon-agent/action-doc/plugin-uninstall.md) |
| `plugin-status` | 网页和 Mac 在 owner 范围实时检查 Claude/Codex/TraeX/Pi 插件配置、weacon-cli 子文档完整性、绑定和原生信任并查询安装或卸载回执，Mac 本机处理后复检；SSE 独立检查，检查不落生命周期 | [`weacon-agent/action-doc/plugin-status.md`](./weacon-agent/action-doc/plugin-status.md) |
| `aiagent-capabilities` | 支持 Mac 启动时核实插件安装目标，声明归档仓库清单协议（taskArchiveRepos:1），探测子机 Claude Code、Codex、TraeX、Pi、Antigravity CLI 与交互能力，供团队 Agent 在共享或专属授权设备上核验运行能力，识别 `~/.local/bin` 中的 TraeX，并声明完整 Agent 文件资产、Agent 对话隔离与显式派发（agentChat:1）、Task 层替换保留 Chat 快照（agentChatPreservesTaskOverlay:1）、主会话/Subchat 资料索引、Antigravity 会话资料快照、个人 API Codex 的 LiteLLM 直连配置（personalApi:2）、通用 Subchat adapter、直接插入及共享续聊消息归属能力 | [`weacon-agent/action-doc/aiagent-capabilities.md`](./weacon-agent/action-doc/aiagent-capabilities.md) |
| `file-read` | 在可选真实路径边界内读取绝对或 home-relative 文件、软链及目录，支持本人机器路径搜索、Task 绝对路径目录浏览与文本编辑版本、分块预览/下载、Chat 缺失仓库目录核验及读取共享 DevBox 的 `~/.dot.md` | [`weacon-agent/action-doc/file-content.md`](./weacon-agent/action-doc/file-content.md) |
| `file-write` | 原子保存文本文件，支持设备 owner 按版本更新现有绝对路径文本文件；在指定工作区内创建空文件、改名和删除资源，支持仓库目录改名 | [`weacon-agent/action-doc/file-content.md`](./weacon-agent/action-doc/file-content.md) |
| `task-chat-send` | Agent 对话按 Chat 与版本加载完整资产，支持网页引用多个 DevBox／Task、@Agent 派发及成功结果回填；侧边对话每轮注入主 session 记录路径；运行 Claude Code 对话，启动失败可恢复输入，支持按轮次停止、运行中直接插入/持久交付查询、异步 Context 刷新、前台回复/后台 Bash 分阶段状态、当前会话级 fullAccess/acceptEdits/auto/manual/plan 模式、ExitPlanMode 自动收口、长时间 Workflow/subagent 原生等待与实时执行树、AskUserQuestion 原生交互、chat model/effort、goal、含图片历史、含插件 Skill 的 Composer 能力、受用户开关控制、可指定 Provider 的 subagent MCP 后台派发（`--mcp-config` 挂载 `dispatch_subagent` / `resume_subagent`，首轮失败原因及各轮结论异步注入 main chat）及待回答/终态飞书通知，支持平台 Bot 完成卡引用续聊 | [`weacon-agent/action-doc/task-chat-send.md`](./weacon-agent/action-doc/task-chat-send.md) |
| `task-chat-send-codex` | Agent 对话按 Chat 与版本加载完整资产，支持网页引用多个 DevBox／Task、@Agent 派发及成功结果回填；侧边对话每轮注入主 session 记录路径；运行 Codex thread，支持每 Chat 隔离的个人 API Provider、工作区 Codex 配置与模型目录直连 LiteLLM、忙碌拒绝后的队列恢复与原来源兼容；通过 app-server 继承全局 hooks 的启用/禁用状态并自动信任启用项，处理逐 turn 全授权开关、按轮次停止、运行中 prompt 注入/持久交付查询、原生 goal、requestUserInput、subagent 执行树、含图片历史与 Composer 能力、可指定 Provider 的 Subchat 后台派发、首轮失败回传、续聊与按轮次结论回注，并在主会话终态及子会话成功终态触发飞书通知，续接子会话时推送状态卡片，支持平台 Bot 完成卡引用续聊 | [`weacon-agent/action-doc/task-chat-send-codex.md`](./weacon-agent/action-doc/task-chat-send-codex.md) |
| `task-chat-send-traex` | Agent 对话按 Chat 与版本加载完整资产，支持网页引用多个 DevBox／Task、@Agent 派发及成功结果回填；侧边对话每轮注入主 session 记录路径；通过用户级 TraeX CLI、独立 app-server、TRAE_HOME 和原生 session 运行 TraeX thread，按模型与供应商配对路由，支持运行中直接插入/持久交付查询、计划模式、requestUserInput、subagent 执行树、可指定 Provider 的 Subchat 后台派发、首轮失败回传、续聊与按轮次结论回注，并在主会话终态及子会话成功终态触发通知，续接子会话时推送状态卡片，支持平台 Bot 完成卡引用续聊 | [`weacon-agent/action-doc/task-chat-send-traex.md`](./weacon-agent/action-doc/task-chat-send-traex.md) |
| `task-chat-send-pi` | Agent 对话按 Chat 与版本加载完整资产，支持网页引用多个 DevBox／Task、@Agent 派发及成功结果回填；侧边对话每轮注入主 session 记录路径；通过 Pi JSON event stream 和 Task-local session 运行 Pi 对话，已登记本地 Pi 仅提供只读进度、历史和 Bot 完成通知，提供状态更新 CLI 的本机 Task/Chat context，支持工具流、模型失败原因展示与历史恢复、Skills、停止与压缩、可指定 Provider 的 Subchat 后台派发、首轮失败回传、续聊与按轮次结论回注，支持平台 Bot 完成卡引用续聊 | [`weacon-agent/action-doc/task-chat-send-pi.md`](./weacon-agent/action-doc/task-chat-send-pi.md) |
| `task-chat-send-dsh` | 通过隔离 Node 和官方 SDK 托管 DeepSeek Harness，支持 Agent 资产、@Agent、网页引用多个 DevBox／Task、历史快照、原生恢复、问答/审批、模型/Plan/Compact、Bot/定时和平台 Subchat；本地 `--stay-open` 支持 owner 网页和平台 Bot 续聊，支持平台 Bot 完成卡引用续聊 | [`weacon-agent/action-doc/task-chat-send-dsh.md`](./weacon-agent/action-doc/task-chat-send-dsh.md) |
| `task-chat-title-generate` | 使用指定 Chat 相同的 AI Provider 无持久化生成简短名称，TraeX 沿用主轮次的模型供应商，不进入 Chat 历史或通知；个人 API Codex 在 Platform 本地命名，不派发此 action | [`weacon-agent/action-doc/task-chat-title-generate.md`](./weacon-agent/action-doc/task-chat-title-generate.md) |
| `task-list` | 列出本机 task 及其 worktree 仓库 | [`weacon-agent/action-doc/task-list.md`](./weacon-agent/action-doc/task-list.md) |
| `file-list` | 浏览、搜索或受限预览 DevBox 虚拟根下的文件与安全软链，供 owner-only 资源预览及 Chat 工作目录候选复用 | [`weacon-agent/action-doc/file-list.md`](./weacon-agent/action-doc/file-list.md) |
| `file-search` | 在 DevBox 虚拟根内异步检索名称或路径，支持完整扫描、匹配模式、排除规则、快照分页与取消，并返回结果树祖先目录 | [`weacon-agent/action-doc/file-search.md`](./weacon-agent/action-doc/file-search.md) |
| `task-git` | 在独立查询进程中查看 task worktree 仓库的分支、远端同步差异、变更、diff 与最近提交，批量查询按仓库返回成功结果或错误 | [`weacon-agent/action-doc/task-git.md`](./weacon-agent/action-doc/task-git.md) |
| `task-script-*` | 发现、启动、停止、重启并监控任务各 repo 的受管脚本 | [`weacon-agent/action-doc/task-script.md`](./weacon-agent/action-doc/task-script.md) |
| `chat-resource` | 在 Platform 与 DevBox 之间分块传输、读取和删除对话附件资源（含平台 Bot 引用回复、用户 Bot 原生文件、群聊直接引用中可读取的附件与 Agent 子对话附件），或导入 DevBox 本机绝对路径下的图片 | [`weacon-agent/action-doc/chat-resource.md`](./weacon-agent/action-doc/chat-resource.md) |
| `chat-session-transfer` | 为 @ 主会话联动传输平台 Subchat session 并由消费 Agent 建立本地父子索引；将需求内 User 历史会话原子发布到消费 Task 并随 Chat 删除/Task 归档回收，删除明确未派发或在清理前被拒绝时恢复 User 引用；为 `@chat` 引用及需求分析初始化不限总尺寸地传输原生 session（异步快照、校验与落盘），为 Antigravity `@Chat` 准备只读消息快照、为公开 URL 下载异步导出快照（反向下载/导出/上传分块消费后清除会话字节），并统一快照 fork 运行中/非运行中的任务对话及删除非运行会话的 DevBox 文件与 Agent 资产；Antigravity 原生会话按完整 ID 删除；支持按 main Chat 独立幂等覆盖临时对话，兼容旧 Task 槽 | [`weacon-agent/action-doc/chat-session-transfer.md`](./weacon-agent/action-doc/chat-session-transfer.md) |
| `chat-search` | 在 Platform 授权名单内搜索原生 session 完整文件（四 Provider），或以 Bot grep 模式提取五 Provider 的正文、返回片段与快照续扫位置；反向 SSE 独立执行以保持控制指令畅通 | [`weacon-agent/action-doc/chat-search.md`](./weacon-agent/action-doc/chat-search.md) |

网页显式 `@Agent` 在提交子会话时恢复发送时观察到的回填暂停。成功结论沿用 Subagent 待回填记录，
主会话空闲直接启动一轮，忙碌则等待当前轮结束。首次子会话派发确认失败后重发原消息可创建新派发。

CLI `weacon-agent chat <operation> --chat` 支持完整 Chat URL 或原生 session ID。原生 ID 先由鉴权业务 API
全平台精确解析，再按绑定账号校验归属并复用既有 Action。歧义要求完整 URL。
不新增 Action、callback、执行记录或完成通知。

CLI `chat targets/create` 和创建回执使用宿主机控制凭据或托管 Chat 的 Task token。网页、
排队消息及消息卡片触发的托管轮次均可使用。Platform 验证 Agent 绑定及 `sourceContext` 中的
来源 Chat、Task、Provider 和 DevBox，再按该 DevBox 的绑定用户检查目标 Task 与 DevBox 权限。
目标可位于同一 Platform 的另一台已授权 DevBox。Platform 用目标 DevBox 的
`aiagent-capabilities` 校验指定 Provider，将空 Chat 和创建回执原子入库。
升级先部署 Platform，再升级调用端 weacon-agent。旧 Agent 的 `sourceTurn` 格式继续兼容。
空 Chat 复用 063 的回执表，首条消息启动模型。创建本身没有独立 Action 执行记录或完成通知。
创建时指定个人或团队 Weacon Agent，Platform 另外核验来源的 Agent 使用权限，并通过
`aiagent-capabilities` 校验目标 DevBox 的 `agentChat:1` 和该 Agent 的默认 Provider。Agent 绑定、
托管来源创建关系和回执与空 Chat 原子保存，使用已有 Agent 对话及 Chat 创建关系迁移。

团队数字员工的跨 DevBox 输入先由平台 Bot 私聊目标 DevBox 所有者审批。同意后才进入
原有聊天发送和队列链路，拒绝或过期的输入在审批回执中结算。详见
[团队 Orchestrator 派单](./weacon-agent/action-doc/task-chat-send.md#团队-orchestrator-派单)。

六种聊天 action 复用已鉴权的网页 `@Agent` 子对话首轮身份。CLI 建聊可通过匹配的 Chat Task token
和短期轮次凭据记录来源消息，关系由 Platform migration 077 保存。凭据仅用于建聊归因，普通对话
操作继续使用现有授权规则。详见 [Agent 子对话建聊来源](./weacon-agent/action-doc/task-chat-send.md#agent-子对话建聊来源)。

六种聊天 action 通过已有 `text` 传递网页 DevBox／Task 引用展开后的正文及
`weacon-devbox-target` 首部。单个目标沿用 v1，多个不同目标按正文顺序使用 v2。
Platform 在发送、入队和出队时逐个校验目标，从原生历史还原全部标签。仅单独发送一个标签
时默认请求新建 Chat。需要创建时复用上述 CLI 入口和回执。聊天 callback、记录和通知沿用原链路。
变更只需部署 Platform，调用端需已有支持跨 DevBox 创建的 weacon-agent。

上述四种聊天 action 的普通 turn 回调也用于确认 CLI 请求接收：接收状态与执行终态分别记录，
不会因执行失败或停止把已接收输入改成未交付；具体乱序、队列与旧记录行为见各 action 的分享/CLI 章节。

四种聊天 action 的平台 Bot 终态通知对内容拒收补发一次固定简版，简版仍拒收或用户禁收时
跳过该接收人并确认 callback；网络、限流及持久化失败继续沿用原回调重试。详情见对应 action
的「平台 Bot 终态卡片拒收补丁」。原卡沿用原 UUID，简版使用独立稳定 UUID，飞书取 token
与 API 请求默认各 5 秒取消超时；仅部署 Platform，无需 Agent/CLI 运行升级或数据库迁移。

共享 Task 抽屉的登录观察者可使用 Task 范围的 `file-read`、`task-git`、`task-script-list/logs` 与 `task-automation-list` 查询；不授予开发机通用访问、文件写入或脚本执行权限。详见上述 action 文档。
