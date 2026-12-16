# `echo`

## 功能与契约

用于调试 Weacon action 转发和 JSON 序列化。payload 可为任意 JSON 对象，成功时将 payload 原样作为 result 返回。

这是调试用的纯即时反馈，不承载业务结论，因此不接入执行记录和通知。本地 action audit log 仍由 `/action` 框架统一记录。

## 上下游依赖

- 上游：开发调试或 `/action` 的直接调用方；当前无稳定业务 UI 依赖。
- 实现：`weacon-agent/src/actions/index.ts` 的 `runAction` 分发器，无外部系统依赖。
- 下游：只返回即时结果，不发送 callback，不依赖平台 outcome 或通知文案。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-07-09 | 新增内置 payload 回显 action。 |
