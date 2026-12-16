---
name: weacon-cli
description: 在 Codex 中使用已选的 Weacon Chat 或 Agent 引用。
---

# Weacon CLI

通过 `weacon-agent` 处理用户请求的 Weacon 对话和 Agent 操作。按下方规则读取对应的官方能力文档。

<!-- routes:start -->
<!-- routes:end -->

- 插入的引用提供精确目标。按当前消息的正文决定要执行的操作，只有引用时先询问用户。
- 对话引用使用 `chatUrl`。用户在本条消息通过 Weacon `@Agent` 引用明确委托工作时，先读 `references/weacon-chat.md` 的「通过 @Agent 派发」，调用 `dispatch_mentioned_agent` 并保留回执 ID。把用户原文交付给目标 Agent。
- 已提供且可读取的 `<weacon-chat-session>` 或 `<weacon-user-sessions>` 用于直接读取；仅在明确要求刷新或实际确认不可读时重新下载。
- 定时、通知和其他工作流使用单独安装的完整 Weacon CLI Skill。
