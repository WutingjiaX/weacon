# `update-agent`

## 功能与契约

源码版直接使用工作区的 Agent。目标版本相同时只校验版本并按原流程刷新连接和插件。
版本不同时返回明确错误，操作员在新检出目录构建后停止旧进程并重新绑定。源码版不自动升级 Codex。
以下精确安装流程仅适用于配置了 `WEACON_NPM_REGISTRY` 的独立安装包。

请求本机 weacon-cli 使用 `AgentUpdater.checkAndUpdate()` 检查 Codex app-server 并将 weacon-agent 更新到 Platform 配置的 stable 目标版本，再刷新内存中的平台连接参数。Agent 版本仍由 Platform 指定，npm 提供精确版本制品。

- payload：`{ weaconUrl: string, auth: string, targetVersion: string }`。platform action route 每次下发时根据当前请求的公开 origin + basePath 生成 `weaconUrl`，从该 `agent_id` 已消费的绑定 key 读取 `auth`，并读取 stable 版本配置形成必需的 `targetVersion` 快照；浏览器传入的同名值不会被信任。
- result：`{ updated: boolean, from: string|null, to: string|null, targetVersion:string|null, restartRequired?: boolean, sourceInstanceId?: string, codexVersion?: string, codexNotInstalled?: true }`。`updated` 仅表示 Agent 安装或原生依赖修复；`restartRequired:true` 表示 CLI 将在回应后重启，`sourceInstanceId` 为实际接收请求的 Agent 实例。Codex 字段区分已验证版本与未安装。旧版本可省略新增字段。
- 内部只读查询使用 `{ operation: 'status', updateActionId }`。返回 `{ receipt: null | { actionId, targetVersion, outcome } }`，查询不携带更新凭据、不触发安装。旧端缺少该接口时，查询不可用。
- Agent 与 CLI 控制口通信中断时可返回 `ok:false, result:{ outcomeUnknown:true }`，Platform 继续查询本次回执。

agent 校验 `targetVersion` 为严格 `x.x.x` 后将 payload 转交 weacon-cli 的回环 `POST /update`，附加真实实例 ID 和合法的 actionId，不接受外部覆盖。weacon-cli 先执行与 [Restart](./restart-agent.md) 共用的 Codex 更新和 app-server 验证。PATH 中没有 Codex 时跳过此步骤；安装或验证失败时直接返回失败，现有 Agent 继续运行。通过后再执行 `npm install -g @weacon/weacon-agent@<targetVersion>` 的精确版本收敛，包括升级与降级。weacon-cli 只在内存更新 `Supervisor` 的连接参数。Agent 或连接参数有变化，或 Codex 已验证时都会重启一次，使后续托管会话使用已验证版本。auth 在日志中脱敏。

Codex 预检收到匹配的 `initialize` 响应并核对版本后，发送 `initialized` 再关闭 stdin。
失败原因通过原回执的 `error` 字段进入执行记录，Platform 继续发送更新失败通知。
修复在运行新版 weacon-cli 后生效，用户可用新的更新请求重试。

有 actionId 的更新在回应前原子写入 `~/.weacon/updates/<actionId>.json`，保存目标版本和结果，目录 0700、文件 0600，禁止保存绑定凭据。已有回执的同 ID、同目标请求只读回原结果；不同目标拒绝。普通老调用省略 actionId 时保留原行为。`POST /update-status` 可在新 Agent 或 CLI 启动后读取原回执，成功回执仍仅证明准备阶段完成。

agent 不自行装包或重启，避免杀掉当前响应进程并与 supervisor respawn 冲突。它读取 weacon-cli 注入的 `WEACON_CLI_CONTROL_URL`，调用实际回环控制口的 `POST /update`；控制口首选 51777，被占用时由 CLI 在启动 agent 前绑定空闲端口并注入实际 URL。weacon-cli 完成装包并在 action 响应返回后优雅重启 agent。supervisor 先只向 agent 发送 SIGTERM；agent 停止接收新请求、终止 Claude/Codex active turn、把 `chat-failed` 写入 callback outbox 后退出。只有超过 grace period 才对整个进程组 SIGKILL，避免升级把对话杀掉却遗失终态。未由 weacon-cli 托管时返回 `update-agent: not supervised by weacon-cli (no control url)`。新 Agent 到控制口的请求超时 210 秒，Platform 转发超时 220 秒，任务租约为 270 秒。

活动终端不尝试跨进程恢复 PTY。SIGTERM 收口时 agent 先终止每个终端完整进程树，
把最近的滚动输出与 `interrupted/agent-restart` metadata 写入
`~/.weacon/terminal-sessions/`。新 agent 启动后，前端携带原 `sessionId`
申请只读 replay ticket，回显旧日志和明确终态；用户需要点击「新终端」才能重新
获得交互 Shell。

CLI 的 npm 查询、精确安装、缓存重试、原生依赖检查和 Codex 版本检查/更新显式使用
`~/.weacon` 为工作目录；后台 supervisor 同样固定到该目录，避免继承已删除的启动目录后
出现 `ENOENT: uv_cwd`。此修复只需更新并重新启动 weacon-cli，Platform/Agent 请求与回执
兼容，执行记录和终态通知仍沿上述链路。旧 supervisor 需从有效目录 stop 后用平台完整
连接命令重新 start；平台 Update 不升级常驻 CLI，不能单靠本 action 修复旧 CLI 的目录问题。

## 页面统一更新编排（2026-11-14）

点击 Update All 时，Platform 页面先按本次选定的本人设备检查正在运行的对话。
`GET /api/tasks/running-chats?forUpdate=1` 按登录用户的设备归属和 30 秒内的完整运行快照，
返回每台机器上正在运行的 Task 名及对话数，包含重启会中断的临时对话。
有任务运行时，用户确认后才为这批设备逐台提交更新。没有运行任务时直接提交。
取消或查询失败均不提交，不产生执行记录或通知。这是点击时的快照，不锁定后续对话。
单机 Update、原有 action 请求、回执和终态处理保持不变。只需部署 Platform。

/devbox 的 Update 与 Update All 仍 POST `type:update-agent`，但 Platform 接口立即返回 202：
`{ok:true,actionId,body:{ok:true,result:{update,to}}}`。update 为持久化整机更新任务，
不是已完成结论。目标版本与公开 Platform URL 冻结在任务中；auth 只在下发时读取，不落任务 JSON。

任务复用 `weacon_action_dispatches`，action_type=update-agent，request_payload 含
`{unifiedUpdate:1,job,...lease}`；无新增 migration。阶段为 updating-agent → reconnecting →
updating-plugin → verifying → done/failed，超时进入 unknown，后续可重新检测或由用户再发起。
排队未执行的机器不计入单机等待超时。实例启动恢复后台任务，DB 租约避免多进程重复推进；
每个运行实例最多并行推进 3 台机器，候选 SQL 在 LIMIT 前过滤有效租约，按 updated_at 轮转；
事务内再次检查租约，过期租约允许恢复。owner 变化停止任务。

内部 Agent 传输协议仍保持上文 payload/result，`persist:false`，使用派生 actionId；
老 CLI 继续精确安装目标 Agent。控制口响应只代表装包结束，不代表整次更新成功。
Platform 等待目标版本上报、Ping 和 pluginReconcile:1 能力通过，再执行
[plugin-reconcile](./plugin-reconcile.md)。Agent 未换版本也执行插件阶段。
任务在派发前持久化发送标记与实例基线。传输结果不确定或 Platform 接管时，仅按原 actionId 查询本机回执，等到有效结果后才进入重连阶段，同版本 Agent 在线不能代替回执。收到 `restartRequired:true` 时优先使用实际接收请求的实例 ID，兼容有派发基线的旧成功响应。确认新实例重新建联后才执行插件阶段。Codex 检查结果沿用 `agentResult` 持久化，在完成后展示版本或跳过原因。

15 分钟仍无回执时标记 unknown，进入低频查询，允许用户发起新任务；Platform 崩溃在持久化发送标记后、实际派发前时也遵守该规则。旧设备收到明确成功响应仍可继续，响应丢失且无本机回执时保留待确认。回执明确失败走原终态与通知。
验证使用独立请求 ID 和 operation:status，不复用安装阶段缓存结果，不修改配置。
目标版本已在线且明确缺少 pluginReconcile 时，以确定性失败结束任务、写一次通知并释放互斥；
网络失败、离线或版本未收敛仍按原阶段等待，不误判成确定性失败。

GET `/api/agents/[id]/update?actionId=...` 仅 owner 可查对应任务；省略 actionId 查最新任务。
Update All 使用相同单机 API，汇总成功、待信任、部分失败、失败和待确认。
升级期间阻止 Restart、Shutdown 和手动 Plugin 安装；与 Restart 的任务预留共用 agent 行锁。
更新不升级 weacon-cli 和 Codex 以外的 Provider CLI，不自动为未安装 Provider 安装插件。建议先升级 Platform 和 Agent，再切换运行中的 CLI，以使用新回执和完整超时预算。旧 CLI 保持原行为，无需迁移数据库。

Agent 不为内部 update-agent 发送 callback。Platform 在验证完成后事务写入整次任务终态和
一条汇总通知，替代旧页面在装包响应后立即调用 recordActionOutcome 的行为。
插件失败不回滚已更新 Agent；needs-trust 明确显示原生确认入口，不宣称已生效。

## 上下游依赖

- 上游：platform DevBox 页 Update 操作，经 `platform/app/api/agents/[id]/action/route.ts` 注入当前 `weaconUrl` 与该机绑定 `auth` 后下发；绑定 key 读取见 `platform/module/devbox/keys.ts`。
- 实现：`weacon-agent/src/actions/index.ts` 分发到 `src/actions/agent-control.ts`；要求由 weacon-cli 启动并注入 `WEACON_CLI_CONTROL_URL`。CLI 控制面与整栈 Restart/Shutdown 互斥，Platform 在 Restart 未确认时拒绝 Update。
- 下游：weacon-cli 回环 `/update`、npm 精确版本制品、`AgentUpdater.checkAndUpdate(targetVersion)`、agent 优雅重启链路。常驻 CLI 不运行每日更新 timer，也不请求 Platform 版本接口。
- 横切：platform `recordActionOutcome`、action trace、notifications 和 `composeNotificationTitle`。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-16 | 区分源码和注册表安装，保留状态查询、回执与通知语义。 |
| 2026-12-15 | Update All 提交前按机器汇总运行中的任务并确认中断风险，沿用现有更新协议。 |
| 2026-12-11 | 完成 Codex stdio 握手后再关闭 stdin，修复 Agent 更新偶发误报。失败回执区分超时、进程退出和协议校验错误。 |
| 2026-12-09 | CLI 更新子进程使用稳定的 `~/.weacon` 工作目录，修复启动目录删除后的 npm `uv_cwd` 失败；请求、回执、执行记录和通知语义保持不变。 |
| 2026-12-02 | 按 action ID 保存并查询更新回执，阻止同版本旧实例误判完成，Platform 接管复用原请求实例并保留失败结论。Codex 预发行版沿用 Restart 的比较规则。 |
| 2026-12-02 | Update/Update All 共用 Restart 的 Codex 更新与验证。验证成功后重启受管 Agent；未安装跳过，失败保留旧进程。新增兼容回执、扩大超时并等待实例换代，沿用执行记录及终态通知。 |
| 2026-11-16 | 整机插件更新结果增加 Pi；升级/验证复用已安装 Home manifest 与原父更新任务，启动版本和 callback 契约不变。 |
| 2026-11-14 | 区分确定性能力不支持与临时连接失败；任务候选在 LIMIT 前排除有效租约，避免租约占位阻塞队列。 |
| 2026-11-14 | 页面 Update/Update All 改为持久化整机更新，等待重连后升级并验证已安装插件；旧 Agent/CLI 传输协议保持兼容。 |
| 2026-10-15 | 与整栈 Restart 增加生命周期互斥，Agent 转发集中到 agent-control.ts，更新 payload/result 不变。 |
| 2026-07-28 | `targetVersion` 改为必填，由 CLI 直接安装；删除 CLI 二次请求 Platform 版本接口的逻辑。 |
| 2026-07-28 | Platform 目标版本改为强约束，本机版本不等时精确安装，支持从更高版本降级。 |
| 2026-07-28 | 移除 weacon-cli 每日定时检查、`--update-hour` 与手动 `check`；更新只由启动前检查或平台 Update 触发。 |
| 2026-07-28 | Agent 目标版本改由 Platform stable 配置控制，CLI 请求平台后安装 npm 精确版本，不再跟随 npm latest。 |
| 2026-07-20 | CLI 控制口被占用时动态绑定空闲回环端口，并向 agent 注入实际 URL。 |
| 2026-07-27 | 更新收口终端进程树并持久化滚动日志，重启后支持只读历史回放。 |
| 2026-07-17 | 重启改为先 SIGTERM agent 并等待活动对话终态持久化，超时才强杀进程组。 |
| 2026-07-10 | 新增平台一键更新，经 weacon-cli 回环控制口复用每日更新逻辑。 |
| 2026-07-13 | 由平台 `recordActionOutcome` 接入执行记录和终态通知。 |
| 2026-07-16 | 平台下发最新 weaconUrl/auth，CLI 内存刷新连接参数；参数变化时即使无需升级也重启 agent，并对 auth 日志脱敏。 |

### macOS 桌面环境凭据

环境模式的 supervisor 将平台下发的最新绑定凭据存入内存，重启 Agent 时通过子进程私有环境传递。安装和探测子进程不继承该凭据。
