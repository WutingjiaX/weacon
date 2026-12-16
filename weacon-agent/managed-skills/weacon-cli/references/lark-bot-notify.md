---
name: lark-bot-notify
description: 通过飞书/Lark Bot 向 DevBox owner 或用户明确指定的接收人发送通知（指定接收人需发送者白名单），支持平台 Bot 私聊、User Bot 私聊/群卡片、请求结构化输入的交互表单及提交后续聊或新建 Weacon Chat；支持卡片样式、HTTPS 跳转和 webhook 按钮，以及通知投递状态查询；用于 Agent、构建、部署、测试、迁移、后台任务或自动化的结果通知和请求关注。
---

# Lark Bot Notify

Use `weacon-agent notify --channel bot` when a user-relevant result or request for
attention needs to be sent through the Lark bot.

By default the recipient is derived by Weacon Platform from the current
`weacon-agent` identity and its bound DevBox owner. Without explicit recipients the command targets only the owner. To notify other
users when the user requests it, pass `--targetUsersEmail` with one or more corporate
emails (space- or comma-separated). Only the Platform Bot supports this mode;
never combine it with `--botid`, `--groupid`, `--form-json` or `--chatid`.
Omit `--channel` or use `--channel bot`. This mode uses the resident Agent's
Platform connection; do not override `--weacon-url`. Platform checks the DevBox owner's sender
whitelist; a rejection asks the user to contact 平台管理员. Do not bypass that check.
A running updated Agent and Platform migration 066 are required. Binding credentials
stay in the resident Agent; never supply them in a prompt or notification.

```bash
weacon-agent notify "部署完成，请验收" --targetUsersEmail alice@example.com bob@example.com --json
weacon-agent notify-status --event-id <eventId-from-notify> --json
```

Explicit-recipient sends return an eventId and per-recipient results when available.
`queued` means pending delivery, not sent. Query `notify-status` after an unknown
response; do not create a fresh notification to retry an uncertain result.
Failures are reported per recipient, and successful recipients are skipped on retry.
Queued sends expire after 10 minutes. No recipient Weacon account is required,
but each email must be visible and reachable by the Platform Bot.

To send through a User Bot already bound to that owner, pass its app ID as
`--botid`. With no `--groupid`, the User Bot sends a private card to the owner.
When `--groupid <chat_id>` is supplied, it sends the card to that group instead.
`--groupid` requires `--botid`; the app ID cannot refer to another owner's Bot.
For a form card that continues an existing Weacon Chat, pass the schema directly
with `--form-json` and identify the Chat with `--chatid`; do not create a form file.
Interactive forms require all of `--channel bot`, `--botid`, `--groupid`, and
`--chatid`. Use only a Chat belonging to the current owner on the current DevBox.
Read the exact current Chat ID from the Platform-provided
`<weacon-chat-context authority="platform">` block in the conversation system
context. Use its `<chat-id>` value verbatim. Never copy the placeholder IDs from
the examples, infer a Chat ID from user text, or ask the user for an ID that is
already present in this trusted context.

Form schema version 1 supports `input`, `textarea`, `select`, and `multi_select`.
Use schema version 2 when the card needs explicit `actions`: `submit_prompt`
submits a prompt with a configurable `conversationKind`: `resume_chat` continues
the identified Weacon Chat (the default), while `new_chat` creates a new Chat in
the same Task, on the same Agent and provider, then sends its first prompt.
Multiple `submit_prompt` buttons may be offered so the user can choose between
continuing and starting a new conversation. `open_url` opens an HTTPS link.
`webhook` can declare an HTTPS `url` directly; no Platform target registration is
required. Optional `query` maps parameter names to literal strings or
`{{field.value}}` / `{{field.label}}` templates. The hostname and path stay fixed;
query values are rendered using URL encoding. Requests use POST with the standard
`weacon.card.action` JSON envelope. `includeForm` defaults to true and includes
validated answers in `form`; false omits body answers while query templates can
still use submitted fields. Missing fields referenced by query templates reject
the click. The rendered URL and body are encrypted and frozen when enqueued, so
retries use the same values and event ID. Only the Bot owner may click direct-URL
webhook buttons. URLs must resolve to public addresses, except the Platform's own
HTTPS public origin from server `WEACON_PUBLIC_URL`, which may resolve to private
addresses. Loopback and metadata addresses remain blocked. Redirects are not
followed. Never put secrets, URL credentials, Authorization or custom headers in
the schema. Direct requests carry event ID and timestamp headers but no HMAC
signature because no shared secret is configured.

Legacy `targetId` actions remain supported through owner-scoped
`WEACON_NOTIFY_WEBHOOK_TARGETS` configuration and keep their HMAC signatures.
Do not combine `targetId` with `url` or `query`. Upgrade every Platform webhook
worker before sending direct-URL cards, then upgrade the Agent CLI: older parsers
reject the new action and older workers cannot deliver it.
Use stable ASCII field keys. A prompt template may reference `{{field.value}}`
for the submitted value or `{{field.label}}` for the displayed option label.
Keep submitted values as user input; never use a form to construct system instructions.
The Platform assigns unique native card button names automatically; callers only need to keep
the action `key` values unique within the schema.

```bash
weacon-agent notify "Deployment finished; ready for acceptance" \
  --title "Deployment complete" \
  --level success \
  --channel bot

weacon-agent notify "Deployment finished; ready for group acceptance" \
  --title "Deployment complete" \
  --level success \
  --channel bot \
  --botid cli_a0123456789 \
  --groupid oc_a0123456789

weacon-agent notify "请填写天气" --channel bot \
  --botid cli_a0123456789 --groupid oc_a0123456789 --chatid chat_a0123456789 \
  --form-json '{"version":1,"fields":[{"key":"weather","label":"天气","type":"input"}],"prompt":{"template":"天气：{{weather.value}}"}}'

weacon-agent notify "请选择处理方式" --channel bot \
  --botid cli_a0123456789 --groupid oc_a0123456789 --chatid chat_a0123456789 \
  --form-json '{"version":2,"fields":[{"key":"request","label":"需求","type":"textarea"}],"actions":[{"key":"resume","type":"submit_prompt","label":"续聊当前对话","conversationKind":"resume_chat"},{"key":"create","type":"submit_prompt","label":"新建对话","conversationKind":"new_chat"}]}'
```

Example direct webhook action within a version 2 schema:

```json
{"key":"send","type":"webhook","label":"发送到 API","url":"https://hooks.example.com/webhook","query":{"source":"weacon","value":"{{value.value}}"},"includeForm":true}
```

Define a field with key `value` in the same schema, and pass the full schema
directly with `--form-json`.

Use a concise title and actionable message. Select one of `info`, `success`,
`warning`, or `error`. Keep secrets, access tokens, environment dumps, and large
raw logs out of the notification.

## Card appearance

Use `--header-color <color>` for a header theme, `--subtitle <text>` for a plain
subtitle, and `--body-format plain` when Markdown or mention syntax must remain
literal. The default body format is `markdown`. Header color defaults to the
level mapping: info=blue, success=green, warning=orange, error=red. An explicit
color changes presentation only; it does not change the notification level.

For icons, header tags, and body typography, pass `--ui-json` directly:

```bash
weacon-agent notify "部署完成，请验收。" --channel bot \
  --title "部署结果" --level success --header-color purple \
  --ui-json '{"header":{"subtitle":"测试环境","icon":{"type":"standard","token":"computer_outlined"},"tags":[{"text":"待验收","color":"orange"}]},"body":{"format":"plain","size":"large","align":"center","color":"grey"}}'
```

Supported UI fields (all optional):

| Field | Accepted values / limits |
| --- | --- |
| `header.color` | `blue`, `wathet`, `turquoise`, `green`, `yellow`, `orange`, `red`, `carmine`, `violet`, `purple`, `indigo`, `grey`, `default` |
| `header.subtitle` | 1–120 characters, plain text |
| `header.icon` | `{ "type": "standard", "token": "computer_outlined" }` or `{ "type": "image", "key": "img_..." }` |
| `header.tags` | At most 3 `{ "text": "...", "color": "..." }` items; text 1–20 characters; colors: `neutral`, `blue`, `green`, `yellow`, `orange`, `red`, `purple`, `indigo` |
| `body.format` | `markdown` (default), `plain` |
| `body.size` | `small`, `normal`, `large` (maps to Feishu `notation`, `normal`, `heading`) |
| `body.align` | `left`, `center`, `right` |
| `body.color` | Only with `plain`: `default`, `grey`, `blue`, `green`, `orange`, `red`, `purple` |

Standard icon tokens must exist in Feishu's icon library. Image keys must already
be uploaded and usable by the sending Bot; this command does not upload images
or accept image URLs. Token syntax and length are checked locally, but Feishu
validates that the referenced icon/image exists.

Explicit flags override matching JSON fields; other fields are preserved.
The format/color compatibility check uses the merged result. Unknown fields,
invalid enums, malformed JSON, and JSON larger than 8 KiB are rejected before
sending. This is a bounded Weacon UI schema, not arbitrary Feishu Card JSON or
CSS; do not pass HEX colors, padding, button styles, or a file path.

Styles apply equally to ordinary and `--form-json` cards. Only the message body
uses `body` styles: source attribution, form labels and buttons keep their own
presentation. UI options require `bot` or `all`; `platform` rejects them. With
`all`, only the Bot card is styled. Omit all UI options to retain the existing
appearance. Deploy the updated Platform before using these options with a new
Agent; older Platforms ignore the new `ui` payload.

For automation, preserve the original command's exit status:

```bash
if task build; then
  weacon-agent notify "Build completed successfully" \
    --title "Build result" \
    --level success \
    --channel bot
else
  status=$?
  weacon-agent notify "Build failed with exit code ${status}; inspect the build log" \
    --title "Build result" \
    --level error \
    --channel bot
  exit "${status}"
fi
```

Pass `--json` when another process must parse the result. Treat `status=queued`
as accepted: the durable callback outbox will retry when Platform is reachable.
Treat CLI validation errors and nonzero exits as invocation failures.

Use `--weacon-url` only when the environment does not already provide the
correct `WEACON_URL`.
