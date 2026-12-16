# `port-discovered`

## 功能与契约

这是 weacon-agent 自主产生的端口发现事件，不是 platform 下发的 `/action`。

agent 的单例 PortInventory 每 5 秒扫描一次 TCP LISTEN socket，并把同一份完整内存
快照提供给 Port Tab、任务脚本端口归属和本事件检测器。检测器只消费其中的非回环
端口，并将已确认的旧端口快照持久化到 `~/.weacon/state/port-monitor.json`。首次运行
只建立基线；此后一个新端口连续两轮存在时，agent 发送：

```json
{
  "actionType": "port-discovered",
  "type": "detected",
  "notify": true,
  "payload": {
    "ports": [
      {
        "address": "0.0.0.0",
        "port": 5173,
        "pid": 12345,
        "process": "node"
      }
    ]
  }
}
```

同一轮确认的端口合并成一条 callback。callback 不带 `actionId`，因此不会进入执行
记录，但 `notify:true` 会为 DevBox owner 派生铃铛通知。callback 使用本地 outbox
持久化重试。

快照只保存 `address + port`，不落进程命令行。callback 仅携带用于识别端口的 PID 和
进程名，不上传完整命令行。扫描失败不会覆盖快照；Linux 上 `ss` 失败而只能退化到
可能不完整的 `lsof` 时同样不更新基线。损坏的快照会移动为
`port-monitor.json.corrupt-<timestamp>`，当前端口重新作为静默基线。端口关闭后从
快照移除，之后再次监听会再次通知。

## 安全与过滤

- 排除 `localhost`、`127.0.0.1` 和 `::1`。
- 接受通配地址和其他非回环地址。
- 排除 weacon-agent 自身监听进程。
- 快照目录权限为 `0700`，文件通过 `0600` 临时文件原子替换。

## 上下游依赖

- 上游：`weacon-agent/src/port-inventory.ts` 单例采集并发布完整快照；
  `src/port-monitor.ts` 订阅快照，底层扫描在 `actions/ports.ts`。
- 下游：platform `recordCallback` 派生通知；点击通知定位到对应 DevBox 的端口区域。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-07-24 | 新增持久端口基线、两轮确认和主动通知。 |
