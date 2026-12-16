# 任务受管脚本

任务脚本由团队级「脚本配置」和 Repo 关联关系管理，不从用户 Git 仓库读取。

## 配置与快照

1. 在平台「脚本配置」页面维护脚本名称、描述和正文。
2. 在「Repo 配置」中将团队脚本关联到 Repo，并配置展示 ID、工作目录、参数、环境变量和停止超时。
3. 创建任务时，Platform 展开任务全部 Repo 的 Script 与 Automation 依赖，把脚本正文和结构化配置发送给 Agent。
4. Agent 将内容固化到：

   ```text
   ~/.weacon/tasks/<task-id>/scripts/
   ├── snapshot.json
   └── snapshots/<repo>/.weacon/
       ├── script.json
       ├── automations.json
       ├── scripts/team-script-<id>.sh
       └── hooks/platform-<automation>-<step>.sh
   ```

任务创建后修改团队配置不会影响既有任务；需要新配置时应创建新任务。

仓库 worktree 内的 `.weacon/script.json` 和 `.weacon/scripts/` 不会被扫描或执行。

## 执行

任务右栏 Script 区按 Repo 展示快照中的关联脚本。点击启动时 Platform 只发送：

```text
taskId + repoName + scriptId
```

Agent 据此解析快照文件，不能接受任意命令或任意文件路径。脚本正文来自任务快照，进程工作目录 `cwd` 相对于：

```text
~/.weacon/tasks/<task-id>/worktree/<repo>/
```

默认 `cwd` 为 `.`，即 Repo 根目录。

Agent 注入以下运行时变量：

| 变量 | 含义 |
|---|---|
| `WEACON_TASK_ID` | 当前任务 ID |
| `WEACON_REPO_NAME` | 所属 Repo |
| `WEACON_REPO_ROOT` | Repo worktree 绝对路径 |
| `WEACON_WORKTREE_ROOT` | 任务 worktree 根目录 |
| `WEACON_SCRIPT_ID` | Script 展示 ID |
| `WEACON_SCRIPT_RUN_ID` | 本次运行 ID |
| `WEACON_SCRIPT_ROOT` | 当前 Repo 的脚本快照目录 |

脚本以独立进程组运行。Start、Stop、Restart 和日志均通过任务右栏操作；状态和运行记录保存在任务目录，Agent 重启后可重新认领仍存活的进程。
