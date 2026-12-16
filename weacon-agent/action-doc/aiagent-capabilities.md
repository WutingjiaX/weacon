# `aiagent-capabilities`

本 action 不写 Platform dispatch 生命周期表，包括失败和超时；本地仅通过有界异步日志队列记录探测摘要，不复制完整能力清单。能力响应和协商协议保持不变。

## 功能与契约

在用户新建 task 对话前探测目标 DevBox 可运行哪些 AI agent。无 payload；返回：

```ts
{
  temporaryChat?: 1; // 支持临时完整对话作用域及幂等覆盖
  temporaryChatByChat?: 1; // 按 mainChatId 隔离的临时对话
  temporaryChatProviders?: ('claude-code' | 'codex' | 'traex' | 'pi' | 'dsh')[];
  agentChat?: 1; // 支持 Chat 级 Agent 资产、显式 @Agent 首轮和结果回填
  agentChatPreservesTaskOverlay?: 1; // Task 级运行包替换和清空会保留 Chat 快照
  agentAssets?: 1; // 支持任意目录和二进制文件的完整 Agent 运行包
  taskArchiveRepos?: 1; // 支持归档的 expectedRepos 清单协议及无仓库任务
  chatSessionGroups?: 1; // 支持 @ 主会话及全部平台 Subchat 的本地 session 索引
  antigravityChatReferences?: 1; // 生成并消费 Antigravity @Chat 的只读文本快照
  userSessionReferenceFork?: 1; // 支持 Platform fork 预登记引用集合及 Agent sealed receipt 冻结
  userSessionReferences?: 1; // 支持当前 Task 内的 User 历史会话资料引用及生命周期清理
  subchat?: 1; // Agent 支持通用 Subchat；旧版省略
  turnContext?: 1; // 支持普通 turn/resume 的本轮发起人系统上下文；旧版省略
  subchatResume?: 1; // 支持续聊工具及持久接收去重；旧版省略
  providers: {
    'claude-code': {
      available: boolean;
      messageAttribution?: 0 | 1; // 是否支持共享续聊的稳定原生消息归属
      version?: string;
      turnContext?: 0 | 1; // Claude CLI 原生系统提示参数是否可用
      composer: { fileMentions: boolean; slashCommands: boolean };
    };
    codex: {
      available: boolean;
      messageAttribution?: 0 | 1; // 是否支持共享续聊的稳定原生消息归属
      version?: string;
      turnContext?: 0 | 1; // app-server 为 1，exec fallback 为 0
      personalApi?: 0 | 1 | 2; // 0=不可用，1=旧平台推理代理，2=工作区配置直连 LiteLLM
      appServer: { available: boolean; protocol?: 'v2' };
      composer: {
        fileMentions: boolean;
        skillMentions: boolean;
        slashCommands: string[];
      };
    };
    traex: {
      available: boolean;
      messageAttribution?: 0 | 1; // 是否支持共享续聊的稳定原生消息归属
      version?: string;
      appServer: { available: boolean; protocol?: 'v2' };
      composer: {
        fileMentions: false;
        skillMentions: boolean;
        imageResources: false;
        slashCommands: string[];
      };
    };
    pi: {
      available: boolean;
      messageAttribution?: 0 | 1; // 是否支持共享续聊的稳定原生消息归属
      version?: string;
      composer: { fileMentions: false; skillMentions: boolean; imageResources: boolean; slashCommands: string[] };
    };
  };
}
```

agent 分别执行 `claude --version`、`codex --version`、`traex -h` 与
`pi --version`；TraeX 的 `--version` 仅用于尽力补充版本信息，不影响可用性结论。
TraeX 子进程 PATH 会稳定包含 `~/.local/bin`，不依赖常驻 daemon 启动后再由安装脚本修改的 shell rc。Codex 和
TraeX 分别探测自己的 `app-server --help`；TraeX 只有 app-server 可用时才开放当前
已接入的 Skill、model 和 stop Composer 能力，且 app-server 不可用时 Provider
整体标记为不可用。只有一个 provider 可用时平台直接
创建对应对话；多个可用时让用户选择。

这是新建对话前的只读即时探测，没有独立业务结论，不接入执行记录和通知；本地 audit log 仍统一记录。

Platform 仅在引用的主会话实际有 Subchat 时要求 `result.chatSessionGroups === 1`，
缺少标记时在传输前提示升级消费 Agent；普通单会话引用不受影响。

引用 Antigravity 历史时，Platform 要求来源和消费 DevBox 都声明 `antigravityChatReferences:1`。
同一台 DevBox 只探测一次。该标记描述快照协议支持，与消费设备是否安装 Antigravity CLI 无关。

## 上下游依赖

- 上游：platform 新建对话流程。
- 实现：`weacon-agent/src/actions/tasks.ts` 的 `aiagentCapabilities`，由 `src/actions/index.ts` 分发。
- 下游：依赖子机 PATH 中的 Claude Code/Codex/TraeX CLI；TraeX 额外识别标准用户级 `~/.local/bin`，结果决定调用相互独立的 chat action。

Platform 在非 Claude 主会话开启 Subchat 前检查 `result.subchat === 1`，按 Agent/版本短时缓存；
旧 Agent 不启用新增 Provider 工具，普通聊天及原有 Claude 能力继续可用。
此标记表示 Agent adapter 支持，Provider CLI 仍须支持相应 MCP/extension 与 thread unsubscribe 协议。

Platform 执行 Subagent 续聊前要求 `result.subchatResume === 1`；旧 Agent 明确提示更新，
不把不支持接收去重的旧运行时用于续聊。

Platform 仅为 User Bot 的身份字段做可选能力协商。Provider 级 `turnContext` 优先于 Agent 级标记，
按 Agent/实例/版本/action 类型缓存 60 秒，合并并发探测；探测使用 `persist:false`，网络失败不缓存。
旧 Agent 缺少标记、当前模式不支持或探测失败时去掉实际派发副本的 turnContext，继续原消息；
不返回升级错误，原始队列身份快照保留。首轮 system prompt 另带旧版可读的纯人员信息。

Codex exec fallback 声明 `providers.codex.turnContext:0`；Claude 根据原生系统提示参数声明该值。
旧 Agent/旧 CLI 保持原有身份精度，支持原生注入的新版本才提供每轮身份更新。

## 共享续聊消息归属（2026-10-29）

`result.providers[provider].messageAttribution` 是独立的 Provider 级 0/1 能力。
Platform 在开启分享和接受共享输入时要求等于 1；旧 Agent 缺字段保持旧聊天可用，
共享续聊明确提示升级。它只描述稳定消息 ID 的展示元数据关联，不注入 turnContext。

- Claude：CLI 支持 `--replay-user-messages` 时为 1；普通 turn/steer 使用输入 UUID。
- Codex：app-server generate-ts 同时包含 start/steer.clientUserMessageId 与
  ThreadItem.clientId 时为 1；历史按原生 UserMessage.client_id 恢复。exec fallback 为 0。
- TraeX：当前无可证明的多输入客户端 UUID 关联，明确为 0，保留既有 owner 对话能力。
- Pi：可用时为 1；内置 extension 写非模型 custom entry，历史按 user row.parentId
  精确恢复，不修改用户消息 content，原有不支持 steer 的行为不变。
- Antigravity：可用时为 1；托管对话在接收时持久化客户端输入 ID。实时 `started` 和本地历史投影
  使用同一 ID。纯原生 ACP 回放仍展示正文，发送者归属取自托管投影。

该能力扩展不产生新 callback、执行结论或通知，滚动升级时 Provider 检查优先。

## DeepSeek Harness（2026-11-02）

新增 `providers.dsh`，可用性来自隔离 runtime manifest、Node 路径和 lock SHA-256 校验，
不启动 Provider 或调用模型。就绪时 version=0.2.2-alpha.2、turnContext=1、
messageAttribution=1、subchat=1、sessionBundle=1；缺失/损坏时 available=false，相关值为 0。
composer 提供 Skill、栅格图片和 model/plan/compact/stop/skills/new，fileMentions=false。
steering.supported=false；此 Provider 不是 Codex app-server。正文更新为提交级事件。

消息归属来自原生 ignorable client/native ID 记录，不修改模型输入。sessionBundle=1 描述
来源原生导出能力；新消费 Agent 不需要安装 dsh 即可接收、读取 dsh-bundle-v1。
其他 Provider 的已有字段与全局协议标记保持。完整契约见 [task-chat-send-dsh](./task-chat-send-dsh.md)。

## 本地终端会话（2026-11-12）

结果增加可选根能力 `localChats:1`，表示支持本地终端会话登记、私有 locator 原生历史和只读运行边界。安装器仍需实时验证绑定及 Platform status，单一能力声明不代表 hooks 已安装或 Codex 已信任。

本地登记和生命周期元数据走独立鉴权业务 API，不新增 Action trace 或 callback；原生正常完成可携带完成标识及最终回答，复用平台原有完成通知。通知发送失败由本地持久队列重投，本地卡片只提供查看入口，不开放续聊；已有 Action 的执行记录与通知语义保持不变。协议、升级顺序及来源边界见 [本地终端接入](../../docs/guidance/local-terminal-chats.md)。

## 远程 Plugin 管理（2026-11-14）

新增可选 `result.pluginManagement:1` 及 `result.pluginReconcile:1`，仅声明 Agent 支持 owner 范围的远程安装和检测。
CLI 版本、用户级安装文件、绑定与原生信任仍需实时检查；缺标记时显示升级提示。
具体协议、执行记录与通知边界见 [plugin-install](./plugin-install.md) 与 [plugin-status](./plugin-status.md)。

pluginReconcile 描述随 Agent 发布的已安装插件升级及只读验证，见 [plugin-reconcile](./plugin-reconcile.md)。
可选 `result.pluginUninstall:1` 声明支持 owner 远程卸载，见 [plugin-uninstall](./plugin-uninstall.md)。

## 归档仓库清单（2026-11-16）

新增可选 `result.taskArchiveRepos:1`，声明 `task-archive` 能区分未传仓库清单与显式空清单，
并在清理前校验本地/平台仓库信息。Platform 归档 worker 在清理 Shell 和引用前探测；缺标记
时有仓库任务沿用旧 payload，无仓库任务提示更新 weacon-agent。探测失败停止归档，不派生
额外 callback/通知；归档结论仍由原 job 处理。详见 [task-archive](./task-archive.md)。

## 临时对话（2026-11-20）

保留 `temporaryChat:1`，新增 `temporaryChatByChat:1`；Linux/macOS 声明 `temporaryChatProviders:['claude-code','codex','traex','pi','dsh']`，
其他系统返回空清单，避免无法保证进程组清理时开放覆盖。
Platform 创建临时 Chat 前同时检查此能力和 Provider 可用性；旧 Agent 不降级为普通 Chat。
支持临时 Home、全部既有对话操作的代次校验及 reset-temporary 的持久覆盖；
五 Provider 统一按 mainChatId 隔离 Home、代次与进程 journal；旧 Task 单槽继续兼容。先更新 Platform，再升级 Agent，无 CLI 变化。
能力查询仍为只读即时反馈，不新增 callback、执行记录或通知。

## Antigravity（2026-12-01）

新增 `providers.antigravity`，通过 `agy --version` 和 `agy acp --help` 判断可用性，不调用模型。
可用时返回 `acp:{available:true,protocol:'v1'}`、`messageAttribution:1`；turnContext/subchat 均为 0，
steering.supported=false，Composer 声明 Skill、图片及 model/skills/stop/new。
不加入 temporaryChatProviders；无最低 CLI 版本门禁，不据此推断用户已经登录。
选项查询、通知与兼容边界见 [task-chat-send-antigravity](./task-chat-send-antigravity.md)。

该能力扩展仍为只读即时查询，不新增执行记录或通知；先部署 Platform，再升级 Agent。

## 完整 Agent 资产（2026-12-02）

新增可选根能力 `agentAssets:1`。Platform 在运行包使用 files 完整快照时强制要求该值；
缺失、探测失败或非 1 时派发前拒绝，不裁剪资源，不启动 Provider。旧式仅 skills 的 action payload 仍可运行；新的 @Agent 完整快照需升级消费 Agent。
所有 Provider 共用 `task-agent-runtime.ts` 的根入口与字节保真物化，完整目录、编码及升级约束见
[聊天契约](./task-chat-send.md#完整-agent-文件资产2026-12-02)。查询仍为只读即时探测，不接入独立执行记录或通知。

CLI 跨 DevBox 创建空 Chat 时，由 Platform 探测目标 DevBox 并检查所选 Provider 的 available。
沿用现有能力响应、只读记录和通知边界，旧目标 Agent 已能声明相应 Provider 即可使用。

## Weacon Agent 对话

声明 `agentChat:1` 的开发机支持独立 Chat 资产作用域和显式 `@Agent` 的持久接收及结果回填。
网页和 `weacon-agent chat create` 创建绑定个人或团队 Weacon Agent 的对话前，Platform 都要求此标记，
并检查该 Agent 默认 Provider 的 `available`。首轮仍由现有聊天 action 加载 Agent 运行包并核验相应能力。
能力查询为只读即时探测，沿用本地探测摘要，无独立执行记录或通知。

个人 Bot 新建群聊原生 Agent 对话时，Platform 要求 `agentAssets:1`、`agentChat:1` 和
`agentChatPreservesTaskOverlay:1`，确保同一 Task 安装或清空普通运行包时保留 Chat 快照及 Provider 目录。
成功探测确认缺少这些能力时，个人 Agent 可走原 `task-chat` 协议，按现有能力传完整文件或旧文本 Skills。
团队 Agent 继续要求三项能力。探测超时、不可达或响应无法确认时，按暂时无法探测处理。
已登记的 Agent 对话继续按原 Chat 和原生会话续聊。

Codex 插件 Agent 派发在创建 Task 前要求目标 DevBox 声明 `agentAssets:1`、`agentChat:1`，
并支持 Agent 的默认 Provider。能力查询与仓库查询共同筛选已授权候选机。
`taskCreateReconcile:1` 表示支持 `task-create` 的可恢复创建和对账，配置为每次新建工作区时要求此能力。
绑定工作区的派发校验已有 Task、Agent Chat 资产能力和 Agent 当前默认 Provider。
网页 `@Agent` 与插件共用工作区派发能力校验，探测目标 DevBox 的 Chat 资产和 AI Agent。
团队 Agent 可探测管理员为该配置授权的私有 DevBox。绑定模式只探测当前授权的 Task 所在机器。
授权由 Platform 复核，调用人不因此获得对该机器的通用探测权限。

Orchestrator 为新工作区预览和提交工单时复用只读能力检查。机主同意后只复核锁定设备，绑定或复用模式仍在同意后检查原机。
团队 Agent 的专属授权也可用于这些检查。Platform 按配置和工作区限制候选机，未向数字员工分享的设备仍不进入可指定的设备目录。

## Mac 启动检查

Mac 启动检查发现插件缺失、版本落后或绑定发生变化时，通过现有 owner 登录入口核对 pluginManagement 和目标 Provider 的 available，只对可用的 Codex、Claude Code 发起安装。只读探测的执行记录与通知规则不变。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-15 | Mac 启动检查复用现有协议，权限与回执不变。 |
| 2026-12-15 | Orchestrator 可在团队 Agent 专属授权范围内探测运行能力，沿用只读协议。 |
| 2026-12-15 | Orchestrator 新工作区在机主审批前复用只读能力检查。 |
| 2026-12-15 | 网页与 CLI 派发可在团队 Agent 的专属授权范围内复用只读能力探测。 |
| 2026-12-14 | Orchestrator 按原派单或 Task ID 复用工作区时，按绑定模式探测原机的 Agent Chat、资产与默认 Provider，失败不换机。 |
| 2026-12-14 | Orchestrator 定向派单在所选机器复用原能力预检，失败不换机。总 Chat 按普通 CLI 空对话校验 Provider。 |
| 2026-12-10 | 声明 `taskCreateReconcile:1` 以支持 Task 创建回执对账。 |
| 2026-12-10 | Codex 插件 Agent 派发新增目标机能力预检。 |
| 2026-12-10 | 声明可选 `pluginUninstall:1`，用于开发机详情页启用远程卸载。 |
| 2026-12-09 | 团队 Orchestrator 建聊复用目标 Provider 探测，快捷建聊同时校验 Agent Chat 能力。 |
| 2026-12-08 | Platform 用已有能力响应选择个人 Bot 的群聊新建路径，旧机可继续运行兼容的个人 Agent 配置。 |
| 2026-12-08 | 新增 `agentChatPreservesTaskOverlay:1`，用于个人 Bot 绑定团队 Agent 的 Chat 隔离门禁。 |
| 2026-12-07 | 声明 `antigravityChatReferences:1`，用于 `@Chat` 双端版本协商。 |
| 2026-12-07 | Antigravity 托管对话使用本地投影的稳定输入 ID，声明 `messageAttribution:1` 以开放分享续聊。 |
| 2026-12-07 | CLI 创建绑定 Weacon Agent 的对话复用 `agentChat:1` 和默认 Provider 可用性门禁。 |
| 2026-12-02 | CLI 创建按目标 DevBox 校验 Provider 可用性，复用既有探测契约。 |
| 2026-12-02 | 声明 agentChat:1，支持 Chat 级 Agent 资产与显式派发、回填。 |
| 2026-12-02 | 声明 agentAssets:1，支持完整 Agent 目录和二进制运行包；Platform 对新资产派发强制协商。 |
| 2026-12-01 | 新增 Antigravity ACP Provider 可用性与首期能力声明。 |
| 2026-11-20 | 声明 temporaryChat:1 和 Claude/Codex 临时对话 Provider 范围。 |
| 2026-11-16 | 声明 taskArchiveRepos:1，支持归档仓库清单与无仓库任务的版本协商。 |
| 2026-11-14 | 声明可选 pluginManagement:1，插件安装与生效状态使用独立 Action。 |
| 2026-11-12 | 接入本地终端会话的私有 locator 与只读边界，复用现有核心链路；详见本地终端会话章节。 |
| 2026-11-02 | 新增 dsh runtime/归属/Subchat/完整快照能力；未安装不宣称可执行，不开放 steer。 |
| 2026-10-29 | 声明 Provider 级 messageAttribution，按原生 UUID/client_id/custom-entry 关联能力开放共享续聊，TraeX 及旧协议明确关闭。 |
| 2026-10-28 | 移除 Platform dispatch 日志落库；本地诊断日志异步写入并缩减为摘要。 |
| 2026-10-28 | personalApi:2 声明通过工作区 config.toml/model_catalog.json 直连 LiteLLM；Platform 仅对个人 API 轮次强制该版本，原来源无需新能力。 |
| 2026-10-28 | 新增 chatSessionGroups，声明主会话与平台 Subchat 的本地索引支持，供 Platform 在组引用前检查。 |
| 2026-10-28 | Codex 新增 personalApi 能力标记；Platform 仅为个人 API 轮次强制检查，不影响原来源和旧 Agent。 |
| 2026-10-22 | 身份能力协商支持 Provider 覆盖，旧版本/探测失败降级原协议，不阻断 User Bot 对话。 |
| 2026-10-21 | 新增 turnContext 能力标记，普通 turn/resume 每轮注入实际发送者身份。 |
| 2026-10-14 | 新增可选 subchatResume 能力标记，为后台子会话续聊提供独立滚动升级门禁。 |
| 2026-10-08 | 新增直接插入能力探测与版本声明；CLI 协议可用性与动态运行状态分别校验。 |
| 2026-09-22 | 新增可选 subchat 协议能力标记，支持滚动升级。 |
| 2026-08-17 | TraeX 改用 `-h` 判断 CLI 存在，版本探测降为可选；TraeX PATH 补入官方安装使用的 `~/.local/bin`。 |
| 2026-08-11 | 增加 Pi CLI、Skills 与 Composer 能力探测。 |
| 2026-07-30 | 增加 TraeX CLI 与独立 app-server 能力探测。 |
| 2026-07-16 | Claude provider 增加 file mention 与 slash command Composer 能力声明。 |
| 2026-07-16 | 增加 Codex app-server、Composer mention 与 slash command 能力声明。 |
| 2026-07-15 | 新增 Claude Code 与 Codex CLI 的只读能力探测。 |

## 直接插入能力（2026-10-08）

Claude/Codex/TraeX provider 增加 `steering:{supported,version:1,transport:'stream-json'|'app-server',resourceKinds}`。Claude 通过本机 help 验证 `--replay-user-messages`，支持 image content block；Codex/TraeX 通过本机 `app-server generate-ts` 导出并检查 `TurnSteerParams` 的 threadId/expectedTurnId/input，失败则关闭能力，不因安装了 app-server 就宣称支持。探测结果按进程缓存，重启 Agent 后重新探测。静态协议支持与 interaction-state 的动态可插入状态分离；后者结合相同探测，并检查活动 turn 和待回答状态。
