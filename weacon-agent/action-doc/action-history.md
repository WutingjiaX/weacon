# `action-history`

## 功能与契约

从 DevBox 本地当天的 `~/.weacon/agent-log/<YYYY-MM-DD>/actions.log` 读取一个 action 的完整
时间线。payload 为 `{ actionId: string }`，返回 `{ events }`；每个 event 包含
`id`、`type`、`payload`、`created_at`。

这是 Platform 内部只读 action，不开放给浏览器任意调用。Platform 通过正常的直连或
Local Device reverse bridge 下发，因此两种设备传输形态使用同一契约。

## 执行记录与持久化

`action-history` 自身不写 DevBox audit log，也不写 Platform
`weacon_action_dispatches` / `weacon_callbacks`。

开发机详情进入时加载最新 100 条记录，展开一条记录时读取其时间线。刷新按钮同时更新列表和已展开的时间线。列表按开发机索引选取 dispatch 候选，并合并相关历史 callback，排序以最新活动时间为准。查询依赖 Platform migration 076。

普通 action 的详细 request / response / callback timeline 只保存在 DevBox JSONL；
Platform RDS 的 `weacon_action_dispatches` 只保留每个 action 一行的生命周期索引。
DevBox 离线或旧 Agent 不支持本 action 时，Platform 可以只读回退到迁移前已有的
`weacon_callbacks`，但不再向该表写入普通 action progress。

滚动发布期间，Platform 对低于 `0.0.63` 的旧 Agent 继续保留 callback 明细；Agent
升级到支持本 action 的版本后自动切换为本地历史，不产生详情空窗。

本 action 不产生通知。

## 安全与保留期

- 读取前最多等待 2 秒刷新已排队日志，然后异步流式读取当天文件，分批让出事件循环；文件读取、解析与清理不再整文件同步执行。
- 旧日志中超过 256 Ki 字符的单行跳过，避免旧版无限制大结果导致读取期间内存和解析耗时失控。
- 本地日志按进程内顺序异步落盘，队列最多 2 MiB；过载/磁盘错误可缺少诊断事件，失败计数保存在进程内。请求/响应字段有遍历和总量预算，大型正文可能截断，查询类结果仅保留摘要。

- 只接受明确的 `actionId`，不会按任意文件路径读取。
- 日志文件仍保留 7 天，但 action-history 默认只读取当天文件；跨天后 Platform 仍可显示索引，详细时间线不可用。
- 日志中的敏感字段继续由现有 `logRequest` 脱敏规则处理。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-02 | 开发机详情的执行列表和时间线改为按需加载与手动刷新，列表使用单机索引和历史 callback 候选。 |
| 2026-10-28 | 改为异步流式读取，日志写入使用有界异步队列，读取前及退出时限时 flush；返回结构和当天读取范围保持兼容。 |
| 2026-07-28 | 新增 DevBox 本地 action 时间线读取，Platform 详细历史不再依赖 RDS callback 聚合。 |
| 2026-07-28 | 默认读取范围收窄为当天，避免同步扫描多日大日志阻塞 agent HTTP loop。 |
