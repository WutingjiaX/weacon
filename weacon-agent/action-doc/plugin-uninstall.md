# `plugin-uninstall`

## 功能与契约

开发机详情的 **Uninstall plugin** 在 **Install plugin** 右侧。开发机所有者确认后，Platform 复用
`dispatchAction` 发起异步卸载，现有 Weacon Plugin 列显示进度及逐 Provider 结果。
Agent 通过 `aiagent-capabilities.result.pluginUninstall:1` 声明支持。

卸载使用独立 Action。旧 Agent 会拒绝此类型，避免旧 `plugin-install` 忽略卸载标记后反向安装。
`plugin-reconcile` 继续用于父更新流程中的升级和验证。

- 无 payload。Platform 丢弃客户端附带的参数。目标固定为 Claude Code、Codex、TraeX 和 Pi。
- Platform 生成必填 `actionId`，允许 1–128 位字母、数字、下划线和短横线，保留名 `latest` 禁用。
- Agent 受理返回 `{ok:true,type,result:{accepted:true,actionId,status}}`。Platform 返回 HTTP 202。
  当前绑定下复用相同 `actionId` 查询原接收状态。若原操作是安装，Agent 拒绝复用该 ID。
- [plugin-status](./plugin-status.md) 返回最近一次回执。卸载为 `operation.actionType: 'plugin-uninstall'`；
  `operation.results` 逐 Provider 返回 `provider,providerHome,status,message?,cleanupPending?`。
  已清理及无安装记录都返回 `uninstalled`。任何清理失败或 `cleanupPending:true` 将整体标记 `failed`，保留各项结果，允许重试。

## 执行与权限

Platform 仅允许 DevBox owner 派发，正在更新或等待重启回执时返回 409。直连 `/action` 要求当前绑定
Bearer，反向通道使用已有绑定鉴权。Worker 继承常驻 Agent 的 Provider Home 环境，与网页安装范围一致，
可处理原生 CLI 已移除的安装。单独使用其他配置目录的用户可在对应环境用 `weacon-agent plugin uninstall --provider <provider>`。
Worker 使用固定 Node 参数，无调用方路径、命令或包地址。

卸载复用 `plugin-core` 的本机实现及机器级文件锁。远程操作只处理当前 Agent 与绑定匹配的清单。
先持久化撤销标记，再移除精确匹配的 Weacon Hook、MCP 或 Pi 扩展和未被修改的自有 Skill，并撤销终端接收登记。
原生会话文件、用户配置和常驻 Agent 分发的共享官方 Skill 保留。用户修改过的插件资源按本地卸载规则保留。
停用确认失败时保留撤销标记供重试。卸载与安装、reconcile 互斥，重启后未完成的回执按结果未知处理。

## 执行记录与通知

复用安装的本地持久回执、callback outbox 和恢复器。Agent 上报 `started` 与 `done` 或 `failed`，
事件 ID 按操作类型、绑定、actionId 与阶段稳定派生。终态更新执行记录索引，并通知设备所有者。
中断恢复以 `failed` 回调携带 `outcomeUnknown:true`，前端提示重新探测。检测接口自身无完成通知。

部署新版 Platform 后升级 `weacon-agent` 即可启用。旧 Agent 上的按钮禁用，既有安装流程兼容。
无需数据库迁移或升级 `weacon-cli`。回归覆盖网页确认、owner 鉴权、真实 worker 保留用户配置、绑定隔离、
重复卸载、部分清理和终态回调。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-10 | 增加确认后远程卸载，复用本地卸载实现、持久回执和终态通知。 |
