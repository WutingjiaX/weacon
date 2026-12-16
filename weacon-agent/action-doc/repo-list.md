# `repo-list`

## 功能与契约

列出 clone 到 `~/.weacon/repos` 和登记在 `~/.weacon/repositories.json` 的关联仓库。无 payload；返回：

```ts
{
  repos: string[];
  repoDetails: Array<{
    name: string;
    source: "cloned" | "linked";
    path: string;
    remoteUrl: string | null;
    defaultBranch: string | null;
    status: "ready" | "missing" | "invalid";
    error?: string;
  }>;
  busyRepos: string[];
}
```

`repos` 保留给旧调用方；`repoDetails` 实时补充来源、路径、remote、基准分支和健康状态。关联路径
消失或被替换时仍返回该项，并标记 `missing`/`invalid`，避免静默丢失。`busyRepos` 返回持有活动
跨进程锁的仓库名。三者按名称排序。

基准分支优先读取 `refs/remotes/origin/HEAD` 并去除 `origin/`，缺失时回退当前 symbolic `HEAD`；都无法识别时返回 `null`，不猜测 `main`/`master`。因此无需仓库 DB，旧仓库也会在每次查询时得到实时结果。读取活动锁时会自动回收 agent/git pid 均消失的陈旧锁和临时目录。

这是只读轮询状态，不接入执行记录和通知；本地 audit log 仍统一记录。

## 上下游依赖

- 上游：platform 仓库页轮询、任务创建时的仓库与默认分支选择。
- 实现：`weacon-agent/src/actions/index.ts`、`repo-runtime.ts`、`identity.ts`，并调用本地 Git symbolic-ref。
- 下游：platform 以 `busyRepos` 禁用 Add/Update/Delete，以 `repoDetails.defaultBranch` 提供任务基线；`repo-clone`/`repo-delete` 维护同一仓库目录和锁。
- Codex 插件 Agent 派发按 `repoDetails.remoteUrl` 的 Git 主机和仓库路径验证候选机，使用模板中的基线分支与目标目录。探测沿用只读状态查询。
- 团队 Agent 新建工作区时，Platform 可在管理员为该配置授权的私有 DevBox 上校验仓库。派发接口不返回整机仓库清单，绑定指定 Task 时跳过查询。

CLI `task create` 指定仓库时，Platform 在 DevBox 权限校验后只发一次 `repo-list`，
按输入顺序匹配已登记且 ready 的仓库，使用 `remoteUrl` 或本地路径匹配团队配置。
缺少详情或任意仓库不可用时拒绝创建。空仓库跳过探测。仍为即时只读调用，不派生执行记录和通知。

Orchestrator 新工作区在预览和提交工单时按模板匹配候选设备，机主同意后仅在锁定设备复核。只读探测不落执行记录或通知，不对调用方返回仓库清单。
候选机可来自该团队 Agent 的新建工作区专属授权。指定 Task 的授权不能用于选机或仓库查询。

## Weacon Mac 工作区门户

Mac 门户通过现有 Platform action 路由读取当前设备仓库，沿用默认分支和 busy 状态，只在本机就绪清单中选择。现有 payload、回执、执行记录与通知规则不变。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-15 | Mac 门户复用平台任务创建流程，无协议变更。 |
| 2026-12-15 | Orchestrator 按团队 Agent 的专属授权核验新工作区候选机的仓库。 |
| 2026-12-15 | Orchestrator 预览执行机器并在机主审批前核验模板。 |
| 2026-12-15 | 团队 Agent 的私有候选机沿用现有模板匹配与只读查询。 |
| 2026-12-14 | Orchestrator 复用明确指定的已有 Task 时跳过选机与模板匹配，不下发仓库查询。 |
| 2026-12-14 | CLI 建 Task 前按目标机器的登记信息核验仓库并匹配配置。 |
| 2026-12-14 | Orchestrator 指定新工作区机器时，仅对审批选定的 DevBox 使用既有 remote 核验，失败不换机。 |
| 2026-12-10 | Codex 插件 Agent 派发使用仓库 remote 核验目标机。 |
| 2026-07-13 | 新增 `~/.weacon/repos` 仓库列表。 |
| 2026-07-16 | 返回活动锁并回收陈旧锁，配合 clone/delete 并发控制。 |
| 2026-07-16 | 新增 `repoDetails.defaultBranch` 实时识别，不再由平台写死 `master`。 |
| 2026-07-24 | 合并 linked repo registry，返回来源、路径、remote 和失效状态。 |
