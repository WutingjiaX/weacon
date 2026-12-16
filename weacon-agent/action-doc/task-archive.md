# `task-archive`

## 功能与契约

已有的 Task 归档 action，payload 为 `{taskId, expectedRepos?: [{name,targetPath}]}`。Platform 的持久归档任务先校验
所有权和活动对话、关闭 Task Shell，再调用此 action；成功后保存 commit 清单并更新归档状态。

Agent 先持久化 User 会话引用的 `task.archiving.json` 准备标记，暂停新的准备和发布，
并对所有已接受的引用身份持久写入单独 tombstone 后清理该 Task 消费的引用副本。
引用身份在排队及 Fork 的首次异步操作前登记，因此恢复新引用也不能让旧 IO 或旧 ID 复活。
每个消费 Chat 的 `.scope.json` 限定清理归属；需求分析 Task 共用的
feature worktree 不得清理其他 Task 的引用。持久 worktree locator 允许在 symlink 或
Task 目录丢失后继续回收，且清理不会重建已删除的 worktree。

仓库清单以持久 `worktree-repos.json` 为本地依据；Platform 通过 `expectedRepos` 传入
任务记录中的仓库名及规范化路径（未存路径时默认仓库名）。两者都存在时必须一致；本地清单
缺失的历史 Task 使用平台清单，`expectedRepos:[]` 明确表示无仓库，不能当作未传处理。
清单损坏、重复名称/路径或两端冲突时，在工作区删除前失败，不能覆盖损坏清单或跳过登记仓库。
清单外的普通文件、目录不执行 Git 命令，随工作区释放；普通文件和未提交内容不会自动备份。

首次归档先校验全部 repo 的路径边界、Git 根目录、managed repo 归属及 worktree 登记关系，
并读取有效 HEAD，原子保存 `archive-worktree-commits.json`，然后按
子目录到父目录的顺序执行 Git worktree remove，并删除工作区。保留 Task 的原生
Provider session 和归档快照，供历史查询与其他 Task 的 User 引用使用。

Git HEAD、仓库清单或路径预检失败时，只要尚未开始工作区释放且工作区仍存在，就移除
Task 级准备标记和预检 commit 快照，允许创建新引用；旧引用 tombstone 保留。
Agent 在预检期间重启时，启动回收器采用相同恢复规则，不永久禁用仍可使用的 Task。
在第一次 Git worktree remove 或目录删除前先持久切换到 `destructive`；此后失败不自动
恢复引用，以免读取已部分释放的工作区，只能继续归档重试。成功后写入永久 `task.deleted`。
仅当旧调用没有传入 `expectedRepos` 且本地没有 manifest 时，保留保守的目录探测：
排除受管 `.weacon-context/user-sessions`，保留隐藏仓库；普通目录导致的 Git 错误仍会报错，
不会通过吞错推断仓库不存在。新无仓库 Task 显式写 `repos:[]` manifest，旧调用也可正常归档。
预检和删除使用同一份解析结果；重试直接使用持久快照，并核对平台/本地清单。
空 commit 快照合法；无快照时仓库路径缺失失败，部分删除重试允许已释放路径缺失。

同步返回 `{ok:true,type:'task-archive',result:{commits}}`；每项 commit 为
`{name,targetPath,commit}`。worktree 已释放时复用持久快照并返回 `alreadyRemoved:true`。
同一 Task 且预期清单相同的并发请求共用正在执行的操作；不同清单的并发请求直接失败；部分清理失败可按原快照幂等重试。
失败返回 `{ok:false,type:'task-archive',error}`。没有预存 commit 且 worktree 已缺失时失败。

## 执行记录与通知

沿用现有 Platform 归档 job 的进度、成功/失败站内通知，不新增逐文件 callback 或额外通知。
Platform 在归档前将 User 引用标记为待清理，保留传输 ID，由持久 worker 回收源端 export
及目标端 upload 缓存；Agent 清理 tombstone 和未发布 staging 的回收器负责本机恢复。

## 安全、依赖与兼容

Task ID 和文件路径由 Agent 校验与推导；Platform 必须校验操作者与开发机权限。
归档释放工作区后不支持恢复，调用前沿用已有归档确认及活动对话检查。
实现位于 `weacon-agent/src/actions/task-archive.ts`（`tasks.ts` 保留导出），上游为
`platform/module/task-archive/runtime.ts`。User 引用部分依赖
[`chat-session-transfer`](./chat-session-transfer.md) 和消费端 Agent 的 `userSessionReferences:1` 能力。
新增字段与既有 commit 响应保持兼容。Agent 通过 `aiagent-capabilities.result.taskArchiveRepos:1`
声明清单协议支持；Platform 在清理 Shell/引用前探测，有能力才下发 `expectedRepos`。
旧 Agent 的有仓库 Task 继续使用旧 payload，无仓库 Task 明确提示升级；探测失败不执行清理。
Platform 校验返回快照的仓库名、路径、唯一性与 commit 格式，再更新归档状态。
先部署 Platform，再发布/更新 weacon-agent，无 schema 或 weacon-cli 代码变更。

## 与临时对话覆盖的互斥（2026-11-20）

reset-temporary 在初始准备及最终 ready 发布前同步校验归档活动状态、持久归档标记
和 worktree 存在性。归档在 reset 等待 setup/runtime 的窗口内释放工作区时，
reset 明确失败并保持封禁，不重建 worktree 或发布 ready。归档原本保留原生历史
的行为、commit 响应、执行记录及通知均保持；无新增 payload 或 callback。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-15 | 托管 Task 中的桌面对话只按终端占用规则影响归档，纯本地 Task 仍拒绝。详见[桌面对话的 Task 边界](../../ACTION.md#desktop-mounted-task)。 |
| 2026-12-11 | 桌面终端回执损坏时通过 Platform 核实待归档 Task 的占用，继续上报其他终端退出。 |
| 2026-11-20 | 临时对话覆盖检测归档状态与工作区释放，拒绝迟到 ready 发布。 |
| 2026-11-16 | 增加 expectedRepos 清单协议与能力协商，兼容无仓库和普通目录；严格预检 Git 归属、清单一致性及快照重试。 |
| 2026-10-27 | 区分预检与破坏阶段：预检失败/崩溃可恢复新引用，逐引用持久取消阻止旧 IO 复活；历史 Task 探测排除受管资料目录并保留真实隐藏仓库。 |
| 2026-10-27 | 补齐已有归档 action 文档，并将 Task 消费的 User 会话副本及迟到准备纳入归档清理。 |


## 本地终端 Task 边界（2026-11-13）

本地终端 Task 不进入托管归档队列，本 action 在两端拒绝该类型。隐藏记录由本地登记服务处理，不保存或释放用户工作目录。

登记协议与只读约束见[本地终端对话接入](../../docs/guidance/local-terminal-chats.md)。本次新增类型隔离，不改变既有托管 Task 的 payload/result/callback。

## 桌面终端占用（2026-12-10）

进入归档预检前与桌面启动共用 Task 锁。Agent 读取私有启动回执并核对存活进程和启动代次。
可读回执只参与所属 Task 的占用检查。存在无法读取或归属不明的回执时，Agent 使用当前
设备绑定通过本地对话 API 的 `workspace-idle` 操作核对目标 Task 的平台启动记录。
确认目标空闲后继续归档。目标仍被占用、未确认退出或平台无法完成核实时，返回现有格式的失败。
桌面 Provider Home 由用户管理，工作区回收不删除其中的原生历史。
Platform 在 Task 锁内检查 launch 回执中的终端退出时间。Agent 只在核对进程退出后回报，
一条损坏的回执保留待处理，其余回执继续上报。沿用原 action 的执行记录和失败反馈，无新增 callback 或通知。
先部署支持按 Task 核实占用的 Platform，再升级 Agent。旧版 Platform 无法确认损坏回执时继续阻止归档。
