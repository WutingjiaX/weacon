# 本地终端对话登记（非 Action）

`weacon-cli start` 建联后使用 `weacon-agent plugin install` 注册用户级 Hook。
用户原终端控制 Claude Code/Codex/TraeX/Pi；登记不新增 Action、callback 或平台运行记录，原生正常完成复用平台既有完成通知，
也不创建托管 Task worktree。

TraeX 使用 `weacon-agent plugin install --provider traex` 显式安装，随后运行
`weacon-agent plugin doctor --provider traex`。默认不增加 TraeX，既有 Claude/Codex
安装命令保持不变。配置根识别 `TRAE_HOME`（默认 `~/.trae`）；有 `traecli.toml`
内联 Hook 时沿用该文件，否则写 `cli/hooks.json`。原生 `/hooks` 必须审查并信任
Weacon 自有条目；安装器不写信任记录。已用 TraeX 0.209.1 的原生 `hooks/list`
验证两个配置来源，旧 CLI 缺少原生 Hook 能力时明确失败。

## 本机协议

所有 `/internal/local-chats/*` 入口要求回环来源、当前进程发布的 local-control token，
发现文件复用 `~/.weacon/agent-local-control.json`，不把绑定凭据传给 Provider。

- GET `/internal/local-chats/plugin`：实时鉴权 Platform status，返回
  `protocolVersion:1,connected,visible,platformSupported,agentId,bindingFingerprint,providers,diagnostics,resources`。
  resources 含独立 CJS Hook、与已有 managed-skills 相同的官方 Skill 和 ownership marker。
  旧连接文件 visible 不作为就绪依据。
  `supportedProviders` 为 Agent 与实时 Platform 声明的交集；旧 Platform 无此字段时
  仅视为支持 Claude Code/Codex，TraeX 安装在原生配置写入前要求升级。
- POST `/internal/local-chats/plugin/config`：`{provider,providerHome,enabled}`。
  启用时验证真实绑定，登记 Provider Home 的绝对路径及 realpath；禁用停止新采集和 tail，
  不删除原生历史。
- POST `/internal/local-chats/events`：仅唤醒私有耐久队列，不接收任意本机路径。
- POST `/internal/local-chats/context`：`{provider,sessionId,providerHome}`，只按原生身份解析
  当前绑定的持久 Chat/Task ID；CLI 对应 `local-chats context --provider ... --session ... --provider-home ...`，
  不按 cwd 猜当前会话，不返回 token。已映射 session 的 SessionStart/UserPromptSubmit Hook
  输出原生 additionalContext，注入可信 `<weacon-chat-context>` 以复用现有平台 Skill。

Hook 命令 `node /absolute/hook.cjs --provider codex --event SessionStart --provider-home /absolute/home`；
可增加 `--resource-version` 使原生信任在升级时失效。
CLI 同等诊断入口为 `weacon-agent local-chats status` / `weacon-agent local-chats hook ...`。
原生 stdin JSON 上限 1 MiB，Hook 执行预算 1.5 秒；失败不阻断终端、留下本地诊断。
队列上限 10,000，目录 mode 700、文件 600、原子写入；Hook prompt 不写队列。

## 平台协议

GET `/api/agents/local-chats/status?agentId=...` 和 POST `/api/agents/local-chats/upsert`
使用当前绑定 Bearer。这是现有 Agent 主动业务 HTTP API 的复用，支持 direct/reverse SSE/WS；
不改变 WS Action/callback 专用通道、不在 WS 失败后回退 Action。

POST 字段为 `protocolVersion:1,eventId,agentId,provider,sessionId,providerHomeKey,locatorId,cwd,
branchName,branchKind,branchKey?,eventType,firstQuery?,observedAt,sequence,runtimeState`。
eventType 为 `session-start/prompt/stop/session-end/native-update`；每 session sequence 持久单调递增，
HTTP 重试保持 eventId 和 payload 不变。
响应 `{ok,folderId,taskId,chatId,created?,duplicate?}`。普通登记和完成通知均要求 `ok: true`、
有效的 Task 和 Chat ID，以及显式返回的 `folderId`。桌面挂载到托管 Task 时 `folderId` 为
`null`，普通本地目录返回非空 ID。故障指数退避至 60 秒，重启续传；
更换绑定后旧队列隔离，不能跨 owner 重放。
确定的 schema 4xx 进入无正文拒绝回执，不阻塞其他会话；401/403 冻结当前绑定等待重新建联。

locator 对应 Agent 私有注册表。校验安装 Home、真实根、原生 session ID、top-level 身份、
文件 inode/device 和存储边界，平台不能下发绝对路径读取。首问从原生记录提取，
首次目录/分支优先使用原生初始证据，后续固定归属并更新 latest；支持 unborn/detached/non-Git。
TraeX 的来源固定为 `TRAE_HOME/cli/sessions`，原生身份仍由 `session_meta` 证明；
首问分别解析 `event_msg`、`response_item` 和 `history_mutation append`，跳过
bootstrap、assistant 和工具输出；历史回放继续使用已有 TraeX reader。
有原生 `item_metadata` 时只识别合法 `item_index` 指向且带 `user_input_order` 的
用户输入，同批次按输入序号、跨批次按原生记录顺序选择首问并优先于旧格式候选；旧格式仅回退提取真实文本，
忽略完整的 `<system-reminder>` / `<environment_context>` 启动上下文块。

常驻 Agent 每 3 秒轮转检查最多 200 个已登记且安装仍启用的受控文件，size/mtime 变化生成
native-update 耐久事件；不扫描未登记历史，不附着用户进程。状态取 Codex 的
task_started/task_complete/turn_aborted，或 Claude user/assistant stop_reason。
缺少证据为 unknown，running 文件 5 分钟未更新降 unknown；Stop 本身不代表退出，
SessionEnd 配合原生非 running 状态标记 ended。

## 复用与只读边界

history 使用既有 readNativeSessionHistory 和大文件 worker；chat-search 使用原扫描器；
@Chat、download、export 使用原 snapshot/chunk/hash，只替换受控来源定位。
请求支持 `localSession:{locatorId,providerHomeKey,sessionId}`，也可从持久 Chat 映射恢复；
不调用会创建托管 Provider Home 的 helper。

默认 Agent 分派前拦截本地托管发送、续聊、插入、审批、停止及 native 删除/fork，即使省略 locator
也按持久 Chat 身份拒绝；Platform 同时校验业务权限。
托管进程携带 WEACON_MANAGED_SESSION，Hook 也识别已有 Task context token，防止递归采集。

命名复用真实首问临时标题、异步服务和条件更新。终端临时 export 的推理凭据无法重构时，
Agent 拒绝本地模型命名并保留首问标题，不擅用其他全局凭据、不 resume 用户 session。
启用顺序为 Platform（含 migration）→ Agent；插件命令使用 weacon-agent。
TraeX 扩展不新增 migration，复用本地会话的 069 表；先部署声明 TraeX 能力的平台，
再升级 Agent。托管 TraeX 进程携带 `WEACON_MANAGED_SESSION=1`，避免全局
Hook 重复登记；本地会话继续拒绝远程执行、fork 和 native 删除。

## 本地会话完成通知

平台 status 的 `completionNotifications:1` 表示支持可选完成通知。Agent 只在探测到该能力后，
为 `stop/native-update` 的 idle 事件携带 `completion:{id,answer}`：id 是原生轮次/消息身份的稳定
哈希，answer 复用原生文本解析且最多 4000 字符。只有原生成功结束证据才上报；中止、
SessionEnd、租约过期和 unknown 不合成成功通知。Claude 的 Stop 可配合原生最终文本确认
本轮结束；未落盘的文本可在后续文件更新时对账。首次启用跳过旧历史，后续正常轮次继续通知。

平台在登记事务完成后直接 await 既有 Provider 完成 notifier，沿用站内通知、平台 Bot、
卡片降级、签名查看链接和发送追踪，不创建托管 Action/callback 或平台侧队列。
普通元数据上报不携带完成正文，沿用原确认、退避与同步逻辑。Agent 先确认元数据登记，
再在 Agent 私有 `local-chats/completions/` 耐久保存 `completion-*` 投递文件；复用原有唤醒/3 秒 timer，
使用独立 single-flight 投递，不等待 Bot 的请求也不占用普通元数据的处理槽。通知失败只给
该文件退避，保留同一事件 ID、回答与 payload；即使登记回执已存在，重试仍进入 notifier。
通知积压不计入原 Hook 队列的 10,000 条额度；通知自身最多保留 10,000 条，满额时元数据
照常确认，原生完成游标保留在尚未入队的位置，容量恢复后继续读取，不丢弃因满额而尚未入队的完成记录。
稳定 Chat/原生完成 ID 生成同一通知 ID，只有成功确认才保存投递标记。

原生完成记录按持久字节游标异步逐行读取，不再只看当前文件尾部 1 MiB。完整 UTF-8 行
才参与解析；跨扫描的回答/轮次状态有界保存，半行等待后续写入，多个完成轮次依次入队。
先耐久保存通知再推进游标；有未读完整记录时继续由原 timer 唤醒，无需再等文件发生变化。
升级时，旧 prepared 文件中的完成 payload 与原 eventId 原样转为通知投递，元数据使用新
eventId，避免复用已接受的回执 ID 修改正文而触发冲突。

本地完成通知只发给 owner。桌面挂载的会话只提供查看入口。普通本地 Codex/TraeX 可从卡片回复，
DSH 和 Antigravity 的条件见下文。普通托管会话的卡片、回复与通知保持原行为。

升级时先应用 `088_local_chat_deliveries.sql`，再部署 Platform，最后更新对应设备上的
`weacon-agent`。无需升级 `weacon-cli` 或重新安装 Hook。旧 Agent 仍会重试空目录回执，
升级后会在下一次成功确认时清理积压的投递文件，无需手动删除队列。

核对重复推送时按 `push_id` 和 `owner_sso_id` 查 `weacon_local_chat_deliveries`。
已结算的卡片不再发送。已有 `message_id` 但未结算时，重试沿用原消息补齐后续处理。
升级前的旧卡片可依据匹配的 `bot_push_sent` 记录确认已发送。单独的本地事件登记回执
不能证明飞书已接收卡片。


## 平台续聊共享服务

Codex 和 TraeX 的本地会话支持 owner 在平台网页发送普通文本：空闲时续聊，运行中插入当前轮次。
输入区复用平台现有 Composer 外框、正文编辑、展开与发送/运行中操作组件，仅删减附件、slash 命令、模型切换、权限提升、Stop 和平台 FIFO；
空闲及运行中的普通发送均使用 Provider 原生队列，在原生服务空闲后自动开始独立轮次，终端抢先启动任务也不会误插入。
运行中按住 Command/Shift 点击按钮，或 Command/Ctrl+Enter，可显式引导当前轮次。
原有本地历史、分享读取、引用和完成通知继续使用原链路。Claude/Pi 本地会话仅供查看。

使用条件：

1. 更新 Platform 与 weacon-agent；weacon-cli 和 Hook 定义无变化，不必重新安装插件。
2. 原终端使用支持共享 App Server 的 Codex / TraeX 打开已登记会话；不要使用 `--no-daemon`。
3. 打开平台本人本地对话。确认共享服务与会话可用后显示输入区；发送消息也会出现在原生终端。
4. 权限确认和原生问题在原终端处理。服务关闭、会话已卸载或原生能力不支持时，平台保留只读，
   不会另起 CLI 恢复同一文件。先在原终端重新打开对话再重试。

控制 socket 只从已校验的 Provider Home 推导：Codex 为 `app-server-control/app-server-control.sock`，
TraeX 为 `cli/app-server-control/app-server-control.sock`。支持原生 daemon 为避免 Unix 路径长度限制
建立的私有短路径软链；同时验证入口、目标 socket 和父目录 owner，并检查 socket 代次。
不开放公网 socket，不从浏览器接收地址，不启动或停止用户 daemon。

新端点 `GET /api/tasks/chat/[chatId]/local-control` 查询动态能力；增加 `?messageId=<UUID>` 查询原接收凭据。
`POST` 只接收 `{messageId,text,expectedRunId,intent:'send'|'steer'}`；目标 Provider、设备、Task、session 和 locator
完全由平台持久绑定推导，必须同时属于当前登录 owner。隐藏或设备改绑后拒绝。平台 Bot 完成卡片复用同一授权服务；其他浏览器、Bot、CLI 和队列入口
仍不能用 payload 中的 local 标记获得控制权。

浏览器按 Chat 独立保存草稿和待确认消息。每次编辑同步保存草稿版本，未发送或被拒绝的正文在刷新、切换会话后仍保留。
发送前保存同一消息 ID；只有 accepted 或用户显式确认已在终端核对时才清空匹配版本的草稿。迟到回执不删除同 Chat 的新消息凭据，也不清空后来重新输入的相同正文。
发送中仅使用共用发送按钮的加载态，不在输入框下方显示警告条、接收结果查询或结束跟踪按钮；错误使用平台统一消息提示，连接/权限原因放在发送按钮提示中。输入占位使用通用“输入消息”，发送中可继续编辑后续草稿。
网络超时或 unknown 不代表未发送；发送请求有 20 秒确认超时，页面每 3 秒自动查询同一消息 ID 的接收凭据，刷新后自动恢复，禁止自动重新投递。
仅在结果未知且用户主动点击发送时，才使用平台确认框提示先在原终端核对；确认后可继续输入，不撤回已提交消息，也不自动发送新的轮次。
对话正文事实以原生 session 为准，Agent 接收凭据仅保存摘要和状态；平台不合成用户气泡，避免与原生历史重复。
平台消息显示复用原有原生历史刷新；本地终端通过原服务事件接收平台消息。

已用 Codex 0.162.1 / TraeX 0.209.1 的真实原生服务及隔离本地模拟模型验证空闲续聊、运行中插入和同一会话事件广播。
单元/集成测试覆盖消息去重、断线 unknown、撤销、身份不匹配、原生审批、跨端抢先启动时的原生排队、草稿刷新/切换/拒绝恢复、迟到 ACK 与旧入口只读；
协议能力而非版本号决定是否开放，未知版本失败时降级只读。

### 从平台 Bot 完成卡片续聊

Codex/TraeX 本地对话每轮完成后，平台 Bot 复用托管对话的完成卡片、下一轮 prompt 输入框和发送按钮，
只发给 Chat owner，不扩大共享会话或用户 Bot 的权限。Claude/Pi 本地完成卡片仅提供查看入口，不展示 prompt 输入框或发送按钮。
卡片表单沿用平台的 1,000 字符限制，只接收普通文本；提交时检查当前设备所有权、原绑定、原生共享服务和队列能力。
CLI 不在线、版本不支持或明确拒绝时，卡片保留回复入口并提示回到原终端，不启动第二个 CLI。

操作者必须匹配卡片持久登记的 open ID。回调只做耐久入队；原有 worker 发送前再次授权，
把 runId 在现有交互记录中持久保存后，使用稳定 submission UUID 发送原生队列消息。
重启或租约恢复不会换 runId/消息 ID；接收结果未知时只查询原凭据，不能重新发起新轮次。
原生接受后才把原卡片表单替换为“已发送”，卡片更新重试不重新发送 prompt，内部 runId 不进入卡片正文。

平台端不创建新的托管 turn 或完成通知，下一轮正常结束仍通过原生 Hook/tail 推送同样的完成卡片。
复用既有交互表、callback 和埋点，无新增 migration；先更新 Platform，再更新 Agent，weacon-cli 与 Hook 定义不变。


## Claude 与 Pi：仅查看进度和完成通知

Claude 沿用已有用户级 Hooks，直接使用原生 `claude` 即可；不需要额外启动入口或控制进程。
Pi >= 0.84.1 使用被动原生扩展，直接使用原生 `pi`，已有窗口安装后需 `/reload`：

```bash
weacon-agent plugin install --provider claude-code pi
# 按需分别启动 claude / pi
```

Pi 配置根尊重 `PI_CODING_AGENT_DIR`（默认 `~/.pi/agent`）；安装只增加自有 Extension
和官方 Skills，保留 settings、模型、认证与其他扩展。卸载先写耐久撤销，已加载的扩展
立即停止上报，即使 Agent 暂时离线也不继续采集。
平台一键安装只有在当前设备实时检查明确包含 Pi 时才加入 Pi；旧 Agent 仍可正常安装
Claude/Codex/TraeX，Pi 显示需升级，历史安装回执不能代替当前能力检查。

两者均只上报已登记原生 session 的生命周期元数据，由常驻 Agent 复用 3 秒 tail 机制
同步运行态、历史内容与最终回答。Pi 的真实 user message 落盘后再发 prompt 事件。Pi 首条 assistant 结束前可能尚未创建
原生会话文件，此时平台等待原生落盘；后续轮次持续同步已落盘进度，不自行写入或复制
原生正文来提前登记。初始化、assistant/tool 不满足首问门槛。
Pi 完成等待原生 agent_settled，并用非模型 custom entry 保存稳定态证据，避免自动重试、
压缩、follow-up 未收敛时误发成功卡片。完成标记保存原生 sessionId，/fork 继承的标记
不作为新轮次重发；无身份的旧标记仅兼容无 parentSession 的原会话。已有 Pi 窗口安装新版
扩展后需 /reload，分叉新轮次使用新版标记，历史内容仍可查看。原生错误或中止不合成成功通知。

平台完成卡片只发 owner，沿用已有通知、查看链接、幂等与私有 outbox 重试；
Claude/Pi 不带下一轮 prompt 输入框或发送按钮，网页也不显示 Composer。
Agent 和 Platform 均拒绝这两种本地 session 的 local-control/local-send/local-receipt、
普通托管 turn、审批、停止、fork/delete，不创建控制 socket、消息输入队列或额外 CLI 进程。
托管进程携带现有 Task context 时跳过采集，Codex/TraeX 原有续聊和回复表单保持原行为。

Pi 的 history、搜索、下载和引用复用受控 locator、原生 session header 与 inode 校验，
历史解析共用 managed Pi reader 和大文件 snapshot/worker，不增加会话总大小限制。
先部署支持 Pi 的 Platform，再升级 weacon-agent、安装/重新加载扩展；无需更新 weacon-cli，
无需新增数据库 migration。`plugin ready` 只证明安装配置，不证明已打开的 CLI 重新加载。

验证：`node weacon-agent/test/local-chat-native.e2e.mjs` 使用真实 Claude/Pi、临时 Home 和
本地模型接口，覆盖运行中可见、多轮同 session、完成 outbox、控制接口拒绝、卸载停止上报，
以及原生 CLI 继续正常工作；不发送实际飞书消息，实际 Bot 投递需部署后验收。

## DeepSeek Harness 和 Antigravity 本地续聊

更新 Platform 和 weacon-agent 后，重新打开原有启动器，或从终端显式开启新的交互会话：

```bash
weacon-agent local-chats launch --provider dsh --stay-open
weacon-agent local-chats launch --provider antigravity --agent-id <个人-Weacon-Agent-ID>
```

在 DeepSeek Harness 选定个人或团队 Weacon Agent 后先完成首轮。续聊时启动器在原终端环境中以原生
session ID 恢复同一会话，保持原生会话锁、模型环境及审批策略。Antigravity 在原有 ACP 连接中继续，
问答和工具批准在原终端处理。团队 Antigravity Agent 另传 `--scope team --team-id <团队-ID>`。

终端保持开启、会话已登记且空闲时，机主可从 Weacon 网页或平台 Bot 完成卡片发送普通文本。
轮次变更或设备改绑时需重新检查状态。每次发送前复核所用 Weacon Agent 的权限，检查超时会明确提示消息未发送。
DSH 在原生轮次开始后确认接收，Antigravity 根据对应的原生 ACP 请求结果确认接收。回执晚到时可用原消息 ID
查询。在原终端查看运行或处理互动。DSH 首张完成卡片
可能在续聊入口建立之前发送，此时提供查看链接。关闭启动器后，已登记会话继续支持查看。

普通 Antigravity 终端使用 `weacon-agent plugin install --provider antigravity` 更新已安装的原生 Hook。
登记后的历史随原生日志落盘刷新。普通终端完成通知需要原生停止原因、随后通过状态行或标题回报的
空闲状态和已落盘最终正文。安装器优先给未配置的状态行加观察器，保留 CLI 默认状态行。若已配置状态行，
则使用未配置的标题，显示 `Antigravity`。已设置的状态行、标题及其开关由用户管理，重开终端后生效。

当状态行和标题都已配置时，可在现有的自定义命令中为 Weacon 增加一个分支。用 `agy plugin list --json`
查询 `weacon-local-terminal` 的已安装目录，将原有的 CLI 状态 JSON 同时送给该目录下
`scripts/observe.mjs --weacon-status-line` 和原自定义命令，并保留原命令的标准输出。
进度刷新与平台 Bot 结果通知也适用于通过 ACP 启动器登记的会话。
