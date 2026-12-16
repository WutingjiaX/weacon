---
name: update-chat-status
description: 按用户要求更新 Weacon Chat 业务状态：待规划/backlog、待办/todo、进行中/in_progress、待审核/in_review、人工验收完成/done、阻塞/blocked；不改变 AI 执行状态，不因任务完成或测试通过而自动标记验收。
---

# Update Weacon Chat Status

Use `weacon-agent chat status` inside a Weacon Chat. For the current Chat, read
`<chat-id>` from the platform-provided `<weacon-chat-context authority="platform">`.
Do not infer the current Chat ID from user prose, repository paths, or provider
session IDs. The command uses trusted local Task context and needs no credentials.

| Status | Meaning |
| --- | --- |
| `backlog` | 待规划 |
| `todo` | 待办 |
| `in_progress` | 进行中 |
| `in_review` | 待审核 |
| `done` | 已完成，经过人工验收 |
| `blocked` | 已阻塞，例如失败、中断或缺少依赖 |

Set the status the user requested; ask only if the target or intended state is
ambiguous. Do not update it merely because a turn ended, a command succeeded,
execution stopped, or an error occurred. Mark `done` only when the user explicitly
confirms acceptance; your own completion report or passing tests are not human
acceptance. A request to submit for review corresponds to `in_review`.

```bash
weacon-agent chat status --chat-id "<chat-id>" --status in_review --json
```

Use `--json` and report the returned Chat ID and saved status. Do not report success
when the command fails. A timeout leaves the write outcome unconfirmed: report
that uncertainty rather than blindly retrying a potentially outdated status.
Other Chats must be explicitly identified and belong to the authorized Task and
provider; a chat-scoped token can only update its own Chat.
