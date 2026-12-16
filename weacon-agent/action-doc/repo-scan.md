# `repo-scan`

## 功能与契约

扫描 DevBox 指定目录的直接子目录，返回其中以该子目录自身为 Git top-level 的非 bare 仓库。payload 为
`{ path:string }`；path 支持绝对路径、`~` 和 `~/...`。不递归扫描更深层目录。

返回 `repositories`，每项包含 `name`、canonical `path`、`remoteUrl`、`defaultBranch`、`available`，
以及不可关联时的 `unavailableReason`。已由 Weacon 管理的仓库、或名称与 managed repo 冲突的仓库仍会
展示，但 `available=false`。

Git 探测异步限并发执行，并设 6 秒总预算（短于 Platform 默认 action 超时，传输默认值见 [ACTION.md](../../ACTION.md)）；超时会整体失败并提示
缩小扫描目录，不返回可能被误认为完整结果的部分列表。

## 执行记录、通知与安全

这是只读即时查询，不接入执行记录和通知。扫描只接受目录路径，Git 探测通过参数数组执行，不经过 shell。
返回结果会暴露 owner 所选目录的一级路径与 Git 元数据，沿用 Platform 的 DevBox 使用权限校验。

## 上下游依赖

- 上游：Platform Add repo 弹窗的“从目录导入”模式。
- 实现：`weacon-agent/src/repositories/registry.ts`、`actions/index.ts`。
- 下游：Platform 默认选中可用仓库，并逐个调用现有 `repo-link` 完成批量关联。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-10-29 | Platform 直连默认接收超时调整为 20 秒，超时说明引用共享传输约定；Agent 的 6 秒扫描预算不变。 |
| 2026-09-18 | 新增一级子目录 Git 仓库发现，支持 `~/...` 与可关联状态识别。 |
