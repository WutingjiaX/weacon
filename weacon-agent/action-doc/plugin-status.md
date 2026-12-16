# `plugin-status`

## 功能与契约

owner 范围实时检查运行 Agent 的系统用户级 Weacon Hooks / 官方 Skills 安装、绑定、
原生启用与信任状态，并查询最近一次远程安装或卸载回执。无 payload。
`aiagent-capabilities.result.pluginManagement:1` 声明支持；旧 Agent 缺字段显示需升级。

返回 `{ok:true,type,result:{results,operation?,checkedAt}}`：

- results 为 Claude Code / Codex / TraeX / Pi 四项，字段 `provider,providerHome,status,message?,cleanupPending?`。
  `cleanupPending:true` 表示已持久撤销终端接入，仍需重试卸载以完成清理。
- status 沿用 CLI 的 `ready/needs-trust/installed/not-installed/unsupported/failed/offline/uninstalled`。
  ready 只证明当前配置检查通过，不证明既有会话重新加载，也不证明真实事件已上报。
- operation 包含 `actionId,providers,status,results?,error?,checkedAt`，不返回绑定指纹；
  `actionType:'plugin-uninstall'` 对应卸载，缺省对应既有安装。状态为 running / done / failed / unknown。
  安装或卸载进行中 results 暂为空，页面显示对应 Provider 的进度。
- checkedAt 为当前检测完成时间的 ISO 字符串。Agent worker 不可用、协议错误或超时返回 ok:false 和升级/重试说明。

不能并入 aiagent-capabilities：原生 Hook 检查需要启动 CLI app-server，成本和语义与
创建对话前的 Provider 可用性探测不同，不能给全部创建对话流程增加开销。

## 实现、权限与生命周期

实现 `weacon-agent/src/actions/plugin.ts`，Platform owner-only Action API 经
`dispatchAction` 复用 direct / reverse SSE / WS。直接 `/action` 始终要求绑定 Bearer，
共享使用者不能读取本机插件路径。查询固定调用 Agent 自带 `plugin-worker.js status claude-code codex traex pi`，无 shell 拼接、不下载包、不写原生配置或信任。
单个 worker 子进程 60 秒超时、1 MiB 输出上限；并发检查合并一次子进程，不长期缓存。
检查跨过一次安装或卸载时，重新读取当前配置，避免旧检测结果覆盖新回执。
反向 SSE 在耐久确认接收后独立执行检查，保留 inbox 去重、重启恢复和结果补发，
慢检查不阻塞后续控制 Action；普通 Action 仍串行执行。

只读查询没有独立业务执行结论，始终排除 dispatch 生命周期落库，不产生完成通知。
唯一恢复副作用是检查 CLI 前，首次发现上次变更的 running 回执属于旧 Agent 进程时，将其标记 unknown，
并为原操作补发 failed callback（outcomeUnknown:true），避免旧索引永久 running。
回执按绑定隔离。变更契约见 [plugin-install](./plugin-install.md) 与 [plugin-uninstall](./plugin-uninstall.md)。

官方 Skill 检查以当前 Agent 资源为准：全局入口为 `weacon-cli`，同时校验全部
`references/*.md` 与文件清单；入口存在但子文档缺失/变化时返回 installed 并提示修复。
检查不补文件、不清理旧目录；安装/修复由 plugin-install 或父更新任务的 reconcile 执行。
Bot 专属 Skill 继续按来源条件注入。本次只需更新 Agent，wire 字段、执行记录与通知语义不变。

Claude/Codex 的检测额外核对专用 MCP 配置。`localAgentTools` 可为 `configured` 或 `unavailable`，
分别表示配置存在，或配置缺失、被改动或禁用。`ready` 描述已安装的插件配置。
原生工具权限、常驻 Agent 可达和平台登记由当前会话操作核验。新版资源由安装或更新流程加载。

## 页面与兼容

/devbox Ai Agent 表增加 Weacon Plugin 列；未安装、已安装需修复、待信任、已生效分别展示。
DeepSeek Harness 显示暂不支持，离线或检测失败不能显示未安装。
安装和卸载运行期间串行轮询，并在现有表格更新状态；无运行任务时停止轮询。
切换机器清除旧请求和状态，迟到响应不覆盖新机器；页面不再提供安装弹窗。
表格优先展示 `results` 的实时检查，历史安装失败或 unknown 回执仅作悬浮补充说明；
缺少实时结果时才回退到安装回执。请求响应丢失后，检测确认 ready / needs-trust 的 Provider
清除其请求异常提示；不会把原安装回执改写为成功，也不影响执行记录和通知。

先升级 Platform，再升级 Agent，无 migration；执行核心随 Agent 发包，全局旧 CLI 不阻断插件升级。
测试见 `weacon-agent/test/reverse-search-scheduling.test.mjs`、`weacon-agent/test/plugin-lifecycle.test.mjs`、
`weacon-agent/test/plugin.test.mjs` 与 `platform/bin/devbox-plugin.test.mjs`。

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

Weacon Mac 在已登录、已核实的本机启动时与手动重新检查时读取实时结果。存在运行中操作时先等结果，安装回执不代替实时状态。安装请求丢失响应时只查询状态。沿用只读、不产生通知的语义。

从 1.3 开始，Mac 在已登录且通过本机绑定核验时单独处理 Codex 的 `needs-trust`。客户端仅为与审核过的适配器、当前 Agent 和安装清单逐项匹配的启用条目设置原生信任，并复查同一 Home 的实时状态。Action 不接收信任参数，不写信任配置，不新增回调或通知。网页、CLI、其他 Provider 和旧版 Mac 保持现有行为。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-15 | Mac 登录后自动检查，客户端本机核验 Weacon Hook 并复检，协议、权限与回执不变。 |
| 2026-12-10 | 返回卸载回执和清理待完成状态，复用原绑定隔离、轮询与回调恢复。 |
| 2026-12-04 | 检查已登记的本地 MCP 定义，区分配置状态与当前原生会话实际的授权和连接状态。 |
| 2026-12-04 | 明确本地 Agent 轮次凭证和会话登记由运行入口验证，安装状态沿用既有契约。 |
| 2026-11-28 | 校验 weacon-cli 完整文件包，缺失或变化的子文档报告需修复；只读检查无安装/清理副作用。 |
| 2026-11-16 | Pi 安装按当前设备实时结果门控，保留旧 Agent 的原 Provider 安装；缺能力显示升级，历史回执及跨设备状态不能授权。无新协议字段或通知变化。 |
| 2026-11-16 | 支持 Pi 原生 Extension 的受控安装、检查、撤销和自定义 Home 升级；保留原执行记录与通知语义，要求新 Platform/Agent。 |
| 2026-11-16 | Platform 移除安装弹窗，仅在安装运行期间轮询；实时检查优先于历史回执，修复响应丢失后的错误残留及历史失败覆盖最新状态。 |
| 2026-11-15 | 本地 plugin 命令迁至 Agent，与远程 worker 共用实现；CLI 仅保留原样参数转发。 |
| 2026-11-14 | 安装和检测改用 Agent 自带 worker，安装核心与 CLI 共用源码，避免只升级 Agent 后受旧 CLI 限制。 |
| 2026-11-14 | 修复终态回执写失败导致持续 running，以及 outbox 入队失败丢失终态；新增启动恢复及后台补投。 |
| 2026-11-14 | 慢检测在反向 SSE 独立执行并共享单次 CLI 探测；CLI 失败前先恢复旧安装回执。 |
| 2026-11-14 | 新增 owner 范围的实时插件检查和安装回执查询。 |
