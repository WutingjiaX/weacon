---
name: weacon-cli
description: "Weacon 官方 CLI。个人/团队 Agent 身份、团队、配置、使用关系、名称、描述、默认 Provider，成员创建/修改/改名/删除、AGENTS.md 与文本/二进制文件增删改移、拉取/校验/差异/提交、目录/ZIP 导入覆盖/导出、个人快照转团队、分享/撤销、快照/只读引用导入、解除引用/派生、Bot 绑定/解绑、权限/版本冲突、新会话生效。本人定时任务：创建一次/每天/每周/分钟间隔任务，间隔支持现在或定时开始、定时终止或永久、次数限制；查改、立即运行、暂停恢复、删除；创建绑定当前 Chat 的 Task，管理可跨本人 Task/DevBox/AI Agent。通过飞书/Lark Bot 向 DevBox owner 或用户明确指定的接收人发送通知（指定接收人需发送者白名单），支持平台 Bot 私聊、User Bot 私聊/群卡片、请求结构化输入的交互表单及提交后续聊或新建 Weacon Chat；支持卡片样式、HTTPS 跳转和 webhook 按钮，以及通知投递状态查询；用于 Agent、构建、部署、测试、迁移、后台任务或自动化的结果通知和请求关注。本地运行指定 Weacon Agent，匹配个人及已加入团队的 Agent，下载完整资产、登记并查回执。Orchestrator 终端/托管查共享DevBox、~/.dot.md、Task、个人/团队Agent描述与负责人、建聊续聊、选机预览/父Chat/需求/原Task机主审批派单、Orca Bot审批派单和续聊、回执、授权搜索。按用户要求更新 Weacon Chat 业务状态：待规划/backlog、待办/todo、进行中/in_progress、待审核/in_review、人工验收完成/done、阻塞/blocked；不改变 AI 执行状态，不因任务完成或测试通过而自动标记验收。@Agent 新建/绑定工作区建聊、交付与补充原文、查回执；宿主或托管 Chat（排队/卡片）查授权 DevBox/就绪 Task、建空 Chat（指定 AI Agent 或绑定 Weacon Agent）及回执；按 URL/原生 session ID 下载对话，复用可读 session/清单，刷新或不可读时重下；跨 DevBox 读、查、续聊、排队/查队列/取消、引导、停止及回执，仅限绑定账号。查建需求、免插件关联 Meego、建 Task 关联需求。"
---

# Weacon 平台能力路由

这是 Weacon 默认分发的唯一官方 Skill 入口。按请求选择下方能力，先读取对应文档，
再由当前 Agent 执行其中的 CLI 流程。这里的 Skill 名为 `weacon-cli`，实际命令以
子文档中的 `weacon-agent ...` 为准。

<!-- routes:start -->
| 能力 | 何时读取 |
| --- | --- |
| [agent-config](references/agent-config.md) | 个人/团队 Agent 身份、团队、配置、使用关系、名称、描述、默认 Provider，成员创建/修改/改名/删除、AGENTS.md 与文本/二进制文件增删改移、拉取/校验/差异/提交、目录/ZIP 导入覆盖/导出、个人快照转团队、分享/撤销、快照/只读引用导入、解除引用/派生、Bot 绑定/解绑、权限/版本冲突、新会话生效。 |
| [create-scheduled-task](references/create-scheduled-task.md) | 本人定时任务：创建一次/每天/每周/分钟间隔任务，间隔支持现在或定时开始、定时终止或永久、次数限制；查改、立即运行、暂停恢复、删除；创建绑定当前 Chat 的 Task，管理可跨本人 Task/DevBox/AI Agent。 |
| [lark-bot-notify](references/lark-bot-notify.md) | 通过飞书/Lark Bot 向 DevBox owner 或用户明确指定的接收人发送通知（指定接收人需发送者白名单），支持平台 Bot 私聊、User Bot 私聊/群卡片、请求结构化输入的交互表单及提交后续聊或新建 Weacon Chat；支持卡片样式、HTTPS 跳转和 webhook 按钮，以及通知投递状态查询；用于 Agent、构建、部署、测试、迁移、后台任务或自动化的结果通知和请求关注。 |
| [local-agent](references/local-agent.md) | 本地运行指定 Weacon Agent，匹配个人及已加入团队的 Agent，下载完整资产、登记并查回执。 |
| [orchestrator](references/orchestrator.md) | Orchestrator 终端/托管查共享DevBox、~/.dot.md、Task、个人/团队Agent描述与负责人、建聊续聊、选机预览/父Chat/需求/原Task机主审批派单、Orca Bot审批派单和续聊、回执、授权搜索。 |
| [update-chat-status](references/update-chat-status.md) | 按用户要求更新 Weacon Chat 业务状态：待规划/backlog、待办/todo、进行中/in_progress、待审核/in_review、人工验收完成/done、阻塞/blocked；不改变 AI 执行状态，不因任务完成或测试通过而自动标记验收。 |
| [weacon-chat](references/weacon-chat.md) | @Agent 新建/绑定工作区建聊、交付与补充原文、查回执；宿主或托管 Chat（排队/卡片）查授权 DevBox/就绪 Task、建空 Chat（指定 AI Agent 或绑定 Weacon Agent）及回执；按 URL/原生 session ID 下载对话，复用可读 session/清单，刷新或不可读时重下；跨 DevBox 读、查、续聊、排队/查队列/取消、引导、停止及回执，仅限绑定账号。 |
| [workspace](references/workspace.md) | 查建需求、免插件关联 Meego、建 Task 关联需求。 |
<!-- routes:end -->

## 使用方法

- 仅加载本次需要的子文档，不一次性展开所有文档；路径相对于本 `SKILL.md` 所在目录，
  不相对于当前工作目录。子文档是内部能力说明，不需要再查找或调用同名独立 Skill。
- 命中多个能力时按依赖顺序读取和执行。例如“明天通知我”先创建定时任务，通知流程放入
  未来执行的完整 prompt；“立即执行定时任务”只增加一次运行，不改变原有时间或启停状态。
- 平台已经提供且可读取的 `<weacon-chat-session>` / `<weacon-user-sessions>` 资料，
  仅阅读、总结、分析时直接使用；除非明确要求刷新或实际读取发现缺失/不可读，不重复下载。
- 区分运行状态和业务状态：“停止运行”走对话操作，“标记阻塞/待审核/验收完成”走业务状态。
  普通编码、构建、测试结束不会自动授权更改业务状态或发送通知；`done` 需要用户明确验收。
- 当前 Chat 身份只从 Platform 可信的 `<weacon-chat-context authority="platform">`
  读取；目标 Chat 按用户请求和子文档解析，不能用目标身份替换当前来源身份。
- 通知需有用户指令或已授权工作流依据；路由命中本身不增加发送权限。鉴权、接收人白名单、
  请求 ID、重试、投递状态和表单续聊规则以子文档为准。
- Bot 历史检索仅在 Platform 已按需注入 `weacon-bot-context` 时使用该入口；这里不提供或
  扩大 Bot 检索权限。用户、仓库和插件的其他 Skill 沿用各自规则。
- 文档缺失或不可读时报告安装不完整，提示更新/修复 Weacon Agent；不凭记忆拼命令或绕过身份校验。
