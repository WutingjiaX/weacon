# `file-search`

## 功能与契约

通用、只读的异步文件检索 action。用于文件资源树等不能受同步 action 超时限制、且需要把命中项祖先路径一起交给 UI 的场景。低延迟目录浏览与 `@文件` 补全继续使用同步 `file-list`。

payload：

```json
{
  "rootId": "weacon-home",
  "path": "tasks/<taskId>/worktree",
  "query": "TaskRightPanel",
  "kinds": ["file", "directory"],
  "includeHidden": true,
  "maxDepth": 50,
  "limit": 200,
  "exhaustive": true,
  "fuzzy": true,
  "matchPath": false,
  "exclude": [".git", "node_modules"],
  "cacheVersion": "workspace-revision"
}
```

- `query` 必填。
- 默认对名称进行大小写不敏感的模糊匹配（连续子串优先，然后按字符顺序匹配）；`fuzzy:false` 只匹配连续子串。`matchPath:true` 改为匹配相对本次搜索基准的完整路径，支持跨目录片段。
- `exclude` 为最多 50 个排除规则，支持 `*`、`**`、`?`；无斜杠名称匹配任意层级，有斜杠规则相对搜索基准。匹配目录时剪枝，不扫描其内容。不自动读取 `.gitignore`。Platform 默认排除 `.git` 和 `node_modules`，可在设置中清空或修改。
- `cacheVersion` 为调用方刷新标记；新标记绕过旧目录快照。普通目录浏览和聊天补全不使用此缓存。
- `cursor` 使用上页的 `nextCursor`。分页绑定查询、范围、匹配规则和快照，2 分钟后或缓存淘汰时明确报过期，调用方重新搜索；不会在翻页时偷偷换快照。
- `rootId`、`path`、`kinds`、`includeHidden`、`maxDepth`、`limit` 与 `file-list` 同义并复用同一校验；默认沿用有界扫描。
- `exhaustive:true` 完整扫描搜索基准及其子目录，取消 20,000 项扫描预算与深度上限；仍遵守排除规则、取消信号与软链边界，不跟随目录软链。只对异步 `file-search` 生效，不改变同步目录浏览或聊天补全的默认预算。Platform Worktree 搜索固定启用此模式，默认搜索范围为整个 worktree，包括根层文件与目录。
- action 快速返回 `{ started:true, query }`；扫描在后台执行。
- 成功 callback 为 `done`，payload 包含 `{root,path,entries,matched,total,nextCursor?,truncated,scanTruncated,searchVersion:2,exhaustive}`。`matched` 是当前页直接命中数，`total` 是本次已扫描范围的命中总数；`scanTruncated` 表示扫描条目/深度上限，`truncated` 也包含未取完分页。失败 callback 为 `failed`，payload 包含 `{error,cancelled?}`。
- 取消复用同一 action：`{rootId,path,cancelActionId}`，不要求 query，返回 `{cancelled:boolean}`。仅取消相同 rootId/path 下仍活跃的对应 action；原 action 以 `failed` + `cancelled:true` 终结。Platform 先验证 action 属于当前 Task/Agent，再使用原 request 的路径转发。取消调用本身是即时反馈，无通知价值。
- 命中 entry 保持 `file-list` 契约：`path` 是虚拟 root-relative 完整路径，`relativePath` 是相对本次搜索基准的展示路径，并额外带 `match:true`。
- Agent 为每个命中项补齐搜索基准到文件之间的祖先目录 entry，祖先带 `match:false`。调用方可直接按 `relativePath` 构建结果树，不接触宿主机绝对路径。

## 执行形态与资源限制

该 action 异步执行，通过 durable callback outbox 可靠投递终态。默认扫描最大深度 50、最多 20,000 个目录项；`exhaustive` 模式取消这两个预算。传输仍按页返回，每页最多 500 个命中项；Platform 每页请求 500 条并自动读取全部页，取齐后一次展示全部结果，不再提供“加载更多”或展示数量上限。后续页失败、扫描被截断或旧 Agent 无法证明扫描完整性时，不把部分结果当作完整结果返回。

目录快照缓存最多 8 份、固定 15 秒有效；分页快照最多 8 份，默认固定 2 分钟有效，完整扫描模式每次读取后续页续期 2 分钟，避免大量结果因自动翻页耗时而过期。只保存路径和元数据，不缓存文件内容。多个检索可以并行；扫描和结果处理检查 AbortSignal，调用方更换查询或退出时取消当前页 action 并停止后续翻页。Platform 超时按页计算，不以整个分页批次的总耗时截断结果。

Platform 支持高亮/筛选、匹配模式、路径匹配、目录范围、排除规则、祖先命中计数、键盘导航及定位回完整树。搜索目录展开加载的内容是浏览上下文，不计入匹配数。清空搜索恢复原普通树展开状态。新参数全部可选，旧调用方保持原默认行为；旧 Agent 仍可自动读齐未触及扫描预算的结果，触及预算则明确报错并提示更新，不将截断结果显示为完整搜索。

## 安全约束

- 只接受配置虚拟 root 内的 root-relative 路径。
- 复用 `file-list` 的 normalize、`realpath` 和软链边界校验，拒绝绝对路径、`..` 和越界软链。
- 不返回宿主机绝对路径，不读取文件内容，不跟随目录软链递归扫描。
- Platform task API 先验证用户、Task 与 Agent owner 关系，再将 task-relative 路径固定到 `tasks/<taskId>/worktree`。

## 执行记录与通知

终态结果有界地保存在对应 `action_dispatches.response_body`，供 owner-scoped 状态接口按 `actionId` 读取；详细 trace 仍只在 DevBox 本地 audit JSONL。该 action 是高频只读 UI 查询，从普通执行记录列表隐藏，`done/failed` 均不派生通知铃铛。

## 上下游依赖

- 上游：Platform task 文件资源树，也可由后续通用文件管理 UI 复用。
- 实现：`weacon-agent/src/actions/files.ts`，由 `src/actions/index.ts` 分发；核心扫描复用 `file-list`。
- Platform：`platform/app/api/tasks/[taskId]/files/route.ts` 发起与查询；`platform/module/agents/registry.ts` 提供 owner-scoped 终态读取。
- 下游：无，只读取文件元数据。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-10-22 | Worktree 搜索增加可选完整扫描模式，覆盖根层文件与全部子目录；前端自动取齐全部分页再展示，移除手动分页与展示上限，保留排除、取消、安全边界和有界传输。 |
| 2026-09-22 | 增加匹配/路径/排除选项、固定快照分页、短期缓存、按 action 取消与完整性统计；完善文件树交互。 |
| 2026-08-07 | Task 文件资源树检索同时匹配文件和目录，并通过 `match` 标记支持前端仅高亮真实命中项。 |
| 2026-08-07 | 新增通用异步文件检索，返回完整安全路径、展示相对路径和去重祖先目录；接入 Task 文件资源树。 |
