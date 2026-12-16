# Task 创建后 Automation

当前可用 trigger：

```text
task.after_worktree_created
```

Automation 在团队 Repo 配置页面维护。每个步骤绑定一个团队脚本，并配置步骤 ID、名称、工作目录、blocking 和超时。

## 创建与执行

创建任务时，Platform：

1. 收集任务关联的全部 Repo。
2. 读取这些 Repo 的团队 Script/Automation 关联配置。
3. 展开 Script 和 Automation Step 引用的全部团队脚本正文。
4. 将配置和正文发送给 Agent 固化为任务快照。

Agent 只从以下目录解析 Automation：

```text
~/.weacon/tasks/<task-id>/scripts/snapshots/<repo>/.weacon/automations.json
```

步骤脚本来自同一任务快照的 `.weacon/hooks/`。步骤 `cwd` 相对于任务的 Repo worktree，因此脚本可以操作实际代码，但不能用仓库内 `.weacon` 替换自身定义。

仓库中的 `.weacon/automations.json` 和 `.weacon/hooks/` 不会被扫描或执行。

## 生命周期

- 所有 worktree 创建完成后解析快照。
- blocking 步骤优先顺序执行；失败会使任务 setup 失败。
- non-blocking 步骤随后顺序执行；失败记录 warning，但不阻止任务进入可对话状态。
- 任务右栏支持 List、Scan、Retry、Cancel；这些操作始终重新读取任务快照，不读取团队当前配置或用户仓库。
- 每个步骤的 metadata、stdout、stderr 保存在 `executions/automations/<run-id>/`。

既有任务没有任务快照时视为没有 Script/Automation，不回退用户仓库配置。
