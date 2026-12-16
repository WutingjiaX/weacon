# `port-list`

## 功能与契约

扫描子机全部 TCP LISTEN socket，并追溯所属 PID、进程名、完整命令行和用户，供 platform 展示端口状态。无 payload；返回 `{ ports: [{ address, port, pid, process, command, user?, protected, protectionReason? }] }`，按端口、地址、PID 排序。

Linux 上以 `ss -H -ltn` 获取不受进程权限影响的完整 socket 列表，再用 `lsof -nP -iTCP -sTCP:LISTEN -F ...` 和 `ps -ww` 尽力补全 PID、用户与命令行；macOS 没有 `ss` 时回退到 `lsof`。跨用户进程信息不可见时仍返回端口，`pid` 为 `0`、进程字段为空，并标记为 `protected:true`，防止把未知监听项交给 `port-kill`。weacon-agent 与其 weacon-cli supervisor 同样标记为 `protected:true`。

这是平台 5 秒轮询的只读快照，不接入执行记录和通知，避免持续制造噪声。请求直接读取
agent 单例 PortInventory 的最后一份完整内存快照，不会为每个页面轮询重复执行
`ss/lsof/ps`；本地 audit log 仍由框架记录。`port-kill` 的安全复核仍强制实时扫描。

## 上下游依赖

- 上游：platform DevBox 端口模块的轮询与刷新。
- 实现：`weacon-agent/src/actions/ports.ts`，由 `src/actions/index.ts` 分发；依赖子机 `lsof`、`ps`。
- 下游：platform 将 bind address 与 DevBox IP 组合展示；`port-kill` 复用同一实时扫描和保护判断。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-07-17 | Linux 改用 `ss` 获取完整监听 socket，并以 `lsof` 尽力补充进程信息，修复普通用户看不到 nginx 等跨用户端口的问题。 |
| 2026-07-16 | 新增 TCP 监听扫描、进程追溯和 Weacon 管理进程保护。 |
