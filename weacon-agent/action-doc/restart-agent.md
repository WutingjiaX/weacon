# `restart-agent`

## 功能与契约

DevBox owner 在详情页右上角点击 Restart，完整停止并重新启动本机 weacon-cli supervisor
与 weacon-agent，恢复原平台连接。运行中的对话与终端会被优雅关停；存在活动对话时 UI
先确认。Restart 按钮默认先检查并更新 Codex；未在 Weacon PATH 找到 Codex 时直接重启。
原无 payload 请求仍只重启。两种请求都保留 weacon-cli/Agent 包、agent-id、Task、仓库、
Codex 配置、登录凭证和历史。

独立于现有 action：`update-agent` 负责版本安装且只重启 Agent，`shutdown` 只关停栈；
两者都不能承担保留版本的 CLI + Agent 完整重启，因此新增此 action。

- 正式请求必须携带平台生成的稳定 `actionId`。新版按钮发送 `{ updateCodex: true }`；省略 payload 的旧调用保持原行为。
- 接收结果：`{ restarting: true, actionId }`。仅表示重启交接完成，不能作为重启成功。
- 内部能力探测：payload `{ operation: 'probe' }`，返回 `{ supported: boolean }`。
  Agent 查询运行中 CLI 的 `/health` 是否同时声明 `restart-stack` 与 `restart-status`，不只比较磁盘包版本。仅支持旧 Restart、缺少回执协议的 CLI 也需升级。
  `updateCodexSupported:true` 还要求 CLI 声明 `restart-update-codex`，Platform 仅向支持该模式的 Agent/CLI 下发更新。
  支持 Restart 但缺少新能力的 Agent/CLI 继续执行重启，平台返回 `codexUpdateUnsupported:true` 并提示本次未检查更新。
- 内部回执查询：payload `{ operation: 'status', restartActionId: string }`，返回
  `{ receipt: null | { actionId, status, fromDaemonPid, toDaemonPid?, current, error?, codexVersion?, codexNotInstalled? } }`。
  Agent 转发到 CLI 回环 `POST /restart-status`，附加真实 `process.pid`，不能由调用者覆盖。
  `current:true` 表示本次 action 已完成重启、当前 CLI 正是回执中的新 supervisor，
  且发起查询的 Agent 是它当前托管的进程。
- 控制口连接中断时返回 `ok:false, result:{ outcomeUnknown:true }`，不能当作明确拒绝。
- standalone Agent、旧 CLI 不支持；提示升级 Agent/CLI 后手动 stop/start 一次。

Agent 在 `src/actions/agent-control.ts` 中仅将请求转发到 `WEACON_CLI_CONTROL_URL` 的
回环 `POST /restart` 或 `POST /restart-with-codex-update`，只传 actionId，不接受 shell 命令、安装参数或浏览器指定的连接凭证。
CLI 先 fork 独立 session 的 worker，经 IPC 交接有效启动配置并确认 ready；控制响应
flush 后 commit，worker 再预留 1.5 秒给 HTTP/SSE/WS 转发结果，然后执行 stop/start
对应的生命周期。超时可能使原 action 响应丢失，平台必须按“结果未知”处理。

worker 定向终止交接时的旧 supervisor PID，等待旧 CLI/Agent 退出；CLI 先 SIGTERM
收口 Agent 活动对话/终端，超时才 SIGKILL。等待旧栈退出后，再调用同一 CLI 的 start。
仅在停旧前与起新前检查 singleton，不抢占其他新启动的 supervisor。

更新请求在关停前从 supervisor 的 PATH 定位实际使用的 Codex。找不到时跳过 npm 并在成功
回执中写入 `codexNotInstalled:true`。找到后查询官方 npm registry 的最新稳定版；当目标
版本更高且现有安装属于 Linux/macOS 的 npm 全局安装时，向原有 prefix 安装精确版本。
预发行版按版本优先级比较。同版本号的稳定版优先于预发行版；预发行版的三段版本号更高时，保留该安装并验证完整版本号。
非 npm 安装若需要升级，提示用户按原安装方式更新后重试。检查、安装均有超时，重启前重新解析 PATH，读取 `codex --version`
并在临时 Codex Home 中启动 `app-server --stdio`。收到与 `initialize` 请求 ID 匹配的响应后，核对实际版本，
发送 `initialized`，再关闭 stdin 并等待探测进程退出。预检限时 5 秒，失败时清理探测进程与临时目录。
失败回执使用退出码、RPC 错误码等信息记录故障阶段，过滤原生输出，旧栈继续运行。
此模式不管理终端独立 daemon。

旧 CLI 在真正收到 SIGTERM 前继续保活；worker 退出有独立监听，停旧前异常退出时
保存 failed 回执并释放管理互斥锁，不能让旧栈失去保活。回执更新通过临时文件原子
替换。done 回执包含旧/新 supervisor PID，只有新 CLI 可确认 `current:true`。
回执同时记录 worker PID；若旧 CLI 与 worker 均已退出，新 CLI 查询未完成回执时会将其
标记 failed，使手工重连后的管理操作能够恢复。仍存活的 worker 不会被提前判失败。

保留有效的 weaconUrl/auth、端口配置、cloud-ide、local-device、ws 和其它透传参数。
Update 曾刷新过的内存连接参数也应保留。启动时省略历史 `--agent-version`，使用当前已
安装 Agent，防止回退到旧启动目标。参数通过 IPC 交接，不将凭证写入重启记录。
`~/.weacon/restarts/<actionId>.json` 是无凭证的持久回执，目录 0700、文件 0600；即使
旧反向 action 在新 CLI 上重放，也不会再次重启。诊断日志在 `~/.weacon/weacon-cli.log`。

后台 supervisor、独立 worker 及其重新启动的栈使用 `~/.weacon` 为工作目录，Codex
版本检查和 npm 更新也显式使用该目录，避免原启动目录被删除后重启或安装失败。
需要更新并重新启动运行中的 weacon-cli；原 action 请求、回执与生命周期通知保持兼容。

## 平台状态、执行记录与通知

- 使用现有 `weacon_action_dispatches` 保存一行生命周期。
- 先锁 agent 行并记录重启前 `instance_id`，并发点击复用已有未完成 actionId。
  更新请求不能复用旧客户端仅重启的回执；同类请求继续使用原有幂等规则。
  在同一锁内分配 `request_payload.sequence = MAX(sequence) + 1`，查询优先返回未完成
  记录，再按递增序号排序；不能以秒精度 created_at + 随机 UUID 判断先后。
- 状态为 `restarting → reconnecting → done`；确定未下发或 Agent 明确拒绝为 `failed`。
  超过 120 秒未确认进入 `unknown`，不将网络超时或原实例的 online 租约视为成功/失败。
- 成功必须同时满足本次 action 的 done 回执且 `current:true`、新 `instance_id` 已上报、
  通过原 transport 下发的 Ping 成功。其他 Update、watchdog 或手工重连产生的新实例
  不能替代本次 action 回执。明确的 worker failed 回执立即收敛失败；结果未知后仍允许
  后续有效回执与建联收敛。未知期间引导用户检查 DevBox 与本地 CLI 日志。
  发给新版 CLI 的更新请求还必须有通过格式校验的 `codexVersion`（支持预发行版及构建后缀）或 `codexNotInstalled:true`，
  才会写入终态并在界面展示检查结果。旧版本回退结果在执行记录和界面单独标记。
- owner-scoped `GET /api/agents/[id]/restart` 在进入 DevBox 详情时查询一次历史状态；
  没有重启或已结束时不轮询。用户发起重启或进入时发现未完成重启后，页面使用
  `?actionId=<id>` 每 5 秒定向查询，`unknown` 降至每 60 秒，成功/失败即停止。
  actionId 查询仍同时约束 agent_id、action_type 与 owner，省略参数的旧调用保持兼容。
  用户提交后遇到网络错误或 5xx 时，最多补查 12 次、每次间隔 5 秒；空记录或提交前的
  终态不能提前终止补查。补查期间阻止重复管理操作，找到任务后转为 actionId 查询，
  切换机器/离开页面时取消；明确的 4xx 拒绝不补查，预算用尽后提示刷新确认。
- 后台只为已知重启 action 注册定向 monitor，按 action_id 主键每 5 秒查询，`unknown`
  降至每 60 秒，终态通知事务成功后停止；关闭页面仍继续跟踪。所有后台定向检查共享
  FIFO 队列与每进程最多 5 个并发槽位，启动恢复与心跳发现的任务不绕过此限制。
- Platform 启动仅做一次恢复检查，重新跟踪未完成记录与通知欠账；恢复失败每 60 秒
  重试，成功后不再周期扫描全表。为接管蓝绿并存期间其他进程接收的任务，鉴权成功的
  report（upsert 后）、WS 建联和有效 WS 心跳按 agent_id 定向发现未完成重启；每台机器
  每进程最多每 60 秒一次（含空结果），失败下次心跳可重试。发现查询只取 action_id、
  agent_id、status，不做 JSON 过滤或排序，不依赖 Agent 实例发生变化；旧进程接收的
  重启即使失败后仍为同一实例，也能在后续心跳被接管。无任务时不创建后台轮询定时器。
- Platform 的 migration 062 为原表增加数据库自动维护的虚拟生成列和三个非唯一索引。
  最新记录沿 `(agent_id, action_type, restart_pending, restart_sequence, created_at, action_id)`
  取一条，保留未完成优先、sequence 及同秒排序；pending 检查和心跳发现复用该索引。
  agent 行锁内从 sequence 索引取最大序号，保持并发幂等。启动恢复按 `restart_needs_check`
  索引以 action_id 游标每批 100 条恢复，失败从头重试并复用已有 monitor，不能用 OFFSET 跳过任务。
  生成列兼容历史缺值、JSON null、数字字符串及旧 SELECT 的整数转换；非重启 action 不解析 sequence。
  状态查询只读所需字段，避免携带历史 response_body。新 Platform 的启动和重启入口均校验
  migration 062 精确 checksum，未就绪时拒绝使用新查询，不回退历史扫描。
  先完成 schema 扩展再部署新 Platform；旧 Platform 仍可按原字段读写，数据库自动更新索引。
  回滚保留新增字段和索引；Agent/CLI 无协议或运行时代码变化，无需发布。
- CLI 对 Update/Restart/Shutdown 互斥；Platform 对未确认重启阻止再次 Update、Shutdown
  与删除。反向队列的接收结果不得覆盖 Restart 的最终生命周期。
- Agent 不发普通异步 callback：它会被重启且无法判定重新建联。Platform monitor
  确认终态后锁 action 行，在同一数据库事务中写入终态与通知，标题复用
  `composeNotificationTitle`；任一步失败全部回滚，后续 monitor 可补偿。
  同一事务还写入 `request_payload.notificationWritten=1`；对缺少该标记的历史终态行
  补偿通知，已完成标记的记录不会因通知保留期清理而再次生成通知。行锁 + 同 action/stage
  去重防止重复通知。
  `unknown` 不发成功/失败通知。
- 本地 audit 保留 request/acceptance；执行记录读侧追加 Platform 确认的终态，不能只显示
  旧 Agent 的接收响应。对不确定的本机启动错误，用户结合 CLI 日志诊断。

## 安全与兼容

仅 owner 可从浏览器下发或查询状态，共享成员无权限。沿用通用 action 鉴权、稳定绑定
身份与 direct-http / reverse-sse / reverse-ws 传输，不改变 report 协议和旧版本行为。
回环控制口只绑定 127.0.0.1。离线机器无法通过该链路恢复，使用现有 Reconnect。
旧无 payload action 保持原契约。自动检查需要新 Platform、Agent 及运行中的 CLI；旧设备保留原重启能力，无需 migration。

## 关键入口

- Agent：`src/actions/agent-control.ts`、`src/actions/index.ts`。
- CLI：`src/control.ts`、`src/restart.ts`、`src/restart-worker.ts`、`src/supervisor.ts`。
- Platform：`module/agents/restart.ts`、action/restart API、`app/lib/useDevboxRestart.ts`、
  `app/components/DevboxDetailHeader.tsx`、`module/agents/action-history.ts`。

统一 Update/Update All 任务未完成时禁止 Restart；预留任务时在同一 Agent 行锁内复核，避免与更新并发切换进程。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-11 | 完成 Codex stdio 握手后再关闭 stdin，修复 Restart 预检偶发误报，并在原回执中记录失败原因。 |
| 2026-12-09 | supervisor、重启 worker 与 Codex 检查/更新使用稳定工作目录，避免继承已删除的启动目录；请求、回执、执行记录和通知语义不变。 |
| 2026-12-02 | Restart 默认检查并更新 Codex，支持比较、升级和验证预发行版，未安装时直接重启。检查结果进入原回执、执行记录和终态通知链路，更新失败保留旧栈；兼容旧客户端重启。 |
| 2026-11-14 | 与持久化整机更新任务增加同机互斥，阻止更新期间 Restart。 |
| 2026-10-28 | 重启最新记录、pending 检查、序号分配与启动恢复改用 migration 062 生成列索引；启动恢复每批 100 条游标遍历。保持状态、并发与通知语义，兼容旧写入，需先扩展 schema；无需升级 Agent/CLI。 |
| 2026-10-28 | Review 修复：鉴权心跳按机器限频接管蓝绿期间的重启、提交结果不明时有界补查、后台恢复共用 5 并发 FIFO 队列。仅 Platform 逻辑变化，无 migration 或 Agent/CLI 协议变化。 |
| 2026-10-28 | Platform 重启检查改为已知 action 定向轮询，详情空闲只读一次、终态停止；启动一次恢复未完成记录及通知，无 Agent/CLI 协议或 migration 变化。 |
| 2026-10-15 | Review 修复：worker 故障恢复、同 action/当前 CLI 回执证明、同秒排序、终态通知事务与补偿、控制口断连结果未知。 |
| 2026-10-15 | 新增整栈重启、独立 worker 交接、持久幂等回执、实例与通道校验、owner 状态查询及终态通知。 |

### macOS 桌面环境凭据

环境模式的 supervisor 通过私有 IPC 将当前绑定凭据交给 restart worker。worker 将它放入新 launcher 的进程环境，重启回执继续只保存状态。
