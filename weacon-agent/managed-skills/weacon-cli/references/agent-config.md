---
name: agent-config
description: 个人/团队 Agent 身份、团队、配置、使用关系、名称、描述、默认 Provider，成员创建/修改/改名/删除、AGENTS.md 与文本/二进制文件增删改移、拉取/校验/差异/提交、目录/ZIP 导入覆盖/导出、个人快照转团队、分享/撤销、快照/只读引用导入、解除引用/派生、Bot 绑定/解绑、权限/版本冲突、新会话生效。
---

# 管理个人与团队 Agent 配置

使用 `weacon-agent agent-config` 管理平台持久化的 Agent 配置包。此处 Agent 是
名称、描述、默认 AI Agent、根入口 `AGENTS.md` 和任意文件资产（wiki、skills、脚本、图片、PDF 等），与开发机常驻 Agent 的启动/更新、Provider 模型网关、
API Key、当前仓库自身的规则文件分别管理。仅修改拉取出的目录，不把配置安装到宿主机全局目录。

## 定位身份和目标

先查询当前身份与能力，再按用户指定的个人空间或团队定位配置：

```bash
weacon-agent agent-config context --json
weacon-agent agent-config list --scope personal --json
weacon-agent agent-config list --scope team --team-id 12 --json
weacon-agent agent-config get 108 --scope team --team-id 12 --json
```

- 示例中的 ID、名称、版本、路径均须替换为实际查询结果；个人与团队可能有相同的配置 ID，
  用 `{scope, teamId, id}` 定位，不能仅按 ID 或当前工作目录猜。默认个人空间；团队命令明确
  加 `--scope team`。新建团队配置时 `--team-id` 可省略，Platform 按已认证操作者读取其在
  Weacon 页面选中并保存的团队；显式 ID 优先，未选团队时提示先选择或传 ID，不自动挑选团队。
  已有配置操作仍须指定 `--team-id <ID>`（diff/apply 使用 manifest 中的团队）；
  `import-from-personal` 自带团队目标语义，仍须指定目标团队 ID。
- 团队名称或配置名称有歧义时给出候选并澄清；已明确目标和操作时直接执行。
- 团队成员（`member`）和管理员（`admin`）都能新建、导入、编辑、改名、删除团队 Agent，也能绑定、替换和解绑同团队 Bot 的 Agent。
  观察者（`observer`）只读，归档团队不可访问。管理团队 Agent 不授予其他机器人设置的编辑权。
  以平台返回的 `readonly` 和各项 `capabilities` 为准。个人只读引用可按用户请求 fork 成独立副本。
- 命令通过本机常驻 Agent broker 访问平台，Task 身份由可信上下文提供。不得移除、置空或
  覆盖 Task token 环境变量，不能改用宿主控制凭证、Cookie 或绑定凭据冒充 Owner。
- 平台当前要求本人私有 Task 对话或本人本机终端；Bot、共享/协作对话及身份不足的来源会被
  拒绝。收到 `ACTOR_CONTEXT_REQUIRED`、`INVALID_CONTEXT`、`CONTEXT_REQUIRED` 时报告原因，
  让用户在支持的上下文继续，不切换身份重试。`validate` 仅校验本地文件，无需连接平台。

## 拉取、编辑、检查和保存

多个文件修改优先使用完整编辑流程；输出目录必须尚不存在：

```bash
weacon-agent agent-config pull 108 --scope team --team-id 12 --out ./team-agent --json
# 使用文件编辑工具修改 ./team-agent/AGENTS.md 或 ./team-agent/ 下的任意实际文件
weacon-agent agent-config validate --from ./team-agent --json
weacon-agent agent-config diff --from ./team-agent --json
weacon-agent agent-config apply --from ./team-agent --json
```

拉取目录保留完整资产树，根目录必须有 UTF-8 `AGENTS.md`。同步身份和基线版本保存在目录旁的
`<输出目录>.weacon-agent-sync.json`，不占用包内文件名；ZIP 导出用 ZIP comment 携带同步身份。
旧拉取目录的 `agent.json` 身份仍可读取，该文件也作为普通资产保留。
`diff/apply` 从 manifest 解析目标；不要手改 ID、scope、teamId 或 version 来绕过并发校验。
`apply` 需要目录，ZIP 使用 import。配置内容不包含平台凭证。

- `validate` 通过后检查 `diff` 的逐文件变化及 `conflict`。变更在用户已授权范围内且无冲突时
  执行 `apply`；发现意外删除、越出目标或需求歧义时先解决。
- 默认保留远端独有文件；本地移除文件不代表远端删除。用户明确要求同步删除时，先
  `diff --from ./team-agent --prune --json` 检查删除清单，再 `apply --from ./team-agent --prune --json`。
- `CONFIG_CHANGED` 或 `diff.conflict=true` 时保留本地草稿，pull 到另一个不存在的目录，
  合并用户的预期修改后重新 diff/apply，不能只更新 同步元数据中的版本来强行覆盖。
- `apply` 成功会更新本地 manifest；出现 `localSyncWarning` 时远端已保存、本地版本未同步，
  应重新 pull，不能把它当成远端写入失败重发。

## 新建、更新描述和默认 AI Agent、重命名和精确文件操作

```bash
# 空配置或使用准备好的目录/ZIP 新建；新建不能隐式覆盖同名配置
weacon-agent agent-config create --scope personal --name '我的研发 Agent' --default-provider codex --json
weacon-agent agent-config create --scope team --name '当前团队研发 Agent' --request-id '<UUID>' --json
weacon-agent agent-config create --scope team --team-id 12 --name '团队研发 Agent' --from ./agent-source --request-id '<UUID>' --json
weacon-agent agent-config update 46 --description '检查构建失败并定位相关仓库' --json
weacon-agent agent-config update 108 --scope team --team-id 12 --default-provider pi --expected-version '<get 返回的 version>' --json
weacon-agent agent-config rename 108 --scope team --team-id 12 --name '团队评审 Agent' --expected-version '<get 返回的 version>' --json

# 精确修改已有文件；团队操作均携带相同作用域
weacon-agent agent-config files list 108 --scope team --team-id 12 --json
weacon-agent agent-config files get 108 AGENTS.md --scope team --team-id 12 --json
weacon-agent agent-config files put 108 skills/review/SKILL.md --content-file ./review-SKILL.md --scope team --team-id 12 --expected-version '<读取时的 version>' --json
weacon-agent agent-config files move 108 skills/review/old.md skills/review/new.md --scope team --team-id 12 --expected-version '<读取时的 version>' --json
weacon-agent agent-config files remove 108 skills/review/new.md --scope team --team-id 12 --expected-version '<读取时的 version>' --json
```

`get --json` 返回已保存的 `agent.defaultProvider` 和 `agent.description`。创建或更新时可用
`--description <text>` 设置描述，上限 1000 字符，传入空字符串可清除描述。更新沿用现有
配置写权限与版本检查。已安装带该入口的新版 CLI 时，可用 `weacon-cli agent-config`
执行同一命令。
`create` 可指定 `--default-provider`，省略时由 Platform 使用默认值（Claude Code）。
`update` 的 `--default-provider` 必填，支持 `claude-code`、`codex`、`traex`、`pi`、`dsh`、`antigravity`。
更新沿用配置的写权限和版本校验，默认读取当前版本。修改后新建 Agent 对话使用新偏好，已有对话继续使用原 AI Agent。
显式写入默认偏好需要支持该字段的 Platform（迁移 077）以及新版 weacon-agent CLI 和本机 broker。

写文件也可使用 `--content-file -` 从 stdin 读取原始字节（含二进制）。每次修改使用最新读取的 version，
同一版本只保护该次写入；后续操作先重新读取版本。只修改用户要求的文件，保留其他内容。
支持 Agent 根目录下任意安全相对路径，不限制扩展名；根 `AGENTS.md` 不可删除或移动。
`files get` 的二进制结果使用 `encoding:base64`，可传 `--out <不存在的文件>` 原样下载。
`files remove/move` 操作单个文件，不是目录批处理。

## 导入、导出与个人快照导入团队

```bash
weacon-agent agent-config export 108 --scope team --team-id 12 --out ./team-agent.zip --json
weacon-agent agent-config import --from ./agent-source.zip --scope personal --name '导入的 Agent' --request-id '<UUID>' --json
# 覆盖必须显式给出目标及其读取版本；检查来源完整内容和目标差异后执行
weacon-agent agent-config import --from ./agent-source --id 108 --scope team --team-id 12 --expected-version '<目标 version>' --json

weacon-agent agent-config get 42 --scope personal --json
weacon-agent agent-config import-from-personal 42 --team-id 12 --name '团队研发 Agent' --source-version '<个人配置 version>' --request-id '<UUID>' --json
```

- 个人导入团队总是生成新团队 ID 的独立快照，复制来源当时可读的 `AGENTS.md` 和全部文件资产；包括来源为只读个人引用的情况。双方此后的修改和删除互不影响，不建立软链接，
  不自动更换任何 Bot 绑定。同名由平台拒绝，不能自行改为覆盖。
- `import --from` 不带 `--id` 是新建；带 `--id` 是整包覆盖，不能把它当作默认保留远端文件
  的 apply。新建团队配置同 create 可省略 `--team-id`，覆盖已有团队配置仍须显式指定 ID。
  目录导入保留全部文件和子目录，要求根 `AGENTS.md`；本地目录名不决定目标。
- export 的输出目录/ZIP 必须不存在。ZIP 优先选择顶层 `AGENTS.md`，否则选择唯一最浅的入口目录；
  保留该目录内全部文件（含嵌套 AGENTS.md），入口目录之外的文件不导入；同深度多入口拒绝。若 ZIP 出现歧义，整理成单根 Agent 目录
  重新 validate/import，不绕过校验。
- create、导入和 fork 使用显式 UUID `--request-id`；同一逻辑请求重试复用相同 ID、内容、
  来源版本和目标，避免重复创建。用户变更请求内容后使用新 ID。

## 个人分享、引用和可编辑副本

```bash
weacon-agent agent-config share 42 --scope personal --json
weacon-agent agent-config import --share-token '<分享凭证>' --mode snapshot --name '独立副本' --request-id '<UUID>' --json
weacon-agent agent-config import --share-token '<分享凭证>' --mode symlink --request-id '<UUID>' --json
weacon-agent agent-config fork 42 --scope personal --name '可编辑副本' --request-id '<UUID>' --json
weacon-agent agent-config unlink 42 --scope personal --expected-version '<引用当前 version>' --json
weacon-agent agent-config revoke-share 42 --scope personal --json
```

仅个人空间支持 share/revoke-share、分享凭证导入和 unlink。用户提供完整分享链接时，
解析其 `share` 参数作为 `--share-token`，不把整条 URL 传给该选项，也不任意请求链接。
不将分享凭证写入仓库、日志或无关消息；只有用户要求分享时才生成、展示分享结果。

`snapshot` 是独立副本；`symlink` 是平台内的只读引用，读取来源最新内容，不是磁盘符号链接。
unlink 只移除自己的引用，不删除来源；revoke-share 阻止后续导入，不撤销已有引用。
团队配置不支持引用分享或 unlink，个人转团队使用上节的快照命令。

## 使用关系、Bot 绑定与删除

```bash
weacon-agent agent-config usage 108 --scope team --team-id 12 --json
weacon-agent agent-config bind 108 --scope team --team-id 12 --bot-id 9 --bot-version 3 --expected-version '<配置 version>' --json
weacon-agent agent-config unbind 108 --scope team --team-id 12 --bot-id 9 --bot-version 4 --expected-version '<配置 version>' --json
weacon-agent agent-config delete 108 --scope team --team-id 12 --expected-version '<配置 version>' --json
```

- 先核对目标配置、Bot 身份和使用关系。`--bot-id` 是平台 Bot 记录的数值 ID，不是飞书 App ID、
  群 ID 或 DevBox Agent ID；`--bot-version` 必须是目标 Bot 当前的 `configVersion`。
  usage 返回已绑定 Bot 的 ID/作用域/版本；目标未在结果中时，从用户提供的最新 Bot 配置或
  已授权的平台 Bot 配置页确认。现有 agent-config 没有任意 Bot 的 get 命令，不猜版本。
- 个人配置绑定自己的 User Bot，团队配置绑定同团队 Team Bot。服务端复核双方权限与版本，解绑必须匹配当前绑定。
  团队 Bot 绑定和解绑保留原有 `system_prompt`。旧版 Platform 以及个人 Bot 的 CLI 绑定和解绑会清空该字段，
  操作前确认这一结果在用户请求范围内。不能把绑定作为导入配置后的隐式步骤。
- 删除配置前查询 usage。`AGENT_IN_USE` 时报告依赖，只有用户授权解除相关绑定后才 unbind，
  然后重新检查再删除；不得自动连带删除 Bot 或其他用户的引用。

## 校验、失败和完成报告

本地校验限制：根 `AGENTS.md` 及单个资产文件各不超过 10 MiB，资产文件最多 2000 个、
合计 50 MiB，ZIP 最多 100 MiB；拒绝路径穿越、磁盘符号链接、重复路径及文件/目录冲突。
用于 Bot 的 `AGENTS.md` 另有 16000 字符限制：validate 警告不等于可以绑定，不静默截断内容。

所有 CLI 操作使用 `--json`。按返回的 `ok`、`code` 和退出码判断结果：

- 遇到 `READ_ONLY` 或 `TEAM_AGENT_READ_ONLY` 时核对作用域、团队角色和操作权限。个人引用可按请求 fork，团队操作不得切换作用域绕过限制。
- `TEAM_SELECTION_REQUIRED`：请用户在 Weacon 选择团队，或指定目标团队 ID；不要改为创建个人 Agent。
- `CONFIG_CHANGED` / `BINDING_CHANGED`：重新读取实际配置和 Bot 版本，保留草稿，核对后继续。
- `DUPLICATE_AGENT_NAME`：报告冲突；只有用户指定新名称或覆盖目标后才改变请求。
- 平台不可用、超时或未知写入结果：先核对远端状态；创建/导入复用原 request ID 和相同输入，
  普通更新/删除不能盲目重发或把未知结果报成失败后自动改写另一目标。
  使用默认团队创建后，重试应显式指定结果中的 teamId，避免用户切换团队后改变目标。

省略团队 ID 的创建需要 Platform 和 weacon-agent 均升级；旧版命令和显式 ID 继续兼容。
新 Agent 对旧 Platform 的缺少 teamId 错误应明确报告，可查询团队后显式指定 ID 重试，不猜测默认团队。

报告实际 `{scope, teamId, id}`、保存版本、文件变更和必要警告；纯删除等未返回版本的操作
只报告已确认的结果。配置保存及绑定返回 `effective: new-chat`，后续新会话使用新配置，
已运行会话保留初始化版本，不声称当前会话已热更新。当前 CLI 不提供 history/restore，
不要依据早期规划拼造这些命令。

完整文件资产需先部署全部 Platform 消费者，再更新 weacon-agent（CLI/broker 与运行端）。
存储复用既有 JSON 列的 format:2 文件包，无新 migration；存在新格式资产时不能直接回退旧 Platform。
旧 skills 数组配置继续兼容；旧客户端不能用 skills 覆盖新资产，须升级后重新 pull。
运行包落在 `~/.weacon/tasks/<taskId>/agent-runtime/files/`，保留根 AGENTS.md 和完整相对路径；
开发机缺少 `agentAssets:1` 时拒绝新资产派发，不裁剪文件。无需更新 weacon-cli supervisor 包。
