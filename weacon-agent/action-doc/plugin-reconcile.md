# `plugin-reconcile`

## 功能与契约

Update/Update All 在目标 Agent 重新建联后，更新该机器已经安装的 Weacon Hooks 与官方 Skills。
它不承担首次安装，故与 plugin-install 分开；它需要枚举已登记的自定义 Provider Home，
不能使用只探测默认 Home 的 plugin-status 代替。

能力：`aiagent-capabilities.result.pluginReconcile:1`。
payload：`{operation?:'reconcile'|'status'}`，默认 reconcile。
result：`{results:Array<{provider,providerHome,status,message?}>,checkedAt}`。
逐 Home 状态沿用 plugin-install；空数组表示没有需要处理的已安装插件。
部分 Provider 失败保留其他 Provider 结果。status 只检查已安装资源、配置与原生信任，不写配置。

## 实现与边界

`weacon-agent/src/actions/plugin.ts` 用当前 Node 启动固定 `plugin-worker.js`；
安装核心 `src/plugin-core/` 同时在 CLI 构建前同步并打入其 dist，无运行时跨包源码依赖。
因此旧全局 weacon-cli 不影响新版 Agent 的插件升级。

worker 只枚举 `~/.weacon/plugins/<provider>-<home-hash>.json` 的 ownership manifest，
验证 Home 的绝对路径及名称 hash，要求当前 agentId、绑定指纹匹配且 receiver Home 仍启用。
已撤销或未登记的 Home 不重新启用；绑定变化返回需要所有者修复；无 manifest 不首次安装。
每个 Provider Home 单独处理，坏 manifest/坏配置不遮蔽其他结果。

reconcile 比较当前 Agent Hook hash、Skill 内容及配置；一致只运行只读检查，避免改动信任定义。
Skill 清单或任意子文档变化都视为需要更新：默认只分发 `weacon-cli`，其完整
`references/*.md` 随入口一起校验和原子安装；缺失子文档也触发修复。
新入口完整安装成功后，清理自定义 Home 中 Weacon 托管的旧独立入口与历史别名；
用户自有目录和被修改的插件文件继续保护，迁移失败保留旧入口。`weacon-bot-context`
继续按需注入，不安装到全局。status 只报告未收敛，不执行安装、修复或清理。
本次只需更新 Agent，无需更新 Platform/CLI 或 migration；旧名称的显式 Skill 引用
改用 `weacon-cli`，已有原生会话需重新加载目录。payload/result 与父任务通知语义不变。
不一致复用原安装算法，仅修改 Weacon 自有条目；自定义 Home 从 manifest 读取，
不依赖 Task 的隔离环境变量。原生 trust 不代写，可能返回 needs-trust。
机器全局插件文件锁覆盖枚举和升级，避免与终端 CLI 卸载交叉造成重新启用。
手动安装、[卸载](./plugin-uninstall.md)和 reconcile 互斥；Agent 在插件变更运行时拒绝自身更新。

## 权限、执行与恢复

此 Action 不开放浏览器通用入口，只供 owner 范围的 Platform 更新编排内部派发。
直接 /action 始终要求绑定 Bearer，反向 SSE/WS 沿用绑定鉴权。
SSE 在耐久确认接收后独立执行，避免慢原生探测阻塞控制指令。
worker 60 秒截止，Platform 70 秒等待；重复 reconcile 内容一致时不重写原生定义。

不独立写 Platform 生命周期或发 callback/通知：结果属于父 update-agent 更新任务，
父任务持久化阶段、重试和最终汇总通知。每次阶段检查使用不同派生 Action ID，
避免复用反向通道缓存中的旧安装结果。CLI 启动版本安装协议不变。

## 验证

`weacon-agent/test/plugin-reconcile.test.mjs` 验证无全局 CLI、自定义 Home、幂等、撤销、
绑定变化及只读验证；CLI 原有 plugin suites 验证共享安装核心兼容。
Platform `device-update-flow.test.mjs` / `device-update-runtime.test.mjs` 验证队列、重连及通知。

本地 Agent 会话能力同时更新官方 Skill、Hook、Claude/Codex 本地 MCP 与 Pi 扩展。
已启用的自定义 Home 按原资源 hash 升级，已有原生窗口重新打开后加载，Pi 也可执行 `/reload`。
用户在原生 Provider 中审查新 Hook 和工具授权。父 update-agent 继续汇总安装及验证结果。
Codex 已安装配置升级时增加 Weacon MCP 专属 PreToolUse，逐次确认长轮次的原生会话身份。

## Pi 扩展（2026-11-16）

Provider 列表增加 pi；安装、实时状态与已安装插件升级复用原执行器和生命周期。
Pi >= 0.84.1 且当前 Platform/Agent 声明支持才允许安装，旧端明确 unsupported。
Pi 使用 `PI_CODING_AGENT_DIR` 或默认 `~/.pi/agent`，新增自有
`extensions/weacon-local.ts` 与官方 Skills，保留原 settings/认证/模型/其他扩展。
ready 只说明配置资源存在；需新开原生 Pi 或 `/reload` 才激活。自有资源按 hash 幂等更新，
用户修改或非普通文件不覆盖；卸载先写耐久撤销，再删除未修改的自有资源，Agent 离线仍立即禁用。
reconcile 枚举 Pi 自定义 Home manifest，只升级已启用安装；验证使用 Pi Extension hash。
Platform 整机更新接收 Pi 逐项结果；原父更新通知与安装 callback/outbox 不变，无迁移。
先部署 Platform，再更新 Agent；CLI 仍透传，不需要安装器跨包源码。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-10 | 远程卸载加入现有插件变更互斥，reconcile 继续跳过已撤销的安装。 |
| 2026-12-04 | 更新安装记录管理的本地 Weacon MCP 与新版本地 Agent Skill，同时核对各原生 Home。 |
| 2026-12-04 | 升级已安装的本地 Agent 会话凭证资源与 Skill，沿用自定义 Home、原生信任和父更新任务汇总。 |
| 2026-11-28 | 自定义 Home 收敛到 weacon-cli 单入口与完整子文档，成功安装后清理旧托管入口；缺失文档可检测/修复，失败保留旧入口，status 仍只读。 |
| 2026-11-16 | 检测 Skill 清单缩减并收敛已安装的自定义 Home，清理 Weacon 管理的停发 Skill；仅需升级 Agent，无协议或通知变化。 |
| 2026-11-16 | 支持 Pi 原生 Extension 的受控安装、检查、撤销和自定义 Home 升级；保留原执行记录与通知语义，要求新 Platform/Agent。 |
| 2026-11-14 | 新增已安装插件更新和只读验证，供统一更新任务使用。 |
