# `task-create`

## 功能与契约

为 task 创建 `~/.weacon/tasks/<taskId>/`，包含：

- `worktree/<targetPath>`：基于 clone 或关联的 managed repo 创建 Git worktree；默认 targetPath 为 `./<repo>`。
- `sessions/`：预留 task 会话文件；Claude 默认不强制使用此隔离目录。
- `docs/`：task 文档目录。
- `executions/automations/<runId>/`：每个 automation step 的独立执行记录。

payload 为 `{ taskId, featureId?, repos: [{ name, branch, targetPath? }], managedConfigs?, retry? }`。`taskId` 和 repo name 必须防路径穿越；repos 可为空数组；非空时仓库必须已存在。`targetPath` 相对任务的 `worktree/`，默认 `./<repo>`，不允许绝对路径、空路径或 `..`，且各 repo 不得重复。非默认路径会额外建立 `worktree/<repo>` 兼容软链，供既有 chat、Git 和 automation 链路按 repo name 定位。所有 repo 共用同一个 `branchName`：它来自清洗后的 `featureId`；未传或清洗后为空时回退 `weacon/<taskId 前 8 位>`。清洗只保留 `[A-Za-z0-9._/-]`，去除非法开头/结尾和 `..`，最长 200，并通过 `git check-ref-format --branch` 校验。

无仓库 Task 也原子写入 `worktree-repos.json` 的 `{version:1,repos:[]}`，避免用户后续创建
普通目录后被历史仓库探测误认；多仓库仍在每次创建成功后记录已物化清单，不提前覆盖重试清单。

`retry:true` 用于原 task 的失败恢复：仅复用 manifest 中已记录、目标路径仍存在且分支与该 task 预期分支一致的 worktree，然后继续创建缺失项；来源不明的目录或分支不匹配时 fail-closed，绝不删除或覆盖磁盘内容。重试优先沿用首次创建固化的 managed config snapshot；若首次在 snapshot 落盘前失败，则使用 Platform 从原始 dispatch 恢复的 `managedConfigs` 补建 snapshot。

`managedConfigs` 是 Platform 为团队仓库物化的配置，每个 repo 最多一项，包含等价于
`.weacon/script.json`、`.weacon/automations.json` 的结构和受限脚本文件。Agent 将它们固化到
任务级 `scripts/snapshots/<repo>/.weacon/`，不会写入 worktree。单文件不超过 1 MB、单 repo
合计不超过 5 MB；Script 配置继续复用既有 parser 校验。只要下发了该字段（包括空数组），
该任务的 Script 与 Automation 后续 list/scan/retry/run 都只读取快照，不会读取仓库配置。
未传该字段时 Agent 按空数组处理并生成空快照。

通过 payload 的名称、分支和路径校验后立即返回 `{ started: true, taskId, branchName }`。仓库是否
存在、linked repo 身份和 Git 健康检查均在 ACK 后执行，只批量解析本次选中的 repo；失败通过
`failed` callback 收敛，避免 repo 数量或慢 Git 命令占用 Platform 的接收窗口（传输默认值及显式覆盖规则见 [ACTION.md](../../ACTION.md)）。后台执行前，
有 `origin` 的仓库以
强制 refspec fetch 指定分支到 `refs/remotes/origin/<branch>`，并只以该次 fetch 后的远端跟踪
ref 作为基线；不会回退到可能落后的本地同名分支。fetch 失败或远端分支不存在时任务创建失败。
没有 `origin` 的关联仓库只解析本地 ref。全部基线解析成功后才创建 task 骨架。目标 worktree
或目标任务分支已存在时均失败，不复用既有分支，保证成功创建的任务分支必然直接来自本次
解析的 base。拉取远端分支和创建 worktree 均超时 5 分钟，maxBuffer 4 MiB，并复用
repo-clone 的 HOME/SSH 环境规则。

`task-create` 与 `task-add-repo` 按 Git 共享目录排队刷新远端基线。建任务请求仍立即获得接收回执，
不同仓库的拉取可并行。其他 Git 进程若在拉取期间改写目标 ref，Agent 会在本次 5 分钟拉取预算内
重试一次该 ref 的 `is at ... but expected ...` 冲突，最终按原 callback 报告成功或失败。

worktree 创建后读取任务 `scripts/snapshots/<repo>/.weacon/automations.json`。只选择
`trigger: "task.after_worktree_created"` 的 automation，并按任务 repo 顺序、配置内
automation/step 顺序合并执行。仓库 worktree 内的 `.weacon` 不参与解析。

运行中的 automation 可通过 `task-automation-cancel` 取消。Agent 会终止当前
step 的整个进程组、停止后续 step，并回调 `cancelled`；Task 和已经创建的
worktree 会保留。

```json
{
  "version": 1,
  "automations": [
    {
      "id": "workspace-setup",
      "trigger": "task.after_worktree_created",
      "steps": [
        {
          "id": "install",
          "name": "安装依赖",
          "run": "corepack pnpm install --frozen-lockfile",
          "cwd": ".",
          "blocking": true,
          "timeoutSeconds": 600
        }
      ]
    }
  ]
}
```

`blocking:true` 的失败会使 task setup 失败并阻止 chat 首轮启动；`blocking:false` 的失败只产生 warning。配置缺失表示该 repo 无自动化；配置存在但 JSON/schema 非法时 fail-closed，worktree 保留但 setup 失败。命令使用 `/bin/bash -lc`、最小环境变量和独立 process group；`timeoutSeconds` 默认 300，允许 1～7200 秒（单步最长 2 小时），超时会终止整个进程组。

仓库维护者编写和接入初始化脚本时，参见[《编写 Task Setup Trigger Hook》](../../docs/guidance/task-setup-trigger-hooks.md)。

## Callback、执行记录与通知

- `started`：`{ taskId, featureId?, branchName, repos:[name...] }`。
- `progress`：每个 repo 成功后回传 `{ repo, dest, base, done, total, ... }`。
- `worktree-done`：worktree 已可用，setup 即将开始；此后允许创建空 chat。
- `setup-started` / `setup-step-started` / `setup-step-finished`：初始化进度与步骤结果。
- `setup-step-output`：步骤执行期间按批次上报 stdout/stderr，携带稳定的 `executionKey` 与递增 `seq`，供 Platform 展示实时日志。
- `done`：worktree 和所有 blocking setup 成功；可带非阻塞步骤的 warning。
- `failed`：worktree 创建失败，或至少一个 blocking setup 失败；payload 含 `{ ok:false, error }`。
  Automation 步骤失败时还包含向前兼容的结构化
  `failedAutomation: { repoName, automationId, stepId, stepName, error }`，`error` 文本也会带上
  repo / automation / step 定位信息，便于旧 Platform 和日志直接暴露具体失败脚本。

这是异步自报 action，进入执行记录。Platform 对 `done` 静默，`failed` 和 `cancelled` 沿用铃铛通知。
当 task 来源于 Bot 进群绑定时，Platform 用同一组 callback 持续更新一张初始化卡片。
个人 User Bot 通过自己的飞书应用将新卡片私发给 Bot 所有者，展示来源群名和群 ID。
配置选择、进度、失败重试及完成欢迎语和按钮都留在同一张私聊卡片上，私发失败不转发到群。
原群 ID 仍用于需求和 Task 绑定，卡片操作按实际投递的会话和消息 ID 校验。
Team Bot 普通群仍在群内发卡，话题群和群模式未知时私发给所有者。历史卡片沿用入队时的收件人。
`started/progress` 展示 Repo Worktree 创建进度，`worktree-done` 切换到 Script Automation，
`setup-step-*` 更新当前脚本步骤，`done` 收敛为 `Worktree Ready`，失败或取消则展示失败态。
该卡片是 Platform 侧 callback 消费者，不改变本 action 的 payload/callback 契约。
Bot 默认 DevBox、AI Agent 或仓库模板缺失时，Platform 在同一张卡片中显示缺失字段的下拉框，
仅 Owner 确认后才创建需求/Task 并派发。个人 Bot 所选 DevBox 与 AI Agent 仅用于当前群，
不修改 Bot 默认配置；后续群聊与重试沿用该群的选择。团队 Bot 保持共享池轮询分配。
本群运行环境选择依赖 additive migration 065，先迁移再切换网关入站与 Outbox 消费者；
旧 Platform 不会读取所选运行环境，切换后再启用新卡片。Agent/CLI 无需升级，action 协议不变。
失败后仅 Bot owner 可在原卡片重新初始化：worktree 失败使用同一 Task、原始 repo/config 快照和
`retry:true`；worktree 就绪后的脚本失败改用 `task-automation-retry`，不重新创建或删除 worktree。
Platform 在派发前持久化 action ID 和请求，并在修改任务状态与卡片时校验当前 action，
旧轮次回调不能覆盖新轮次。504 和已有 dispatching/unknown 记录等待 callback，不自动重复派发。
此消费流程依赖 Platform migration 059；发布需先应用 additive migration，并按网关 handoff
流程切换入站与 Outbox 消费者后再启用新卡片。无需 Agent/CLI 升级。
读取群信息失败时，Platform 将可重试失败卡片安全地发送给 Bot owner；重试先恢复群信息，
随后继续模板选择/初始化，保留同一张私聊卡片，不猜测群模式。
初始化卡片每次更新递增持久 revision，确认/刷新/重试按钮携带该 revision；新一轮点击不会
命中 SDK 的旧按钮去重缓存，服务端仍拒绝旧 revision。平台页面发起的群 Task 重试也先在
同一事务内保存完整 action 请求、预留群初始化状态并排队，worktree 重试同时预留 Task 状态，
再由有租约的 worker 派发；已就绪任务的手动脚本重试保留原可用状态，直到 callback 收敛。进程在
派发前退出后可恢复原 action ID，且此平台 API 链路不依赖 Bot 已启用或其入站长连接在线。
除临时的 `setup-step-output` 外，其余阶段先进入 DevBox callback outbox，失败会指数退避并在 agent 重启后续传；platform 按 `eventId` 幂等入库。实时输出仍通过 Platform 内存展示；完整输出同时在 DevBox 按 run 持久化：

```text
~/.weacon/tasks/<taskId>/executions/automations/<runId>/
├── metadata.json
├── stdout.log
└── stderr.log
```

`metadata.json` 记录命令、cwd、repo、automation/step id、PID、PGID、开始/结束时间、退出状态和日志路径。运行开始即写入 `status: "running"`，结束、失败、超时或取消时原子更新，因此可在 Agent 或 Platform 重启后追溯。

## 上下游依赖

Codex 插件派发设置 `recoverable:true`。DevBox 在接收后保存 action ID 与关键 worktree/setup 阶段。
Platform 可使用已鉴权的 `{operation:'reconcile', taskId, originalActionId}` 查询回执。返回
`running`、`terminal`、`interrupted` 或 `unreceived`，并按接收情况附带已保存的阶段。
确认未接收时记录该 action ID 的封存状态，迟到的同 ID 请求会被拒绝。明确失败后的重试复用 Task ID，
使用新 action ID。对账复用现有阶段状态，独立对账请求不创建 Task 或完成通知。
可恢复创建的 callback 带 `taskCreateReceipt:true`。已核对的 worktree 或 setup 进度会忽略迟到的较早阶段。

Codex Weacon CLI 插件派发配置为新建工作区时，复用现有 `repos` 和 `managedConfigs`，由 Platform 固定任务及 action ID。
绑定模式在已有 Task 中创建 Chat，沿用该 Task 的 worktree 和 setup 状态。
Weacon 网页 `@Agent` 与插件共用工作区派发。新建模式派发原有 `task-create`，就绪后创建独立 Chat 并保存网页来源调用边。
`worktree-done` 允许创建空 Agent Chat，阻塞 setup 成功后才加入首轮消息队列。回调唤醒和后台扫描共同恢复派发，
已有 worktree 和 setup 重试继续使用原 Task。沿用现有执行记录和终态通知。
网页派发在下发前复核来源 Chat 和共享续聊权限。明确未下发时，Platform 在同一事务中将派发和预留 Task 标为失败，
原因显示在网页派发记录和 Task 状态中。重试原派发会再核验来源权限。若创建请求可能已下发，则先按原 action ID 对账。
前置校验失败时不会生成 DevBox 执行记录或通知，因为从未下发 action。

Platform 迁移 086 为团队 Agent 保存设备所有者授予的派发权限。网页与 CLI 发起人仍须是该团队的管理员或成员。
新建工作区时，候选机须已共享给该团队，或由机主以团队管理员身份授权给该 Agent。Platform 在预留 Task、
下发、重试及首轮发送时复核配置、设备归属与团队权限。绑定工作区的授权只适用于指定 Task，不下发创建请求。
旧共享记录不自动转为单独授权。先迁移、更新 Platform，再配置私有设备。原 action 回执、执行记录和通知不变。

- 上游：platform 任务创建流程，仓库和默认分支通常来自 `repo-list`。
- 实现：`weacon-agent/src/actions/tasks.ts`，由 `src/actions/index.ts` 分发；依赖 `identity.ts`、`callback.ts`、本地 Git/SSH。
- 下游：为 `task-chat-send`、`task-chat-send-codex` 和 `task-list` 提供 task/worktree 目录。
- 横切：platform callback registry、action trace、notifications 与 `composeNotificationTitle`。

### CLI 建 Task 和派单关联需求

`weacon-agent task create` 经本机 broker 调用 `/api/agents/workspace`。Platform 验证操作者、目标 DevBox
和团队写权限。有仓库时通过 `repo-list` 取真实 remote 并物化配置。需求 ID 或 Meego 来源由 Platform
校验。新版 CLI 按 URL 和手填字段创建或复用需求，不依赖 Meego API。需求关联、Task 和 CLI 请求回执同事务提交，事务外与网页共用 `dispatchWorktreeCreation`。
同一账号和 requestId 重试只读原记录，输入不同报冲突。明确拒绝标记失败，504 等待原 callback。
`requirementId` 只保存在平台 Task 上。`featureId` 仍只用于新分支命名。

`orchestrator dispatch-agent --requirement-id` 将需求 ID 纳入审批、输入摘要和授权快照。新建工作区
只使用同团队仓库模板。固定工作区只有已经关联同一需求时才能使用，不能自动换绑。
审批、派发及首轮发送前复核需求、成员与绑定，失效时终止。没有指定需求时沿用原行为。
指定已有工作区时，`dispatch-agent --task` 或 `--from-request` 须附原需求 ID。
Platform 将本次工作区保存到审批和派发授权快照，复用 `bound_task_id`，不改 Agent 配置。
执行 DevBox 机主通过后在已有 Task 中只创建独立 Agent Chat，复核授权和就绪状态，不执行 `task-create`、
初始化、对账或选机。失败不改派，不产生建 Task 的执行记录或通知，首轮沿用原聊天协议。
先应用迁移至 085，切换 Platform 全部队列消费者到协议 12，再升级调用机常驻 Agent。
回退到协议 11 前须处理完已锁定机主的在途审批和派单，回退到协议 10 前还须处理指定已有 Task 的在途审批和派单，更早版本还需处理带需求的审批和派单。复用原 action 参数、执行记录、回调和通知策略。

Orchestrator 在提交审批前确定目标 DevBox 和机主。预览无建 Task 副作用。机主同意后仅在该机执行创建，设备换绑、机主或授权变化时停止。Task 与 Agent Chat 仍沿用原派发账号。未下发时无 action 执行记录和通知。

团队 Agent 派单也可使用迁移 086 的专属授权，无需整机共享。Platform 将授权方式随设备、机主和配置版本锁定。
预留、下发及首轮前复核原授权，历史共享工单仍校验团队共享。专属授权的固定工作区只允许指定 Task，
新建工作区授权只允许复用该 Agent 创建且满足原有归属及需求校验的 Task。复用均需重新审批，不触发建 Task。
所有 Platform 队列消费者须升级到协议 14，回退前先处理完使用专属授权的在途审批和派单。
无需新增迁移或升级 Agent、CLI，沿用现有回执、执行记录与通知。

## Weacon Mac 工作区门户

Mac 门户通过既有 `POST /api/tasks` 创建当前设备的个人 Task，支持空工作区和有序多仓库。初始化状态由平台回调收敛，504 不重发。终端对话单独走 Plugin 登记。现有 payload、回执、执行记录与通知规则不变。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-16 | 任务自动化在登录 Shell 标准输出中通过随机 NUL 分隔符提取环境，兼容关闭额外文件描述符的 macOS Shell。执行记录与通知保持原逻辑。 |
| 2026-12-15 | 已有桌面对话的托管 Task 保留原创建和重试规则。详见[桌面对话的 Task 边界](../../ACTION.md#desktop-mounted-task)。 |
| 2026-12-15 | Mac 门户复用平台任务创建流程，无协议变更。 |
| 2026-12-15 | Orchestrator 可在机主批准后使用团队 Agent 专属授权创建工作区，派发前复核授权。 |
| 2026-12-15 | Platform 将个人 User Bot 新建的入群初始化卡片私发给 Bot 所有者。无需新迁移或 Agent 升级，执行记录和站内通知不变。 |
| 2026-12-15 | Orchestrator 仅向机主批准的 DevBox 创建工作区，保留原 action 和通知协议。 |
| 2026-12-15 | 团队 Agent 支持按单个配置授权私有开发机。网页和 CLI 在派发前失去授权时同步结束预留任务。 |
| 2026-12-14 | Orchestrator 复用已有 Task 时不执行新建或初始化，不切换到新工作区。 |
| 2026-12-14 | CLI 通过 Meego URL 建 Task 时，平台用独立需求字段直接录入，复用原 action、回调和通知。 |
| 2026-12-14 | CLI 复用工作区创建。Platform 在派单审批和新建 Task 时校验并保存需求关联，action payload 不变。 |
| 2026-12-14 | Orchestrator 定向派单通过 Owner 审批后仅向选定机器创建新工作区，绑定工作区跳过创建。原回执、执行记录和通知不变。 |
| 2026-12-11 | 共享 Git 目录的远端基线拉取串行执行，另有 Git 进程并发更新目标 ref 时可重试一次。 |
| 2026-12-10 | 网页 Agent 派发的前置校验失败同步结束预留 Task，可能已下发的请求继续对账。 |
| 2026-12-10 | 新增可恢复创建和原 action 回执对账，支持安全处理缺失回调及迟到请求。 |
| 2026-12-10 | Codex 插件 Agent 派发消费既有 worktree 与 setup 生命周期。 |
| 2026-11-16 | 无仓库 Task 持久化空仓库清单，普通目录不再触发归档的历史仓库探测；保留多仓库逐项恢复。 |
| 2026-10-30 | Platform 入群初始化补选本群 DevBox/AI Agent/模板；需 migration 065 与网关消费者切换，无 Agent/CLI 协议变化。 |
| 2026-10-29 | Platform 直连默认接收超时调整为 20 秒，接收窗口说明引用共享传输约定；Agent 仍立即 ACK 并在后台执行。 |
| 2026-10-22 | Platform 群初始化支持卡片选择模板、创建前失败恢复及同 Task 分阶段重试，按持久 action ID 隔离迟到回调；Agent 协议不变。 |
| 2026-08-25 | 大仓库拉取远端基线分支的超时由 120 秒提高到 5 分钟，覆盖 task-create 与 task-add-repo。 |
| 2026-08-19 | 大仓库创建 worktree 的超时由 120 秒提高到 5 分钟，覆盖 task-create 与 task-add-repo。 |
| 2026-08-21 | Platform 对用户 Bot 群聊建 Task 增加单卡片生命周期消费，从 Repo Worktree、Script Automation 持续更新到 Worktree Ready；action callback 契约不变。 |
| 2026-07-31 | Automation 阻塞步骤失败时在终态 callback 中暴露 repo、automation、step/脚本名称和具体错误，供通知直接定位失败脚本。 |
| 2026-07-31 | Script Tab retry 结束后按所有 automation step 的最新本地执行状态重新汇总 setup 终态；全部成功时回报 `done/succeeded`，由 Platform 将任务恢复为 ready 并解除阻塞对话门禁。 |
| 2026-07-28 | repo 存在性与 Git 健康检查移到 ACK 后，并只批量解析所选 repo，避免多仓或慢 Git 探测触发 8 秒接收超时。 |
| 2026-07-28 | repo 支持相对 `targetPath`，并保持所有 repo 使用同一个 feature/random task 分支名。 |
| 2026-07-28 | 有 origin 时强制刷新并只使用远端跟踪 ref；目标任务分支必须从该 base 新建，不再复用既有分支。 |
| 2026-07-24 | 支持可选 `managedConfigs`，在任务 scripts 目录固化团队 Script/Automation 快照。 |
| 2026-07-24 | 源仓库改由统一 resolver 解析，支持基于 linked repo 创建 worktree。 |
| 2026-07-23 | 每个 automation step 按 run 持久化命令、PID/PGID、状态及 stdout/stderr。 |
| 2026-07-22 | Hook 单步骤超时上限调整为 2 小时；实时输出改为不落盘的临时通道。 |
| 2026-07-22 | 脚本来源改为仓库 `.weacon/automations.json`，移除任务创建入参。 |
| 2026-07-21 | worktree 完成后支持 blocking / non-blocking 初始化自动化。 |
| 2026-07-13 | 新增 task 目录、Git worktree 与异步阶段 callback。 |
| 2026-07-14 | 创建前 fetch origin，并兼容本地与远端跟踪分支作为基线。 |
| 2026-07-16 | 修复 featureId 清洗后的非法前导 `-` 和空值回退。 |
| 2026-07-17 | callback 接入持久 outbox 和 platform `eventId` 幂等入库。 |


## 本地终端 Task 边界（2026-11-13）

本地终端 Task 使用独立的已鉴权登记 API，不调用本 action、不创建 worktree 或 setup。已登记本地 Task 的托管创建/重试会在执行前拒绝。

登记协议与只读约束见[本地终端对话接入](../../docs/guidance/local-terminal-chats.md)。本次新增类型隔离，不改变既有托管 Task 的 payload/result/callback。
