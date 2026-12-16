# task-chat-title-generate

## 功能

根据 Chat 的首条 User Query 生成一个简短名称。Platform 在主 turn 成功派发后静默调用；该 action 使用同一 DevBox 和指定 Provider，但不创建、恢复或修改业务 Chat 的原生 session。

个人 API Codex 会话的模型别名以 `weacon-api:` 开头，Platform 直接从首条 Query
生成有长度限制的名称，不调用本 action，避免向全局凭据对应的另一模型来源发送额外请求。
手动重命名与原有条件更新规则保持一致。

不能复用 `task-chat-send*`：这些 action 的职责是持久化业务对话、流式上报 Chat callback，并触发终态/待回答通知；命名请求必须完全脱离这些生命周期。

## Payload / Result

Payload：

```ts
{
  taskId: string;
  chatId: string;
  provider: 'claude-code' | 'codex' | 'traex' | 'pi';
  model?: string;
  modelProviderId?: string; // TraeX 模型目录中的供应商 ID
  text: string;
}
```

成功结果：`{ title: string }`。Platform 负责清洗、限制为 40 个 Unicode 字符，并用 generation action id 做条件更新。

## 执行形态与安全

- 同步短 action，Platform 超时 35 秒，Provider 子进程超时 30 秒。
- 首条 Query 最多向 Provider 传 4,000 个 Unicode 字符，并放在明确的数据边界中。
- Claude 使用 `--no-session-persistence`；Codex/TraeX 复用当前 Task 的认证 app-server，但创建 `ephemeral:true` 的独立 thread；Pi 使用无 session print 模式。
- Claude/Pi 原生禁用工具；Codex/TraeX 使用只读沙箱并注入禁止工具和读取 workspace 的 developer instruction；不接受附件、mention、Skill 或 MCP。
- model 有值时传给支持显式选择的 Provider。
- TraeX 复用托管轮次的模型供应商解析规则。Platform 传递派发时选择的
  `model/modelProviderId`，Agent 将解析后的配对用于临时 `thread/start` 和
  `turn/start`。已有请求可省略供应商 ID，由 Agent 查询模型目录解析。

## 执行记录与通知

Platform 以 `persist:false` 派发，因此不写 `action_dispatches`，Agent 本地仍保留普通 action audit。该 action 不发 callback，不进入 Chat SSE 消息历史，不生成 Weacon bell 或飞书通知。生成结果只用于更新 Chat 元数据；失败保留首条 Query 临时名称。

## 本地终端会话（2026-11-12）

本地会话可携带受控 `localSession:{locatorId,providerHomeKey,sessionId}`。无法证明与终端临时环境使用相同推理来源时，Agent 明确失败、保留现有首问临时标题；不使用 Agent 全局凭据替代，不 resume 用户 session。

本地登记和生命周期元数据走独立鉴权业务 API，不新增 Action trace 或 callback；原生正常完成可携带完成标识及最终回答，复用平台原有完成通知。通知发送失败由本地持久队列重投，本地卡片只提供查看入口，不开放续聊；已有 Action 的执行记录与通知语义保持不变。协议、升级顺序及来源边界见 [本地终端接入](../../docs/guidance/local-terminal-chats.md)。

## 临时对话（2026-11-20）

接受 Platform 可信 `temporaryChat:{generation:number,mainChatId?:string}`；分派层先校验当前 Task/Chat/Provider
及代次，随后直接返回 `{title:'临时对话'}`，不启动模型或创建任何第二份会话历史。
普通 Chat 命名行为、无 callback/执行记录/通知的约定保持。需新 Platform 与 Agent，CLI 无变化。

## Changelog

- 2026-12-15 同一托管 Task 的其他 Chat 沿用托管命名流程，桌面对话保留原生身份检查。详见[桌面对话的 Task 边界](../../ACTION.md#desktop-mounted-task)。

- 2026-12-11：TraeX 自动命名沿当前轮次的模型供应商路由，解析失败时保留首问临时名称。

- 2026-11-20：临时对话按当前代次返回固定标题，不启动命名 Provider。

- 2026-11-12：接入本地终端会话的私有 locator 与只读边界，复用原有核心链路。

- 2026-10-28：个人 API Codex 会话在 Platform 本地生成名称，不使用本 action 或全局来源。
- 2026-08-12：新增四 Provider 的静默、无持久化 Chat 命名能力。
