# `chat-session-transfer`

## Antigravity 会话资料引用（2026-12-07）

网页 `@Chat` 普通发送、队列出队和已有运行中插入支持引用托管或已登记的 Antigravity 历史。
平台验证链接访问权限，按主会话及直接子会话规则展开。本人 CLI `chat read` 复用此准备链路。
源和消费端须声明 `antigravityChatReferences:1`。同机和跨机都生成独立快照，以免并发引用覆盖彼此。

- `export-init` 传 `{chatId,sourceChatId,taskId,sessionId,provider:'antigravity',format:'antigravity-history-v1',localSession?}`。
  `chatId` 是平台生成的 `antigravity-<UUID v4>` 传输 ID，`sourceChatId` 是真实 Weacon Chat ID。
  托管会话核对 Task/Chat 登记和原生 session，优先读取投影，缺少投影时尝试只读 ACP 回放。
  本地会话核对可见的平台绑定及 Agent 私有 locator，读取绑定的原生消息记录。
- 快照以带来源身份的 JSONL 首行标识格式，后续为 `{role,text,createdAt?}` 消息。
  保留可见用户和助手文本，省略推理、工具请求和结果、附件数据及平台注入路径。
- `export-read` 和 `export-cleanup` 必须带相同的 `chatId` 和 format。`upload-init` 带相同的
  `chatId`、provider、format、大小、SHA-256 与 `{sourceChatId,sourceTaskId,sourceSessionId}`。
  `upload-chunk`/`upload-complete` 沿用原分块和校验协议。失败不发布目标快照。
- 消费端收到 `provider:'antigravity'`、`source:'downloaded'` 及 `transferId`，按保存在本机的源三元组校验后
  解析 `~/.weacon/tmp/chat-antigravity-references/<transferId>/files/session.jsonl`。单引用标签标注
  `format="antigravity-history-v1"`。组引用沿用 `session-index`，含 Antigravity 快照时将索引写在本次快照目录。
  导出临时文件在传输后清理，
  快照缓存闲置七天后回收。每次重新引用会生成当前快照。

直连传输须携带 DevBox 绑定凭据；反向通道使用既有设备身份。公开原生下载与 `@User` 的来源范围保持原契约。
快照准备由原请求反馈，不触发独立 callback、执行记录或通知。反向通道分块正文沿用消费后清理。
先部署 Platform，再升级来源及消费端 weacon-agent。无需发 weacon-cli 或执行数据库迁移。

## 覆盖临时对话（2026-11-20）

新增 `operation:'reset-temporary'`，继续复用本 action 的同步控制契约：

```ts
{
  taskId: string;
  chatId: string; // 新 Chat ID，每次覆盖均不同
  provider: 'claude-code' | 'codex' | 'traex' | 'pi' | 'dsh'; // 由 Platform 继承主 Chat
  temporaryChat: { generation: number; mainChatId?: string }; // 初次为 1，后续严格递增 1
  requestId: string;
  previousChatId?: string;
  previousGeneration?: number;
}
```

首次创建不传 previous 字段；后续必须与当前槽位精确匹配。
新协议成功返回 `{reset:true,chatId,generation,mainChatId}`（旧无 mainChatId 请求返回原结构）。同一 requestId、同一完整身份可幂等重试；
重用 ID 携带不同身份、过期代次及并发覆盖均明确拒绝。响应丢失只重试原 requestId，
不能生成新 ID 重放。新协议持久 manifest 在 `sessions/temporary/chats/<mainChatId>/manifest.json`，保存当前
身份、ready/resetting、请求 ID 和永久退役 Chat ID；不保存正文。

执行顺序为：持久 resetting fence → 等待已接收操作退出 → 停止旧 Chat 的
五 Provider CLI 进程组、context/background 和空闲/启动中的 Codex/TraeX manager → 撤销 Chat broker token
→ 清理旧临时 Home、附件、steering receipts、交互、system prompt 及消费资料副本
→ 发布新 ready 槽位。15 秒仍在 setup 时明确失败，保留 resetting，重试原请求继续。
Linux/macOS 进程组以开机及进程启动身份写入 `temporary/chats/<mainChatId>/runtimes`，重启恢复时先确认旧写入者退出，
再删除历史；无法确认清理完成时保持封禁，不假报成功。工作区代码改动不回滚。

每个 mainChatId 独立 reset 锁、manifest、current 与 journal，A 重置不会停止 B。
根目录 `temporary/index/<chatId>.json` 永久映射历史临时 Chat 到 scope，重启后无代次迟到请求仍拒绝。
省略 mainChatId 的旧协议继续操作 Task 单槽及原 `temporary/{manifest.json,current,runtimes}`，不迁移也不覆盖新 scope。
普通 `delete-native` 成功前回收对应 mainChatId 临时 scope，并在 `~/.weacon/user-reference-tombstones/<taskId>/temporary-main` 持久 tombstone，
延迟 reset 不可复活。临时 Chat 自身禁止通用 delete-native、Fork、导出；Task delete 回收全部新旧 scope writer。

普通临时操作接受相同可选 temporaryChat 作用域，按当前代次读取临时 Home；
临时作为消费方仍可引用普通 Chat/User 资料。来源为临时 Chat 的导出、Fork 和引用
由 Platform 禁止；普通 transfer/delete-native 协议不变。

开始重置和最终发布前均同步检查 worktree 仍存在且 Task 未删除/归档；
删除、归档在异步窗口内开始时拒绝 ready 发布，不创建新的 Task 目录。
已退役 Chat 的 `user-reference-cleanup` 可在无临时代次字段时继续执行幂等资料删除，
此例外仅做删除，不复活 history；其他无代次的旧 Chat 操作仍拒绝。

此操作没有独立业务完成结论，不新增 callback、执行记录或通知；页面显示即时成功/失败，
Agent 本地 action audit 保留原有诊断。先部署 Platform，再升级声明 temporaryChatByChat:1（保留 temporaryChat:1） 的
Agent；旧 Agent 不派发此 operation，weacon-cli 无变化。

## DeepSeek Harness 完整只读快照（2026-11-02）

新增 provider=dsh。export-init 返回 format=dsh-bundle-v1；upload-init 必须显式携带该 format。
公开 download-init/status 也返回该格式；文件名 session.dsh.jsonl，Content-Type 仍是 application/x-ndjson。
旧 CLI/Agent 不支持该 Provider 时明确拒绝；需升级来源 Agent、消费 Agent、Platform，独立下载 CLI 也需升级。
已有四种 Provider 的原生 JSONL 格式保持。

这是带版本的 NDJSON bundle：首行 dsh-bundle-v1，session 行携带原生 header，native-event 行携带
原生 codec 读取的事件，attachment-chunk/end 行携带完整附件字节、偏移、大小和 SHA-256，最后是 bundle-end。
包括当前 Chat 私有 DSH_HOME 中的原生后代会话和 attachments；不包含工作区、配置或凭据文件。
它用于只读分析，不是可直接交给 dsh resume 的文件，也不授权回放历史工具。
运行中各原生 session 分别读取已提交前缀，不承诺整个会话树同一时刻的原子快照；
原始用户/模型/工具记录按授权范围保留，不宣称对正文中的任意秘密进行自动脱敏。

即使来源和消费方在同一开发机，Platform 也为 dsh 准备稳定 bundle，再沿用已有 upload/校验链路。
因此 @Chat/User/需求初始化/chat read/Bot 召回复制的单文件本身包含附件，不依赖后来会清理的外部路径。
只有来源导出需要 dsh runtime；消费方只需新 Agent。单项引用标记 format=dsh-bundle-v1，组引用仍使用 session-index。
公开下载的准备在既有异步队列执行；取消会中止导出，分块大小、消费即清理、撤销和 SHA-256 规则保持。
下载直接在该 exportId 的受管目录生成 bundle，不再经共享引用缓存复制第二份；失败清除
正文与部分文件，取消/成功消费/TTL 复用现有清理。delete-native 对旧导出缓存只在 bundle
header 的 rootSessionId 与被删 session 精确相同时移除，不清理其他会话或下载的引用缓存。

需要图片或便于读取的逐会话文件时显式执行：

```bash
weacon-agent chat unpack --file session.dsh.jsonl --output /private/output
```

仅创建新的私有批次并返回 indexPath，校验路径/序号/块偏移/数量/附件 hash，不执行任何记录。
解包同时只保持输入和一个输出文件句柄；切换会话或附件时关闭旧输出，交错记录按已验证
的路径重新追加，附件校验完成即关闭，避免附件或子会话数量耗尽句柄。
路径穿越、symlink、未知格式、截断和校验错误拒绝；该命令不调用平台或模型。
dsh inspect-native/delete-native 定位专属 Chat home；删除前仍拒绝活动 Chat。dsh Fork 暂不支持，Platform 创建新记录前即拒绝。
上述只读操作继续不产生 Chat 完成通知或新的执行记录，无新 migration。

## Antigravity 托管对话删除（2026-12-07）

`delete-native` 接收 `provider:'antigravity'`，仅支持 Platform 托管对话。Agent 从指定
Task/Chat 的 `sessions/antigravity/<chatId>/session.json` 确认原生会话归属；Platform 已知的
`sessionId` 必须与登记完全一致。首轮尚未回报原生 ID 时可以省略该字段，Agent 仍会清理
已完成本地登记的原生会话。无本地原生登记及无请求 ID 的空对话只做 Weacon 清理。

Agent 先拒绝活动中的托管轮次，再通过 Antigravity CLI 1.5.19+ 的
`agy conversations list --limit 0` 验证完整原生 UUID 和活动状态。只有完整命中时才执行
`agy conversations clean --yes <完整 UUID>`，然后复查目标已不在清单。CLI 负责目标原生会话树、备份
及活动保护，保留工作区、其他会话及用户产物。协议见
[Antigravity CLI 会话管理](https://antigravity.google/docs/cli/conversations/#cleaning-saved-conversations)。

Agent 在进入清理之前写入按 Task/Chat 隔离的持久标记，避免迟到的发送创建新轮次、投影或 Agent 资产，
也阻止新发起的原生历史回放。首次执行中断或回执丢失时，使用原 Task/Chat 重试；复查原生会话已不存在后
清理历史投影、附件、系统提示快照、资料引用和 Agent 资产。确认全部清理后返回原有 `{chatId,deleted:true}`。
删除标记保存在 `~/.weacon/antigravity-chat-deletions/<taskId>/<chatId>.json`，仅保存原生 ID 和阶段。

在任何清理前明确拒绝时，返回原有 `active chat cannot be deleted`，或
`ANTIGRAVITY_DELETE_UNSUPPORTED`、`ANTIGRAVITY_DELETE_SCOPE_MISMATCH`、`ANTIGRAVITY_DELETE_REJECTED`。
旧版 weacon-agent 的 `invalid provider` 同样表示清理尚未开始，Platform 会提示升级。
Platform 可据此回滚本次引用删除标记并保留既有快照。清理调用已经发出、复查未通过或清理失败时保留删除状态和
Platform Chat，重试确认后再删除 Platform 记录和引用。部署新版 Platform 和 weacon-agent 后生效；
已建立原生会话的 DevBox 需支持上述 Antigravity 命令。复用原删除的即时反馈与 Agent audit，
无新增 callback、Platform 执行记录、通知或迁移。

## Chat 调用分支删除（2026-12-08）

任务侧栏和需求页通过 Platform 预览待删除的 Chat 总数。分支包含选中 Chat 和同一 Task 内的全部后代，复用侧栏的有效父子关系。
平台将登录身份和精确的分支关系绑定到确认凭证，二次确认后重新校验每条 Chat 的操作权限及运行状态。
有未获授权或正在运行的 Chat 时拒绝整个请求。平台以 Task 锁登记待删除的 Chat，登记期间拒绝创建新子 Chat 和派发新轮次，已有的队列项等待本次删除结算。

Platform 由叶节点向上逐个发送既有 `delete-native`，以匹配 Chat ID 的 `{chatId,deleted:true}` 回执确认原生清理，
再移除对应的平台 Chat 和关联数据。若中途失败，保留尚未处理的 Chat，返回已删除的 Chat ID；重新预览并确认剩余分支后可重试。
旧单条删除请求仍可删除叶节点。已登记本地对话沿用隐藏逻辑。
分支结果由页面即时反馈，原生操作沿用 Agent 本地 audit，沿用原执行记录与通知规则。

## Skill 的公开下载入口（2026-11-14）

`weacon-chat` Skill 读取对话内容时使用 `weacon-agent download-session`：
完整 URL 传 `--url`；原生 session ID 传 `--session-id`，Skill 默认显式传入
`--weacon-url https://weacon.example.test/weacon`。下载命令直接访问公开下载 HTTP 接口，
不依赖本机常驻 Agent、PID 探测或 Task token。
下载完成先读 manifest，再读成功项 path；每个输入只包含指定 Chat 的主 session，
平台独立子会话需另行提供输入。DSH 沿用完整 bundle，不自动恢复或执行原生历史。

公开导出根路由新增 `GET ?sessionId=<完整 ID>`：跨 Provider/DevBox/owner 精确解析真实
Task/Chat，兼容旧裸 Chat ID；多重命中返回 409，查无结果返回 404。返回仅有
`{ok,taskId,chatId,sessionId,provider}`，不返回 Agent、owner 或本地路径。
解析后沿用原 `POST` 准备、状态、Range 文件传输及 DELETE 清理。
托管会话及已登记的本地终端会话均可作为只读来源；Platform→Agent 内部鉴权保持。
本地来源必须同时为 `local-chat` / `local`，且本地绑定的 Chat/Task/Agent/owner/provider/native session
身份全部匹配、未隐藏。缺失或不一致时拒绝，不回退为托管来源。Platform 在 init/status/read/cleanup
每次重新取得并透传 `{locatorId,providerHomeKey,sessionId}`，不接受客户端的 locator 或路径。
公开 GET 响应不暴露 locator；源 Agent 沿用现有只读白名单、当前绑定及原生文件 inode/root 校验。
客户端验证解析身份及下载 descriptor 一致，再复用
原流式写盘和 SHA-256 校验。URL/ID 别名按实际平台/Task/Chat 去重，失败保留原始 ID。

先部署 Platform，再更新消费端 Agent（含下载命令及 Skill）；CLI 只保留兼容转发。
本地来源支持复用已具备本地 locator 和 download 操作的源 Agent，无新 Action operation 或 migration。
原有 URL 客户端继续使用公开下载协议。`weacon-agent chat read` 使用独立的 broker 鉴权入口。
不新增 Action operation、callback、执行记录、通知或 migration。

## CLI 只读上下文（2026-10-30）

`weacon-agent chat read --chat <完整 Chat URL 或原生 session ID> --output <目录> --json` 经现有本机 broker 和
鉴权的 `/api/agents/chats/operations`，复用 `prepareLinkedChatMentions` 的主/子会话读取及
export/upload。Platform 解析真实 Chat/Task/session/Provider，来源身份仍校验绑定 Agent。
目标 Chat 的 `owner_sso_id` 须与调用机绑定账号的 Weacon SSO ID 一致。网页分享开关只作用于网页续聊。
原生 ID 经相同鉴权入口的 `sessionId` 字段，在全平台跨 DevBox/Provider/owner 精确解析；
`chatId` 字段继续表示显式 Chat，旧 Agent 请求不变。兼容旧裸 Chat ID；多重命中或与其他
Chat ID 冲突返回 409，要求完整 Chat URL，不猜目标。不支持前缀、路径或 resume 命令。
消费 Agent 校验返回的主 session 身份后才读取既有原生定位器或传输缓存。
归属校验随 Platform 发布，复用已有消费端请求、Action、callback、执行记录及通知协议。
此操作不注入 prompt，因此允许读取当前 Chat 或其父会话，既有发送/引用自循环保护不变。

Agent 从结构化 identities 重新解析原生文件或 ready 传输缓存，忽略远端提供的绝对路径。
CLI 仅在显式 `--output` 下创建私有独立批次；每个 JSONL 固定 inode 和初始字节范围、
异步复制并计算 SHA-256，返回 `session-index.json` 和逐项 ready/no-session/failed。
索引记录父子关系、实际本地快照时间与可用的来源传输时间；不改变模型输入或原生 session。
旧批次不覆盖，未完成末行保持原样，失败/取消清理未完成临时文件。
只读命令逐项保留下载或路径解析失败的缺口；其余主/子会话仍可保存，整批 `ok:false`。
准备失败的条目不解析任何旧缓存。该容错只对 CLI read 启用，原有 @Chat 派发仍严格拒绝不完整资料。

跨机器准备等待上限 15 分钟，超时/失败不作为目标执行结果。复用现有同步即时反馈，
不新增 action operation、callback、执行记录、通知或 migration。消费 Agent 与来源 Agent 继续
沿用既有传输能力。公开下载和 Bot 专用召回分别校验各自的授权及路径规则。

## Bot 正文搜索快照下载（2026-11-17）

团队 Orchestrator 的有界正文检索复用本节的只读准备、状态查询与
`download-cleanup revoke:true`。Platform 从授权的 Chat 生成目标身份，来源可以是机主的本机终端或授权的托管对话。
部分扫描保留同一快照供签名游标续扫，扫描结束后回收。源端的过期清扫兜底
被放弃的游标及迟到或断线的清理请求。

Bot 搜索仍复用已有 download-init/status/read/cleanup。download-cleanup 新增可选
`revoke:true`：即使 init 尚未到达，也按 exportId 与完整 Chat/Task/session/provider 身份创建取消标记，
删除快照字节并中止既有写入。迟到/重投 init、status、read 均明确拒绝；普通 cleanup 不能移除该标记。
正在执行的原生写入结束后再次回收迟到字节。取消标记只含私有状态元数据，沿既有 24 小时 TTL 回收；
不同身份不能撤销或复用该 exportId。仅 Bot 搜索的终态清理使用该参数；普通 download-cleanup 未传时保持原语义。

download-init 新增可选
`readOnlySource:true`，来源在受控原生目录中通过只读 locator 解析，不创建或同步 Provider Home；
DSH 继续生成既有只读 bundle。grep 先探测新来源 Agent 的正文搜索模式才调用该选项，
避免旧来源忽略参数。既有下载调用不传此选项时行为保持。

`weacon-agent bot-context download` 增加 `--session`、`--provider` 和 `--snapshot-id`。
Session ID 只在同 Bot 当前授权范围内精确解析，多个目标要求补 provider/chat；旧 `--chat`
及批量下载继续兼容。指定 snapshot-id 时必须属于本 turn 的搜索和相同目标身份，
Platform 复用该 exportId 的 download-status/file，不重新 prepare。过期、平台重启或源快照
被清理均明确失败，不悄悄换最新内容；显式不带 snapshot-id 才生成最新快照。
下载仍按块复核源身份与权限，CLI 校验返回的 Chat/session/provider/exportId、大小和 SHA-256。

无新增 action operation、callback、执行记录、通知或 migration。需先部署 Platform，
再更新消费和来源 Agent；weacon-cli 无变化。搜索契约见 [chat-search](./chat-search.md)。

## Bot 召回下载（2026-10-30）

`weacon-agent bot-context download` 通过专用鉴权入口复用既有 download-init/status/read/cleanup，
不新增 operation、callback、执行记录或通知；不走公开免认证入口。
Platform 每个下载操作和分块读取前，重新校验消费 Chat 的 Bot 来源、本轮实际发起人和目标权限。
原生定位、固定快照、Range、分块与 SHA-256 规则不变；只下载指定 Chat 主 session。
客户端副本按消费 Chat 隔离在 Task worktree 的 `.weacon-context/bot-history/<chatId>/batch-*`。
delete-native 同时清理该消费 Chat 的 Bot 资料；Task 归档/删除随 worktree 清理。
公开下载、@Chat 与 User 引用的既有授权语义保持原状；启用依赖 migration 065、新 Platform
及消费 Agent。来源 Agent 只需支持已有 download 操作。
参见 [启用及回填说明](../../docs/guidance/bot-context.md)。

## 主会话及 Subchat 资料引用（2026-10-28）

普通发送、耐久队列出队和运行中插入共用 Platform `linked-chat-sessions.ts`。
引用顶层主会话时，按数据库 `parent_chat_id` 枚举同 Task、同 owner 的全部直接子会话，
不依赖来源用户当前的 Subchat 开关；只引用子会话时不展开父会话或兄弟会话。
沿用已登录持链接可读的 capability 边界，客户端只提供被引用 Chat ID，不能提供子会话名单或文件路径。
消费 Chat 位于展开集合内时，按自引用拒绝，且在任何传输前完成校验。

既有 `{kind:'chat',chatId,taskId,sessionId,provider,source,label}` 可增加服务端字段：
`subchats?:[{kind:'chat',chatId,taskId,sessionId:string|null,provider,source,label,parentChatId,snapshotAt?}]`；
主项也可携带 `snapshotAt`。子会话可混用 Claude Code/Codex/TraeX/Pi，来源始终同 Task。
同 DevBox 解析已有本地文件；跨 DevBox 对所有有 session 的主/子会话复用 export/upload，
顺序准备、不截断数量，同一请求内重复选择共享下载。未生成 session 的子会话以 null 留在清单；
有 session 的文件解析或传输失败会阻止本次分析，不发布不完整的新索引。

有子会话时必须先探测消费 Agent `aiagent-capabilities.result.chatSessionGroups === 1`；
旧 Agent 明确提示升级，普通单会话引用保持兼容。只需升级消费 Agent 与 Platform，
来源 Agent 继续使用原传输协议（大文件仍要求来源 Agent 已支持不限总尺寸导出）。无需升级 CLI 或新增 migration。

Agent 重新推导每个文件路径，校验子会话的父 ID、Task、Provider、来源和去重，原子写入
`~/.weacon/tmp/chat-session/<mainChatId>/files/session-index.json`（0600）。索引 version=1，
包含 mainChatId、indexedAt、instructions、sessions；每项记录 chatId、parentChatId、taskId、
sessionId、provider、title、source、status、absolutePath、snapshotAt、byteSize。
status 为 ready/no-session；本地原生文件是实时资料，snapshotAt=null，不能声称是固定快照。
跨机每个文件各自有快照时间，不承诺全组在同一时刻截取。再次 @ 时重新枚举并刷新，未发送时不后台持续同步。

有子会话的 prompt 保留 `weacon-chat-session`，增加 `format="session-index" subchat-count="N"`，
标签内容为索引路径；模型先读索引，再读取主/子 session，注明来源、快照时间及缺口。
普通单会话标签仍为原始 session 路径。历史 UI 展示“含 N 个子会话”，并沿用原 Chat 深链。
不新增 action、callback、执行记录或通知，传输和聊天保持既有各自语义。

## Platform 会话引用校验（2026-10-26）

Platform 普通发送、耐久队列和运行中插入在解析引用及下载 session 前，统一清理正文中已删除的 Chat token 对应元数据；保留旧调用方及内部调用的无 token 引用。真实自引用继续拒绝，浏览器 API 返回 `CHAT_SELF_REFERENCE` 参数错误。已明确因自引用校验失败、且尚未派发的队列项，在用户重试时事务清理残留引用；正文仍有自引用则保留失败状态供修改，不改变 FIFO 或未决派发的处理规则。

旧插入凭据的草稿指纹仅在比较时清理残留引用，不改写原消息 ID、内容或指纹；`pending/unknown` 保持发送锁并查询原交付，确认后仅清空匹配草稿。完整引用后允许英文冒号等标点，粘贴链接时补齐必要的左侧分隔空格，避免有效引用被静默清除。

此为 Platform 派发前校验修复，Agent payload/result/callback 格式不变，无需升级 Agent/CLI 或新增 migration。校验失败不启动 Provider、不传输 session，也不新增执行记录或通知。

## 功能与契约

Provider 无关的原生会话快照传输 action，供 Platform 实现 `@chat` 引用。目标会话与当前会话位于同一 DevBox 时不调用此 action；agent 直接解析 task-local 或兼容的全局 Claude/Codex/TraeX session 路径。位于不同 DevBox 时，Platform 从源 agent 导出稳定快照，再写入目标 agent 固定目录 `~/.weacon/tmp/chat-session/<chatId>/files/session.jsonl`。

payload 由 `operation` 区分：

- `export-init`：`{ chatId, taskId, sessionId, provider }`。agent 仅从受控 provider home 定位原生 JSONL，复制到私有 export 快照，返回 `{ chatId, provider, byteSize, sha256 }`。文件必须非空，字节数为安全整数，不设业务总大小上限。
- `export-read`：`{ chatId, offset, length }`。从快照读取最多 1 MiB，返回 `dataBase64`。
- `upload-init`：`{ chatId, provider, byteSize, sha256 }`。创建或续传 `.part`；byteSize 必须为正安全整数，不设业务总大小上限。相同 hash 幂等，源会话有新内容时按新 hash 安全重建缓存。
- `upload-chunk`：`{ chatId, offset, dataBase64 }`。只允许从当前末尾追加，单块最大 1 MiB。
- `upload-complete`：`{ chatId }`。校验大小与 SHA-256 后原子 rename，返回目标绝对路径。
- `fork-native`：`{ chatId, newChatId, taskId, sessionId, newSessionId, provider, resourceMappings? }`。运行中与非运行中统一走原生快照链路，在同一 task/provider home 内复制会话、重写 session/chat/resource ID；`newChatId` 和 `newSessionId` 必须与源 ID 不同。返回 `{ chatId, sessionId, snapshotVersion:1, snapshotAt, resourceMappings }`，其中映射为 `{ sourceResourceId, targetResourceId }[]`。不启动新 turn、不停止或等待源 turn；fork 只隔离会话，仍共享同一 Task 的代码工作区。
- `delete-native`：`{ chatId, taskId, sessionId?, provider }`。删除原生会话与该 Chat 的资源；空对话没有原生会话时只清理 Weacon 数据。只允许对非运行会话调用。Antigravity 的归属校验及原生清理见上文。

Platform 在删除派发前持久保存 User 引用删除标记及每次尝试的身份。只有调度层明确返回
`notDispatched:true`，或 Agent 在任何清理之前返回 `active chat cannot be deleted` 或上文列出的 Antigravity 明确拒绝码，才移除
本次尝试；没有其他未确认尝试时恢复该 Chat 的 User 引用能力。并发删除、超时、HTTP 错误、
可能已部分执行的失败，以及旧版本遗留的未知删除标记继续阻止引用准备。已失效的旧引用
继续回收，恢复后重新选择用户生成新快照，不恢复旧资料。尝试记录为服务端所有，草稿保存
不能覆盖。此修复只需更新 Platform，无 Agent/CLI 协议或 migration 变化，执行记录和通知不变。

需求分析对话初始化与跨 DevBox `@chat` 共用上述 export/upload 链路，均可传输超过
64 MiB 的 session；导出复用公开下载的异步流式快照，固定 inode 和初始字节范围，
复制同时计算 SHA-256，缓冲为 768 KiB，不把整个文件载入内存。接收完成时也异步
分块校验 SHA-256，需求目录落盘采用异步文件复制；健康检查和其他对话不等待整文件 IO。
同一传输 chatId 的导出、读取、上传、校验、落盘与清理按调用顺序串行执行，避免异步
等待期间的重试或清理覆盖正在处理的文件。失败删除本次临时文件，成功才原子发布。
单块上限、顺序追加、断点续传及大小/SHA-256 完整性校验继续生效。Action 名称与
payload/result 不变，旧 Platform 可继续调用；源和目标 Agent 均需更新才可传输大文件，
旧 Agent 仍可能在 export-init 或 upload-init 拒绝超过 64 MiB 的 session。CLI 无需更新。

### Fork 快照与恢复

- 两种运行态采用同一个 `fork-native` 实现，均以 Agent 开始准备时固定的文件描述符、inode 和字节范围为准；保留当前轮已持久化的全部完整事件，源后续追加不进入副本。不回退到上一轮。完整但无末尾 LF 的 JSON 也保留；只丢弃未写完的末尾事件，内部损坏和源文件截短均失败。
- 复制/改写采用异步、逐事件读取，不把整个 session 或 sidecar 一次性载入内存。主 session 沿用原有 **64 MiB** 限制；sidecar 不设总大小上限。原始公开下载的字节前缀协议保持不变，不能把 fork 的解析/修复规则用于下载。
- 未返回的工具调用只在副本中补充明确的“结果在 fork 边界不可用”记录，Claude/Pi 使用错误结果，Codex/TraeX 使用原生 output 记录；不伪造成功、不重放工具、不继承待回答 RPC、活动 action 或执行租约。Pi 按当前叶节点及压缩保留范围确定待补结果；Codex/TraeX 补写事件延续原生 ordinal，TraeX mutation 延续版本和 turn、使用独立 commit ID。
- 复制已就绪附件并生成独立 resource ID；Agent 会补充 Platform 查询后、快照前已经就绪的附件，返回本次快照的最终映射，Platform 据此落库。只改写附件元数据，原始附件字节保持不变。Claude 的原生 subagent 文件同时固定范围复制；Codex sidecar 使用下述继承快照语义。
- User Bot 静态系统提示快照（`sessions/weacon-prompts/<provider>-<chatId>.json`）也固定源文件范围复制，并按新 Chat/session ID 改写；只继承静态规则，不继承上轮发送者身份。快照准备好后才发布 native session，失败清理本次快照，重试复用同一 sealed snapshot；普通会话无此快照时不创建。`delete-native` 同时清理该 Chat 的快照。
- 所有文件先写私有 staging，附件/sidecar 准备好后才发布主 session。失败清理本次生成的文件；不会覆盖已有目标。`~/.weacon/tmp/chat-session/<newChatId>/fork.json` 保存 scope 与 preparing/ready/failed 收据：同一目标并发请求共享准备任务，ready 后重试返回原快照和原附件映射；Agent 重启后的未完成准备可按同 scope 清理重建。目标 native 文件删除后旧收据不会重新创建该 session。
- Platform POST 允许可选 UUID v4 `requestId`，按源 chat 与请求 ID 派生稳定的目标 ID。浏览器同一次未确认请求的重试复用该 ID；数据库事务一次性提交 Chat 和附件，失败后保留可恢复的 Agent 快照。新 Chat 只继承 Composer 配置，清除原 action、subagent 权限快照和业务状态生命周期字段。业务状态按现有新 Chat 默认值初始化，与运行租约分开。
- Platform→Agent fork 等待窗口为 120 秒，超时只表示结果未知，可用同一请求恢复。旧 Platform 可消费新 Agent 的原有 id 字段；新 Platform 仍接受旧 Agent 的非运行中 fork，旧 Agent 拒绝运行中 fork 时返回升级提示。运行中能力需同时部署 Platform 并更新 Agent，CLI 无变更，无新增 migration。
- 本 action 继续以同步结果反馈，不新增 callback、通知或执行记录。文件 IO 异步执行，源 turn 事件不因快照复制阻塞。原生协议回归：`WEACON_NATIVE_FORK_TEST=1 node --test test/native-session-fork.test.mjs`（cwd=`weacon-agent`）；使用本机四种 CLI、隔离 home 与 loopback 模拟模型服务，不调用真实模型。

公开 URL 下载使用以下独立 operation，四项都必须携带
`{ exportId, chatId, taskId, sessionId, provider }`。`exportId` 为 Platform 生成的 UUID v4，
每次导出独立；Agent 将元数据与快照存入 `~/.weacon/tmp/session-downloads/<exportId>/`。

- `download-init`：快速返回 `{ exportId, chatId, taskId, sessionId, provider, status:'preparing', createdAt, expiresAt }`。同一 exportId 与相同 scope 幂等。后台按机器串行准备快照，在开始复制时固定源文件字节范围，流式复制并计算 SHA-256。**文件总大小无业务上限**。运行中 session 只导出当时的原始字节前缀，末尾可能包含尚未写完的事件；不改写、不裁剪原文。
- `download-status`：返回 `preparing | ready | failed`；ready 增加 `{ snapshotAt, byteSize, sha256 }`，failed 增加 `error`。Agent 重启后未完成的任务明确失败，已完成快照仍可读取。
- `download-read`：额外携带 `{ offset, length }`，只读取 ready 快照；单块最多 1 MiB，返回 `{ exportId, offset, dataBase64 }`。校验实际读取长度，允许从任意合法 offset 继续下载。
- `download-cleanup`：取消排队或进行中的任务并删除该导出目录，不涉及原生 session 或 `@chat` 的缓存。

Agent 启动时及每分钟回收过期下载目录；默认 24 小时无活动过期，持续 status/read
会续期，未设置整个导出/下载的总时限。复制、哈希和读取采用异步有界缓冲，不将整个
文件读入内存；源文件截短会使导出失败。CLI 的 HTTP Range 重试继续读同一快照，
仅在快照过期时重新生成并从头下载。首版只包含主 session，不打包附件与 subagent sidecar。

反向 SSE / WS 的 `download-read`、`export-read` 结果及 `upload-chunk` 请求字节只在 RDS 队列中短暂中转：Platform 消费分块后
立即清空 `response_body` 并移除请求中的 `dataBase64`，保留 operation/scope 与终态元数据以 ACK 重投；超时则置为 expired 并清空字节。
回调按真实队列记录识别分块，并以状态与过期时间作为原子写入条件，重复、迟到或与清理
竞态的回调不能重新写入正文，也不复制到 action lifecycle 表。等待分块超时返回 504，
不把 WS 的 accepted/running 误当作可下载结果。跨进程交接仍使用原有队列，不依赖实例内存。
Platform 启动及每分钟分批清理已过期的遗留结果及上传请求字节（每张队列表每轮最多 200 行），包括旧版本
残留及接收进程崩溃、即时清理失败的情况。Platform migration 076 为该清扫增加待清理索引，
按到期顺序选取主键，使用短事务清除正文；多实例跳过正在清理的行。WS 关闭时只运行 SSE 清扫。
历史 action lifecycle 行不参与分钟级定时清理。通过 Platform 的
`pnpm maintenance:scrub-session-chunks` 显式分批修复，按主键每批扫描 200 行、批间暂停
250ms，每次命令默认最多 100 批（`--max-batches N` 可调，最高 1000）。只移除上述三种
operation 的 request/response dataBase64，保留状态、scope、错误和 updated_at；不读取正文到应用。
首次执行固定主键上界和“一天前”的更新时间截止点，断点按数据库身份保存在
`platform/.weacon-runtime/maintenance/`。重复命令从成功批次续跑，完成后不再查询数据库。
应在旧写入版本退出且满一天后启动最终清理；近期写入或被更新而跳过的行需在后续使用
新的 `--checkpoint PATH` 开始另一轮。旧 Platform 可继续运行，但其历史扫描要等升级后才停止。
仅队列过期兜底继续随 Platform 运行；开发与测试不直接操作远程历史数据。

Codex `fork-native` 同步复制 subagent sidecar，并将复制的记录标记为
`inheritedSnapshot`。sidecar 不设大小硬上限。这些记录只用于展示历史，不授权新会话订阅原 child thread
或补读其后续输出；新会话自己创建的子线程继续正常登记。此规则不影响 Claude、TraeX 或 Pi。

`@chat` 传输完成后各 Provider chat action 从结构化 chat mention 重新解析本地路径，在 prompt 开头生成 `<weacon-chat-session ...>绝对路径</weacon-chat-session>`。该链路仍按现有身份规则解析目标。公开下载入口接受 URL 中的 task/chat ID，重新查询真实 provider/session/agent，不接受调用方覆盖 session 或文件路径。

## 执行记录与通知

不接入 Platform action trace 和通知。分块传输与 CLI 轮询逐块记录会产生噪声；公开下载的 ID 定位只返回元数据，不派发 action；下载通过状态接口及 CLI manifest 反馈，fork/删除由右键菜单即时反馈结果，不额外制造执行记录和通知。agent 本地 audit 保留非二进制元数据，并对 `dataBase64` 强制脱敏。

## 安全约束

- chat/task/session id 均严格校验；所有导出、缓存路径由 agent 推导，调用方不能指定文件路径。
- **公开下载是显式免认证能力**：`/api/public/chat-session-exports`、`/[id]` 状态/清理路由与 `/[id]/file` 路由豁免登录，持正确 task/chat URL 或可唯一解析的完整 session ID 即可按既有来源范围下载 session；不要求 Cookie、JWT、绑定 key 或团队成员身份。只豁免该专用路由族，其他业务 API 保持原有登录门控。Platform→Agent 的内部鉴权与 transport 保持不变。
- 每次下载操作均重新解析 task/chat 归属，Agent 再验证 exportId 对应的 task/chat/session/provider。客户端下载断线不删除快照，以便续传；主动 DELETE、取消或 TTL 回收才删除。
- 源文件必须位于 Claude/Codex/TraeX/Pi 受控 session root 内；快照、metadata 与目标文件权限为 `0600`，目录为 `0700`。
- `@chat` 沿用已登录用户持正确 Chat 链接可读取的现有规则；公开下载独立采用上述免登录规则。两者均不扩大目标会话的修改权限，单次引用不设固定数量上限。
- fork/删除沿用 Chat operator 权限（owner 或现有 DevBox 管理权限），只读观察者不能调用。删除继续在 Platform 和 Agent 两层拒绝活动会话；fork 不以运行态拦截。Agent 路径仍从 task/session id 推导且不接受任意目标路径。
- 传输前固定快照，完成时校验 SHA-256，避免活跃 session 追加导致跨块内容不一致。

## 上下游依赖

- 上游：Platform chat send route 与 `platform/module/tasks/chat-session-transfer.ts`；公开下载在 `platform/app/api/public/chat-session-exports/`，编排在 `platform/module/tasks/{public-session-export.ts,session-export-service.mjs}`，客户端为 `weacon-agent download-session`。
- 实现：`weacon-agent/src/actions/chat-session-transfer.ts`，由 `src/actions/index.ts` 分发；路径根 helper 位于 `src/identity.ts`。
- 异步下载导出：`weacon-agent/src/actions/session-download-export.ts`；HTTP server 启动下载快照回收器。
- 下游：Claude/Codex/TraeX turn prompt 与 Platform 用户气泡中的引用标签渲染。

## 本地终端会话（2026-11-12）

2026-11-14 起本地来源包含 TraeX，源文件仍由登记的 Provider Home 和 locator 推导，
固定在其 `cli/sessions`；沿用同一快照与校验链路，不新增传输格式或宽化 native 写权限。
本地只读白名单同时允许 `download-status`，以便轮询既有异步快照；不会进入托管执行。

Claude Code、Codex、TraeX 和 Pi 的本地来源通过已登记的私有 locator 选择原生文件，复用原 snapshot/chunk/hash 和 download 协议。export/inspect/download 为只读操作。本地 native 的 fork/delete 继续按已登记 Task/session 拦截。
本地 DSH 的 `download-init` 和 `export-init` 返回明确不支持，防止托管 bundle 读取同一 Home 内其他会话或附件。Antigravity 本地来源通过 `task-chat-send-antigravity` 读取历史，原生文件传输暂未开放。

本地登记和生命周期元数据走独立鉴权业务 API，不新增 Action trace 或 callback；原生正常完成可携带完成标识及最终回答，复用平台原有完成通知。通知发送失败由本地持久队列重投，本地卡片只提供查看入口，不开放续聊；已有 Action 的执行记录与通知语义保持不变。协议、升级顺序及来源边界见 [本地终端接入](../../docs/guidance/local-terminal-chats.md)。

## Agent 对话运行目录

`delete-native` 在既有非运行会话校验和历史清理后，同时清除该 Chat 的
`agent-runtime/chats/<chatId>/` 完整资产版本与 Provider overlay。
现有执行记录和删除反馈沿用同一次操作。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-15 | 同一托管 Task 下的其他会话可独立传输，精确命中的原生会话仍限制写操作。详见[桌面对话的 Task 边界](../../ACTION.md#desktop-mounted-task)。 |
| 2026-12-12 | Orchestrator 本机终端检索沿用已授权 Chat 的只读快照。 |
| 2026-12-09 | Orchestrator 正文检索复用已授权 Chat 的只读快照准备与结束清理。 |
| 2026-12-07 | `@Chat` 与鉴权 `chat read` 支持 Antigravity 只读消息快照及同机、跨机传输。 |
| 2026-12-08 | Platform 二次确认并预检同 Task 调用分支，按叶节点优先复用 `delete-native`，在确认每次原生清理后删除对应平台记录。 |
| 2026-12-07 | Antigravity 托管对话复用 `delete-native`，按登记的原生完整 UUID 清理 CLI 会话后回收 Weacon 投影和 Chat 资产；支持失败后重试，保留本地终端只读边界。 |
| 2026-12-07 | `chat read` 按调用机绑定账号校验目标 Chat 归属，复用原有会话传输。公开下载与 @Chat 权限单独校验。 |
| 2026-12-04 | 本地 DSH 拒绝初始化原生会话下载和导出，本地 Antigravity 通过聊天历史入口只读查看。 |
| 2026-12-02 | 删除会话时回收同一 Chat 的 Agent 资产运行目录。 |
| 2026-12-02 | 反向传输队列按待清理索引筛选过期分块，并按主键分批擦除正文，保留既有传输回执。 |
| 2026-11-20 | 新增 reset-temporary，持久代次封禁、停止进程并覆盖单份临时会话历史。 |
| 2026-11-17 | Bot download 增加 ACL 内原生 session 精确定位与指定 grep 快照下载；download-init 支持只读来源定位，保持旧下载及传输契约；搜索清理支持 revoke 取消标记，拒绝迟到初始化并回收迟到字节。 |
| 2026-11-16 | 本地来源增加 Pi，沿用受控 locator 与已有只读协议，不创建托管 Home；原执行记录和通知语义不变。 |
| 2026-11-15 | 公开下载支持已登记的本地终端会话；每次按完整绑定身份取得 locator，复用源 Agent 只读校验，隐藏/缺失/不匹配的绑定拒绝导出；CLI 业务入口归 Agent，默认平台地址含 `/weacon`。 |
| 2026-11-14 | weacon-chat Skill 改用 weacon-cli download-session 获取正文；公开导出 GET 增加原生 ID 精确定位，随后复用原 URL 下载。既有 chat read/控制鉴权与源端 action 不变；先部署 Platform，再更新 CLI 与 Skill。 |
| 2026-11-14 | CLI `chat read` 支持完整原生 session ID 的全平台精确定位；歧义拒绝，沿用既有跨机器快照、身份校验和只读权限。先升级 Platform，再升级消费 Agent，Action 契约不变。 |
| 2026-11-14 | 本地 TraeX 会话复用现有只读导出链路，fork/delete 继续在分派和文件操作前拒绝。 |
| 2026-11-12 | 接入本地终端会话的私有 locator 与只读边界，复用现有核心链路；详见本地终端会话章节。 |
| 2026-11-12 | DSH 下载直接生成受管快照，失败/取消/到期清理覆盖部分文件；原生删除按归属清理旧缓存；解包保持有界文件句柄并兼容交错会话/附件。 |
| 2026-11-02 | 新增 dsh-bundle-v1，包含原生事件和附件；新消费端无需 dsh runtime，旧格式保持，dsh Fork 明确关闭。 |
| 2026-10-30 | chat read 复用 @Chat 主/子会话传输，显式目录保存原生快照、完整性信息和父子索引，不发送消息或扩大修改权限。 |
| 2026-10-30 | Bot 召回专用鉴权入口复用已有 download 操作，按块重查实际发起人与目标权限；delete-native 回收消费 Chat 的 Bot 临时资料。 |
| 2026-10-28 | Platform 历史 lifecycle 分块清理移出分钟级定时任务，改用显式主键分批、断点续跑命令；保留传输消费即清理及队列过期兜底，无协议或 migration 变化，无需升级 Agent/CLI。 |
| 2026-10-28 | @ 主会话联动准备全部平台 Subchat session 并生成父子关系索引；三个发送入口统一编排，混合 Provider、缺口显式标记及消费 Agent 能力门禁。需更新 Platform 与消费 Agent，无 CLI/migration 变化。 |
| 2026-10-27 | Platform 在明确未派发或 Agent 清理前拒绝删除时恢复 Chat 的 User 引用；逐尝试隔离并发及未知结果，保留旧删除保护。无 Agent/CLI 协议或 migration 变化。 |
| 2026-10-27 | 终态传输撤销在确认前精确清理 SSE/WS 本地 inbox 会话字节，保留失败去重收据；重启、重投及迟到写入无法恢复已撤销的正文。需升级 Agent，CLI 无变更。 |
| 2026-10-27 | 反向 SSE/WS 的 export-read 及 upload-chunk 纳入消费即清理、超时及迟到回调隔离，覆盖 User/@chat/需求分析的会话分片；定期回收精确范围的历史队列与 lifecycle 二进制字段。仅需更新 Platform，无 Agent/CLI 协议或 migration 变化。 |
| 2026-10-26 | Platform 统一清理已删除的 Chat 引用并拦截自引用，支持明确未派发的旧自引用失败队列项清理重试；Agent 协议和发布要求不变。 |
| 2026-10-23 | export-init 与公开下载共用异步流式快照；upload-complete 异步校验，materialize-feature 异步复制；同 chatId 传输操作串行，HTTP 仍等待完成后返回原有结果，Platform/CLI 无需协议变更。 |
| 2026-10-23 | 移除 export-init/upload-init 的 64 MiB 总大小限制，需求分析初始化及跨 DevBox @chat 共用此修复；保留非空/安全整数、单块大小、断点续传与完整性校验。源和目标 Agent 均需更新，Platform/CLI 协议不变。 |
| 2026-10-21 | fork-native 同步复制 User Bot 静态提示快照并改写 Chat/session ID，纳入发布、回滚及 delete-native 清理。 |
| 2026-10-21 | 运行中/非运行中统一使用 fork-native 固定范围快照，保留当前轮完整事件、补齐缺失工具结果、隔离附件/子线程、支持幂等恢复；Platform 同步放开入口并事务提交元数据。 |
| 2026-10-15 | 修复反向 SSE/WS 的 download-read 结果长期留库：消费即清空、终态/过期条件阻止迟到重投回填、启动与定时回收遗留正文；仅需更新 Platform。 |
| 2026-10-15 | 增加免登录 URL 下载所需的 download-init/status/read/cleanup；异步有界内存快照不限制 session 总尺寸，按 exportId 隔离、支持任意偏移续传与过期回收。旧 @chat export/upload 和 fork 的尺寸约束不变。 |
| 2026-10-10 | 移除普通发送、直接插入和 Agent prompt 组装的三个会话引用上限；保留逐会话解析和校验。Platform 与 Agent 均升级后生效，旧 Agent 仍只处理前三个引用。 |
| 2026-09-24 | Codex fork 的 sidecar 复制移除 200 MiB 大小检查；原有快照传输大小契约不变。 |
| 2026-09-17 | Codex fork 的 subagent 历史标记为继承快照，隔离原会话后续输出。 |
| 2026-07-30 | `upload-init` 接受 TraeX，补齐跨 DevBox `@chat` 的 export/upload/resolve 闭环。 |
| 2026-07-30 | Provider/session locator 扩展到独立 TraeX Task Home 与全局 Home。 |
| 2026-07-22 | 增加同 DevBox 原生会话 fork 与删除操作，供任务对话右键菜单同步维护 Platform 和 DevBox。 |
| 2026-07-20 | 新增 `@chat` 原生 session 快照、跨 DevBox 分块传输、校验与本地路径解析。 |


## 需求内 User 历史资料引用（2026-10-27）

新 User 引用由当前 Chat 的 AI 分析来源用户在当前需求的会话，不在来源 DevBox 启动 turn。
Agent 在 `aiagent-capabilities.result.userSessionReferences: 1` 声明协议支持；Platform 必须先探测消费方能力。
所有 `user-reference-*` operation 携带 `{taskId, chatId}`，其中 chatId 是消费方 Chat，目录固定为
`~/.weacon/tasks/<taskId>/worktree/.weacon-context/user-sessions/<chatId>/<referenceId>/`。

- `user-reference-init`：另带 `referenceId`，幂等准备私有 `<referenceId>.staging`；已有发布返回 ready。
- `user-reference-materialize`：另带 `{referenceId, sourceChatId, transferId, metadata}`。
  `transferId` 是 upload 链路使用的独立 ID，metadata 至少包含 `{provider, byteSize, sha256}`，可含 `snapshotAt`。
  完整性信息必须匹配缓存并再次校验文件；独立复制为 `<sourceChatId>/session.jsonl`，返回
  `{referenceId, sourceChatId, relativePath, byteSize, sha256, snapshotAt}`。传输缓存继续由 Platform 调用 cleanup-transfer 回收。
- `user-reference-publish`：另带 `{referenceId, manifest}`；manifest 包含 userId、userName、requirementId、targetTaskId、targetChatId、sessions。
  sessions 项包含 sourceChatId（兼容 chatId）、sourceTaskId、provider、sessionId、title、byteSize、sha256、snapshotAt。
  清单必须与实际已下载会话集合一致；Agent 补充受控 relativePath、taskId、chatId、referenceId，再原子发布整目录。
  返回 `{status:'ready', manifestPath}`；同一 referenceId 发布后不可追加或覆盖。
- `user-reference-status`：另带 referenceId，返回 preparing/ready/missing；取消或失效的引用返回明确错误。
- `user-reference-cleanup`：可选 referenceId，清理该引用或消费 Chat 的全部副本。
- `user-reference-invalidate-source`：另带 `{referenceId, sourceChatId}`，持久记录来源失效并删除整组副本，避免不完整清单被误当成完整资料。

四个 Provider 的普通发送及现有 steering 组装器接受 `{kind:'user', userId, referenceId, label?}`；
以服务端传入的消费 taskId/chatId 校验 manifest 和用户身份，再生成
`<weacon-user-sessions user-id="..." name="..." reference-id="...">受控 manifest 路径</weacon-user-sessions>`。
客户端路径一律忽略；历史资料仅作为分析依据，要求回答注明来源及快照时间。
Platform 首版不允许带 User 引用的活动 turn 直接插入，普通发送及排队继续支持。

操作按 Task 串行；取消、来源失效、Chat 删除、Task 归档/删除先持久写入 worktree 外的 tombstone，
异步复制结束后重新检查 fence，阻止迟到发布或重试复活。delete-native 连同消费 Chat 的资料一起删除；
Task 归档即使 worktree 已丢失也保存 fence，不创建缺失 worktree。
启动及每分钟重试 tombstone 对应清理，并回收 24 小时无准备/状态活动的 staging；已发送快照不按 TTL 删除。
会话传输失败/取消后的独立 upload/export 缓存由 Platform 持久清理任务负责。
终态 `cleanup-transfer { revoke:true }` 在返回 `revoked:true` 前，同时清理该 transferId 在
`~/.weacon/action-inbox/` 与 `~/.weacon/ws/inbox/` 的请求/结果二进制，保留 actionId、deliverySeq、
operation 与 scope 的失败 410 收据以处理 ACK 丢失及重投；不修改其他 transfer、普通 action 或 cleanup 本身。
两种反向通道在写入、重启恢复及结果重发时重新检查持久撤销标记，晚到请求不再执行，
晚到执行结果只能持久化为不含会话字节的失败收据。未撤销传输保持原有断连恢复及可靠交付语义。
Inbox 原子写入的 transfer 临时文件名携带已校验的 transferId，写盘或 rename 失败会清理临时文件；
终态撤销也按该 ID 精确删除崩溃遗留的半截临时 JSON，其他 transfer 和普通 action 的临时文件不受影响。

Fork 同步固定已发布 User 引用的文件描述符及字节范围，独立复制到新 Chat，并为每个引用派生稳定的新 UUID。
原生历史的 wrapper、绝对 manifest 路径及结构化 mentions 同时改写 referenceId/消费 Chat；
返回 `userReferenceMappings:[{sourceReferenceId,targetReferenceId,userId,label,requirementId,manifestPath,sessions}]`，
Platform 据此复制引用与来源 session 索引。映射写入 sealed receipt，重试返回相同结果。
User 副本先发布，native session 最后发布；失败回滚本次 fork 的副本，恢复准备中的 receipt 时可清理重建，
不为这种内部回滚设置删除 tombstone。原 Chat 删除不会影响 fork 的独立资料，来源 Chat 删除仍由索引反向清理。
共享 feature/chat 根下每个消费 Chat 目录保存 `.scope.json`；Task 清理仅删除匹配 taskId 的 Chat 目录，
并在 Task 外保存受控 worktree locator，删除 Task 目录或丢失 symlink 后仍能回收该 Task 的资料，不影响其他 Task。
本协议需要升级 Agent 和 Platform；CLI 无变更、不新增 action trace 或额外通知。

### 传输取消与归档恢复（2026-10-27）

`cleanup-transfer` 新增可选 `{revoke:true}`。消费方引用取消、来源删除、Chat 删除或 Task
归档的终态清理使用该参数：Agent 在进入按 transfer ID 的操作队列前，将永久取消标记写到
`~/.weacon/session-transfer-tombstones/<transferId>.revoked`，随后清理文件并返回
`{cleaned:true,revoked:true}`。标记位于缓存目录之外；迟到的 export-init、upload-init、读取、
写块及完成操作均拒绝，Agent 重启也不会使旧 ID 恢复。重试新一次引用使用新的 transfer ID。
未携带 revoke 的既有缓存清理继续允许复用 ID，旧 Platform 的调用行为保持不变。

Platform 在导出完成及每次分块读取后再次校验准备任务的有效性，取消后不再初始化目标缓存或
发送新的数据块。终态清理分别尝试来源和目标 Agent；某一端离线不阻止另一端回收。
WS 的 accepted/running 202 仅表示收到请求；文件操作必须返回明确的 result，才可推进准备、
发布或回收状态。未确认的发布不能标为 ready，未确认的清理不能删除传输索引。
只有所有 Agent 明确确认永久取消，才能删除数据库中的传输索引。旧 Agent 忽略 revoke 时，
Platform 保留清理索引并继续重试，升级后完成回收；不得将普通 cleaned 回执视为取消保证。

Task 归档使用独立的 task.archiving 两阶段标记。预检期失败或重启恢复时，仅允许新引用 ID；
归档开始前已经接受的引用 ID 继续保持取消。进入 worktree 删除阶段后保守保持封禁，直到
归档重试完成，避免将部分释放的工作区误判为可用。完整流程见
[`task-archive`](./task-archive.md)。


### Claude 的资料目录访问权限

Claude 每轮从消费 Task/Chat 的受控目录枚举已发布资料，校验 `.scope.json`、manifest、来源文件和取消 fence，
仅将通过校验的单个引用目录加入既有 `--add-dir` 参数。manual/plan 等 permission mode 保持原值，
不启用 fullAccess、不接受客户端 path、不授权整个 Task 或其他 Chat 的目录。
续聊即使没有再次 @User，也会枚举当前 Chat 已发布资料；失效、未发布或其他 scope 的资料不加入授权。
Codex/TraeX 保留现有 workspaceWrite/dangerFullAccess 策略，Pi 保持既有进程访问规则，本次不扩大其写根。


### Fork 引用预登记与冻结集合

支持 `aiagent-capabilities.result.userSessionReferenceFork: 1` 的 Agent 接受 fork-native 可选
`userReferenceMappings:[{sourceReferenceId,targetReferenceId,userId}]`。Platform 在派发前持久预登记消费方引用和
来源 session 反向索引，再把完整冻结集合交给 Agent；显式 `[]` 表示不复制引用，不能遗漏字段后重新枚举。
Agent 仅使用字段中的身份，不接受其路径；目标引用 ID 必须等于 SHA-256
`weacon-user-reference-fork:<newChatId>:<sourceReferenceId>` 的前 16 字节设置 UUID v4 与 variant bits 后的 UUID。
选中来源必须是当前消费源 Chat 下同 userId 的已发布 manifest，目录及 session 校验信息仍由 Agent 推导。

首次捕获的冻结集合写入 `fork.json.userReferenceSelection`；ready/failed/preparing receipt 重试沿用首次集合，
来源后来新增资料不会混入同一次 fork。未提交 fork 的来源删除会通过预登记索引清理目标引用，Agent 持久 fence
阻断迟到捕获或发布；只有原子提交 Chat 与引用激活完成后，fork 才作为独立消费方保留资料。
旧 Platform 省略此字段时，Agent 首次仍枚举全部已发布引用，并将所得集合封存用于后续重试。
Platform 不得仅依赖 userSessionReferences:1 判断此冻结协议能力；旧 Agent 无新能力时不派发带引用的 fork。


旧 Agent 已写入 native session 并保存 ready receipt、但 Platform 尚未提交 fork 元数据的升级恢复，
若旧 result 没有 userReferenceMappings，新 Agent 将其规范并持久为 `[]`，同时保存冻结空集。
保留旧快照时间与其他字段，不扫描当前来源的新增 User 引用；重复恢复返回同一 sealed 结果，
Platform 继续要求新协议的显式映射数组，不放宽未知/未完成交付门禁。


### 本地 Pi 来源（2026-11-16）

已登记的 Pi session 同样通过私有 locator 校验原生存储根、session header 和 inode，
只读搜索/下载/引用复用既有扫描、snapshot、chunk/hash，不创建 Task-local Home。
普通托管运行、native 删除及 fork 不因此开放。无新增 payload/callback、执行记录或通知。
