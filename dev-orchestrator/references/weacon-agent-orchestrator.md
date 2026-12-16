# Weacon 调用与恢复

## 运行条件

每轮先遵守 [固定 Weacon 执行机](../SKILL.md#固定-weacon-执行机)。示例由已配置的执行机运行。此处的命令展示脚本内部调用，不能另行重复投递。

远端优先使用工具的独立 stdin。若仅支持命令字符串，先用 JSON 序列化器把输入编码为一行，放在带单引号的 here-document 内。保留换行转义，不能使用命令替换、未引用的分隔符或 `eval`。例如查本群进度时，实际 ID 从可信元数据和本群台账取得。

```bash
export PATH="$PWD/scripts/bin:$PATH"
cd dev-orchestrator/scripts || exit 1
exec node ./orchestrate.mjs status <<'WEACON_INPUT'
{"group_id":"oc_example","request_message_id":"om_followup"}
WEACON_INPUT
```

发卡、查进度、回调和恢复都使用原执行机账号和 `~/.weacon/dev-orchestrator/` 私有台账。不要导出控制凭据、复制台账、切换 Home 或使用临时脚本副本。即使前一轮已经检查过，回调也必须沿用同一执行入口。

飞书收发、`approval-card` 验签和 `send_to_user` 留在数字员工环境。执行 DevBox 机主的私聊工单仍由平台 Bot 发送，两种应用的 open_id 不可混用。普通 Agent 派单无需将目标 DevBox 分享给数字员工。

## 群审批前查重与创建需求

依赖 Platform 迁移至 085、队列协议 12 和支持免插件录入、`--orchestrator`、`--requirement-id`、`plan-agent` 与 `--approval-version` 的调用端。以下命令由脚本执行，不要另行重复调用。

```bash
weacon-agent requirement list --team-id "$WEACON_ORCHESTRATOR_TEAM_ID" --orchestrator --json
# 仅确认不存在相同工作项时执行
weacon-agent requirement create --team-id "$WEACON_ORCHESTRATOR_TEAM_ID" --orchestrator --meego-url "$MEEGO_URL" \
  --name "$REQUIREMENT_NAME" --description "$REQUIREMENT_DESCRIPTION" \
  --associations-json "$ASSOCIATION_VALUES" --request-id "$REQUIREMENT_REQUEST_ID" --json
```

`requirement` 从本群候选中选择主工作项。仅接受 `meego.feishu.cn` 和 `meego.larkoffice.com` 的 HTTPS 详情链接。忽略末尾斜杠、查询参数和片段，按团队、项目、类型、工作项 ID 核对 `requirements[].meegoUrl`。多个不同候选必须给出已确认的主链接。每份计划只绑定一个 Weacon 需求。

- 查重未命中才需要 `requirement_name` 和团队设置的必填 `association_values`。可选 `requirement_description` 和团队字段按实际提供。缺失时先补充，不获取 Meego 插件授权，不发送未填写的名称。
- 脚本在首次发送前保存完整参数和 UUID，结果未知时只重放原参数，不因后续文本改变冻结内容。旧请求只有 URL 且未确认成功时，先查已有关联，不用旧请求重新导入。
- 已存在时跳过创建。未命中时用原申请 UUID、URL 和字段创建，再从团队清单核对 ID 与链接。查重失败不视为未命中。不要向 Meego 写入，也不要修改需求的群绑定。
- 若创建超时，用原群和原消息执行 `status`，再用原参数重试 `requirement`。每次先查重，已存在的关联直接复用。未确认回执时保留 `unconfirmed`，不发卡。需求已确认但尚未生成卡片时返回 `requirement_ready`。
- `prepare` 沿用需求记录。直接提供主链接时也会在生成卡片前完成相同的查重与创建。未经绑定的旧卡只可查询或结束，需用新消息重新审批后才能发起新派单。

## 通过 Agent 配置选择工作区

```bash
SOURCE_DEVBOX="$WEACON_ORCHESTRATOR_DEVBOX_ID"
weacon-agent orchestrator agents --team-id "$WEACON_ORCHESTRATOR_TEAM_ID" --json
weacon-agent chat targets --devbox "$SOURCE_DEVBOX" --json
```

`agents` 沿用 `--cursor` 读至 `nextCursor=null`。用 `id`、`name`、`description`、`ownerName`、`ownerMemberId` 和 `workspaceMode` 规划。`ownerName/ownerMemberId` 标识 Agent 的配置负责人，脚本用它们复核配置归属。审批人按本次执行机器确定。每一页的 `sourceDevboxId` 必须等于上面的固定值，不能用返回值动态选择来源。脚本在创建需求、创建总 Chat 和逐项派单前重新检查来源、在线状态和总 Task。开发机分享和直接操作 Task 的授权只适用于相应入口。

以下为 Weacon 团队共享资料查询，不改变来源设备。`discover` 在有可见候选时还会分页读取 `weacon-agent orchestrator list --team-id "$WEACON_ORCHESTRATOR_TEAM_ID" --json`，用于补充资料。只有 `descriptionStatus=ready` 才有可读的 `~/.dot.md`。该清单和 `agents[].devboxes` 都不代表 Agent 的完整配置。即使它们均为空或出现 `deviceWarning`，仍可直接按 Agent 派单。不能绕过设备分享读取机器文件。

`prepare` 先对每项执行只读预览。补充派单同时传原 `--parent-chat` 及 `--from-request` 或 `--task`，指定机器带同一对机器参数。保存返回的 `approverName`、`approverMemberId` 和 `approvalVersion`。禁止手填机主或把版本写进群消息。

```bash
weacon-agent orchestrator plan-agent --team-id "$WEACON_ORCHESTRATOR_TEAM_ID" --agent "$AGENT_ID" --requirement-id "$WEACON_REQUIREMENT_ID" --json
```

发起人批准后先用 `requirement list` 复核原关联，重新预览核对同一版本和机主，再执行以下写操作。此时不能重新创建需求或更换需求 ID。

```bash
weacon-agent chat create --devbox "$SOURCE_DEVBOX" --task "$WEACON_ORCHESTRATOR_TASK_ID" \
  --provider codex --title "$TITLE" --request-id "$ROOT_REQUEST_ID" --json
weacon-agent orchestrator dispatch-agent --team-id "$WEACON_ORCHESTRATOR_TEAM_ID" --agent "$AGENT_ID" --approval-version "$APPROVAL_VERSION" \
  --requirement-id "$WEACON_REQUIREMENT_ID" --parent-chat "$ROOT_CHAT_ID" \
  --request-id "$ITEM_REQUEST_ID" --stdin --json < "$APPROVED_INPUT"
```

总 Chat 沿用来源机和指定 Task，使用 Codex 作为空记录的 Provider。平台检查其可用性，创建时不启动模型。父子关系只出现在调用链中，沿用原可见性。

平台在预览时按配置选机。`new` 校验机器权限、在线状态、仓库和 Provider，`bound` 使用已绑定且关联同一需求的 Task。平台在接受派单时再次核对机器和机主，版本不符不发工单。只有该机主同意后才能新建关联需求的 Task 或在已有 Task 建聊。仓库模板、可用机器或绑定不符合要求时，按实际错误和原请求回执反馈。不要用普通 `orchestrator create/send`、`chat send` 或直接 @Agent 代替机主审批。

## 复用研发 Task 并新建独立对话

`history` 只列出本群同一 Weacon 需求的计划和派单 ID。它不刷新远端进度。按引用选定 `parent_biz_id` 后用 `status` 核实原任务。原单用于定位工作区，不决定本轮群审批人。按 [本轮发起人规则](../SKILL.md#1-从本群上下文整理一份需求) 重新取新消息 ID 和发起人的同应用 open_id。审批卡只是派单申请，真正创建新 Chat 仍要等机主同意。

```bash
# 同一条调用链上的补充项。旧派单 UUID 仅用于定位工作区，新派单 UUID 独立生成。
weacon-agent orchestrator dispatch-agent --team-id "$WEACON_ORCHESTRATOR_TEAM_ID" --agent "$AGENT_ID" --approval-version "$APPROVAL_VERSION" \
  --requirement-id "$WEACON_REQUIREMENT_ID" --parent-chat "$ROOT_CHAT_ID" \
  --from-request "$PREVIOUS_ITEM_REQUEST_ID" --request-id "$NEW_ITEM_REQUEST_ID" --stdin --json < "$APPROVED_INPUT"
```

- `--from-request` 必须指向相同团队、入口、Weacon 操作账号、Agent、Agent 配置负责人、需求和父 Chat 的已成功派单。这里校验的是平台派单身份，飞书群里提出本轮变更的人可以与首轮不同。仅使用完整 UUID。可见时同时传 `--task "$PREVIOUS_TASK_ID"` 核对身份。无权查看对方 Chat 时不猜链接。已明确指定完整 Task ID 的独立申请也可单用 `--task`，仍须携带 `--requirement-id`。
- `new` 模式只能复用 Agent 配置负责人 名下、位于 Agent 配置机器池内的同需求 Task。`bound` 模式只能使用已绑定的同一个 Task。原机必须在线、授权仍有效、工作区就绪。审批只对本次有效，不改变工作区配置或授予旧 Chat 访问权限。
- 新对话使用原 Task 当前工作区，不复制文件、不恢复旧分支、不续接旧 session。新首轮只包含本次已批准的输入。为同一工作区安排修改前核对其他在途任务，避免并发覆盖。
- 原单未成功、目标冲突或旧版拒绝时保留原请求，禁止降级为自动选机或新建 Task。若确需另建，先请发起人确认，另起审批并填写 `newTaskReason`。旧卡不会自动改派。

## 指定机器

此处只选择研发工作区，命令仍由固定执行机发起。仅在本轮发起人明确指定某台 DevBox 时，才给该任务项追加 `devboxId` 与 `targetVersion`。必须从目标 Agent 的同一条 `devboxes[]` 记录取值，并由 `list` 确认该机在线。脚本会在 `dispatch-agent` 增加配对的 `--devbox` 和 `--target-version`。缺少授权、目录不可读、指定机器不可用或版本变化时停止，不擅自转为自动选机。旧卡已指定的机器继续受原约束。

## 回执与恢复

```bash
weacon-agent chat receipt --request-id "$ROOT_REQUEST_ID" --json
weacon-agent orchestrator receipt --team-id "$WEACON_ORCHESTRATOR_TEAM_ID" --request-id "$ITEM_REQUEST_ID" --json
```

- `pending_approval` 表示正在通知或等待机主，审批窗口 24 小时。`approved_pending_dispatch` 表示已同意待派发。
- `selecting / creating / initializing` 表示准备工作区。`queued / dispatching / accepted` 只说明排队、派发中或已接收。`running` 才能报告正在执行，`succeeded` 表示该轮成功。`started.observedAt` 是首次查到运行或成功的时间。没有人工验收不能标记 done。
- `rejected / approval_expired / approval_failed / failed / cancelled` 根据实际错误报告。`unknown / dispatch_unknown`、超时、无回执保留原 ID，只查不重发。`not_submitted` 表示脚本尚未尝试该项。
- 同一需求源消息只生成一份计划。进程中断先执行 `status`。待审批的 `draft` 是原始冻结卡，仅当没有登记消息 ID 且已确认原卡从未投递时，才能按原流程校验发送。已投递只补登记。
- 若已记录同意且有未尝试项，在确认原处理进程已结束、授权和计划仍有效后，用 `group_id` 和 `biz_id` 执行 `recover`。它核对总 Chat 的原回执，仅补交未尝试项。已经尝试但结果未知的项不自动重投。结果中有 `card` 时可按需要补更新原卡。
- 如果 Agent、审批人、工作区模式、任务范围或明确指定机器的版本及说明变更，停止旧计划，保留已提交项，重新确认差异并发起增量审批。找不到本地台账时仅依据本群记忆查询已有回执，不重建审批或冒认点击。
- 跨 Owner 派单按审批时关联的团队需求和当前权限返回 `taskId/chatId/chatUrl`，不依赖 `devboxId`。链接供查看对应轮次，不授予设备、检索、续聊权限。`chatLinkError.code=CHAT_LINK_RESTRICTED` 只说明回执不能展示链接，按原 `status` 报告执行进度。旧平台可能直接省略这些字段，不能据此推断权限或工作区状态。
