# `plugin-install`

## 功能与契约

现有 `aiagent-capabilities` 是创建对话前的只读能力协商，不能承担安装副作用；
`update-agent` 管理常驻 Agent 版本，也不修改 Provider Hook，故新增独立安装 Action。
配套只读检查见 [plugin-status](./plugin-status.md)。
远程卸载见 [plugin-uninstall](./plugin-uninstall.md)，两种变更操作共享同机互斥与回执机制。

通过现有 `dispatchAction` 和 direct / reverse SSE / WS 通道，管理运行 Agent 的系统用户级
Weacon 终端 Hooks 与官方 Skills。它们不是原生 marketplace 插件，也不改变本地对话只读边界。
`aiagent-capabilities.result.pluginManagement:1` 声明 Agent 支持此协议；安装执行器随 Agent 打包，无需升级全局 CLI。

- `plugin-install` payload：`{providers: Array<'claude-code'|'codex'|'traex'|'pi'>}`，1–4 项，去重。
  必须携带 Platform `actionId`（1–128 位字母、数字、下划线、短横线，保留名 latest 禁用）。
  立即返回 `{ok:true,type,result:{accepted:true,actionId,status}}`；Platform 对接受请求返回 HTTP 202。
- `plugin-status` 无 payload，返回 `{ok:true,type,result:{results,operation?,checkedAt}}`。
  `results` 是逐 Provider 的实时只读检查；安装运行时暂为空，`operation.status=running`。
  同时发生的状态查询共享一次 CLI 子进程，结果不长期缓存。
- 每个结果包含 `provider,providerHome,status,message?`。status 沿用 CLI：
  `ready/needs-trust/installed/not-installed/unsupported/failed/offline/uninstalled`。
  `ready` 表示当前配置与绑定检查通过，不证明已有原生会话重新加载或真实事件已上报。
- operation 包含 `actionId,providers,status,results?,error?,checkedAt`，不返回绑定指纹。
  status 为 `running/done/failed/unknown`；部分 Provider 失败保留全部结果并整体标记 failed。
  `needs-trust` 是安装完成待用户原生信任，不能显示已生效。

## 执行与持久化

Agent 用当前 Node 可执行文件和固定 `plugin-worker.js` 参数数组启动异步子进程，禁止 shell 拼接、任意命令、
任意路径或远程包地址。工作目录为系统用户 home，Provider Home 继承常驻 Agent 环境，
不从 Task 注入隔离配置。单子进程 60 秒截止，输出最多 1 MiB；退出码 1 的有效逐 Provider
JSON 保留部分成功结果。安装器核心位于 `weacon-agent/src/plugin-core`，本地 `weacon-agent plugin` 直接复用同一实现，旧 CLI 仅透传，保留文件锁、配置合并和 trust 检查。

全局官方 Skill 只分发 `weacon-cli`；对话操作、定时任务、飞书通知、业务状态位于
`weacon-cli/references/*.md`，不会作为独立 Skill 注册。入口 description 自动完整合并
所有子文档的 description；build/test 检查路由同步。启动同步与安装资源共享完整文件包，
hash 包含入口、references 与 manifest；整目录原子替换，禁止包外软链。
每个目标 Home 完整安装新入口后，才按 `replaces` 清理带 Weacon ownership marker 的
四个旧入口及 `weacon-notify` 别名；安装失败保留旧入口，用户自有目录保留。
`weacon-bot-context` 仍仅按 Bot 来源条件注入，不进入全局分发。
缺失子文档可以修复；插件目录中被修改或新增的用户文件继续保护，不强行覆盖。
Hook 与 Pi Extension 接入不变；已有会话需重新加载 Skill 列表，旧独立 Skill 显式引用改用 `weacon-cli`。
本次仅需升级 weacon-agent，无需更新 Platform、weacon-cli npm 包或 migration；
Action payload/result、callback、执行记录与完成通知保持原协议。

同机单次安装，安装回执在 `~/.weacon/plugin-operations/` 原子持久化，目录 700、文件 600。
按 actionId 去重；相同 actionId 不重新执行。回执与当前绑定指纹关联，不跨绑定暴露或复用。
Agent 重启后遗留 running 回执显示 unknown，提示重新检测、必要时重试，不声称安装成功。
首次检测在调用 CLI 前恢复旧回执；新安装也必须先恢复旧 latest，再写入新回执。
恢复以 failed callback 携带 outcomeUnknown:true 结束旧执行索引，避免永久 running。
页面点击 Install plugin 后直接为支持且可用的 Provider 安装或修复，无选择弹窗；
安装进度和逐 Provider 结果在现有 Ai Agent 表的 Weacon Plugin 列展示。
离开页面不影响任务继续；重新进入页面会读最新回执与实时状态。

## 权限、执行记录与通知

Platform 登录并校验 DevBox owner；共享使用者不能安装或查看机器插件路径。
Platform 丢弃浏览器提供的 providers 之外字段；pending restart 阻止安装。
Agent direct `/action` 对这两个 Action 始终要求当前绑定 Bearer；反向通道沿用现有绑定鉴权。

安装使用既有 callback/outbox 上报 started → done/failed，由绑定、actionId 和阶段派生的稳定 UUID eventId 保证通知重试去重，
终态产生执行记录与人话通知。plugin-status 是只读查询，始终排除 dispatch 生命周期落库，
不产生完成通知。安装与原生终端对话采集的生命周期相互独立。

## 升级与验证

先升级 Platform，再升级 Agent；不新增数据库 migration。旧 Agent 缺能力显示需升级，
旧 CLI 不影响 Agent 内置安装执行器，不能自动下载包或绕过原生信任。
DeepSeek Harness 显示暂不支持；可用的 TraeX 与 Claude Code、Codex 一同默认安装。
安装运行时按钮显示忙碌并阻止重复提交；失败、结果未知与待信任提示均在表格中展示。
实时检测结果优先，历史安装错误在悬浮提示中补充；响应丢失后的检测可直接恢复到终态，
已确认 ready / needs-trust 的 Provider 不保留请求异常。原安装回执和通知不作成功推断。
现有 Action payload、执行记录与通知不变，无需升级 Agent 或 CLI。

测试：`weacon-agent/test/plugin-lifecycle.test.mjs` 验证实际平台回调校验、稳定 ID 与重启后直接重装；
`weacon-agent/test/plugin.test.mjs`、`platform/bin/devbox-plugin.test.mjs`，以及 Agent
`plugin-core.test.mjs` / `plugin-core-traex.test.mjs` 配置保留、部分失败、原生 trust 回归。

## 持久化与回调恢复

终态回执携带内部 `terminalReported` 标记，先持久化待补投终态，再发送稳定 UUID 回调。
回调确认后持久化确认标记；outbox 写失败、网络失败及确认标记写失败均保留重试状态。
Agent 在选择 direct/WS 回调通道后启动恢复器，每 3 秒单次串行重试，退出时停止调度；
启动扫描未确认回执，不依赖用户访问页面。旧绑定回执不重放。

终态写盘失败时保留进程内真实终态，状态接口返回持久化警告，后台继续修复；
latest 与逐操作回执部分写入后重启时，以逐操作终态为准，不误报 running。
旧安装的补投只更新其自身回执，不覆盖新安装的 latest 指针。
回调投递成功但确认标记未落盘时，允许同一 UUID 重投，由平台去重。
故障注入覆盖见 `weacon-agent/test/plugin-persistence.test.mjs`。

## 本地终端使用 Weacon Agent

Claude Code 和 Codex 安装原生可批准的本地 stdio MCP，Pi 安装以原生扩展注册的 Weacon 工具。
工具只暴露列出候选、启动、查状态和读取当前 Agent 资源，按原生上下文核验会话身份。
Claude Code 将工具调用 ID 与原生 PreToolUse 对照，Codex 将 MCP 的 threadId 与 Hook 观察的身份对照。
Codex 在原生 PreToolUse 重新确认持久化会话身份，长轮次仍可调用 Weacon 工具，原生审批继续生效。
TraeX 原地调用保持能力门控，可用本机启动器创建或打开同一原生会话，收到平台回执后才提交任务。
MCP 项沿用原生批准策略，升级保留用户设置的工具审批模式和启停状态。
旧 Hook 仍可向现有 CLI 注入短期凭证，既有 `<weacon-chat-context>` 可继续使用。
注册、等待原生历史与完成通知使用本地终端业务接口。Platform 先应用 076，Agent 收到持久回执后交付资产入口。
安装 Action 继续只接受原四种 Provider，DSH 和 Antigravity 使用本机显式入口。
先升级 Platform 与 Agent，再修复插件并重开原生 CLI，Pi 也可使用 `/reload`。
原生 Hook 信任和 MCP 授权仍由用户和管理员策略控制。本次安装协议、执行记录、回调和通知规则不变。

## Pi 扩展（2026-11-16）

Provider 列表增加 pi；安装、实时状态与已安装插件升级复用原执行器和生命周期。
Platform 仅在当前设备的实时 plugin-status results 包含 Pi 时，将 Pi 加入一键安装目标；
未完成检测、旧 Agent 仅返回三项、历史安装回执或其他设备的检查结果均不能证明 Pi 能力。
旧 Agent 仍可安装原有 Provider，Pi 显示需升级 Agent；不新增 action 或 wire 字段。
Pi >= 0.84.1 且当前 Platform/Agent 声明支持才允许安装，旧端明确 unsupported。
Pi 使用 `PI_CODING_AGENT_DIR` 或默认 `~/.pi/agent`，新增自有
`extensions/weacon-local.ts` 与官方 Skills，保留原 settings/认证/模型/其他扩展。
ready 只说明配置资源存在；需新开原生 Pi 或 `/reload` 才激活。自有资源按 hash 幂等更新，
用户修改或非普通文件不覆盖；卸载先写耐久撤销，再删除未修改的自有资源，Agent 离线仍立即禁用。
reconcile 枚举 Pi 自定义 Home manifest，只升级已启用安装；验证使用 Pi Extension hash。
Platform 整机更新接收 Pi 逐项结果；原父更新通知与安装 callback/outbox 不变，无迁移。
先部署 Platform，再更新 Agent；CLI 仍透传，不需要安装器跨包源码。

## Mac 启动检查

Weacon Mac 启动或用户重新检查时，先查实时插件状态、CLI 能力并复核本机绑定。只为可用的 Codex 和 Claude Code 补装或更新过期插件、修复旧绑定。安装 Action 不改变原生信任。相同检查轮次不重复安装。沿用安装回调、执行记录和通知，结果以复查为准。

从 1.3 开始，Mac 在首次为已检测到的 Codex 安装插件前按需准备默认的私有配置目录。在已登录且通过本机绑定核验时单独处理 Codex 的 `needs-trust`。客户端仅为与审核过的适配器、当前 Agent 和安装清单逐项匹配的启用条目设置原生信任，并复查同一 Home 的实时状态。Action 不接收信任参数，不写信任配置，不新增回调或通知。网页、CLI、其他 Provider 和旧版 Mac 保持现有行为。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-15 | Mac 登录后自动检查，客户端本机核验 Weacon Hook 并复检，协议、权限与回执不变。 |
| 2026-12-06 | 未上线的本地 Agent 启动登记迁移由 078 调整为 076；SQL、安装协议及通知语义不变。 |

| 2026-12-10 | 安装与远程卸载共用互斥、回执和回调恢复；既有安装回执及其稳定事件 ID 兼容。 |
| 2026-12-04 | Claude/Codex 安装本地 MCP，Pi 安装会话内工具，显式启动与普通 Hook 采集分别持久化。 |
| 2026-12-04 | Claude Code、Codex、TraeX、Pi 安装资源增加原生会话凭证及本地 Agent Skill，供终端 Agent 运行与会话登记。 |
| 2026-11-28 | 全局分发改为 weacon-cli 路由与完整 references；安装成功后清理旧托管入口，支持子文档缺失检查/修复，原权限与通知不变。 |
| 2026-11-16 | 全局 Skill 分发收敛到 weacon-chat；其余三个 Skill 暂停分发，安装与修复清理 Weacon 管理的旧目录。协议和通知不变，仅需升级 Agent。 |
| 2026-11-16 | Pi 安装按当前设备实时结果门控，保留旧 Agent 的原 Provider 安装；缺能力显示升级，历史回执及跨设备状态不能授权。无新协议字段或通知变化。 |
| 2026-11-16 | 支持 Pi 原生 Extension 的受控安装、检查、撤销和自定义 Home 升级；保留原执行记录与通知语义，要求新 Platform/Agent。 |
| 2026-11-16 | Platform 安装入口取消弹窗，默认安装或修复所有支持且可用的 Provider，进度及结论在原表格展示；协议不变。 |
| 2026-11-15 | 本地 plugin 命令迁至 Agent，与远程 worker 共用实现；CLI 仅保留原样参数转发。 |
| 2026-11-14 | 安装和检测改用 Agent 自带 worker，安装核心与 CLI 共用源码，避免只升级 Agent 后受旧 CLI 限制。 |
| 2026-11-14 | 修复终态回执写失败导致持续 running，以及 outbox 入队失败丢失终态；新增启动恢复及后台补投。 |
| 2026-11-14 | 修复回调 UUID 格式，并在新安装覆盖 latest 前恢复旧任务；CLI 检测失败不阻断恢复。 |
| 2026-11-14 | 增加 owner 范围远程安装与只读状态检测，复用既有 CLI 安装器及双向建联通道。 |
