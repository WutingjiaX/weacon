---
name: workspace
description: 查建需求、免插件关联 Meego、建 Task 关联需求。
---

# Weacon 需求和 Task

在本机终端或机主本人的私有 Task 对话中操作，团队观察者只能查看。
团队 Orchestrator 在 `requirement list` 和 `requirement create` 后加 `--orchestrator`，
按来源授权和发起人身份操作。普通 Bot、共享对话或协作对话不能代用机主权限。

## 查询、建需求和关联 Meego

```bash
weacon-agent requirement list --team-id 55 --json
weacon-agent requirement create --team-id 55 --name '修复构建缓存' --description '定位缓存未命中原因' --json
weacon-agent requirement create --team-id 55 --meego-url "$MEEGO_URL" --name '修复构建缓存' --description '定位缓存未命中原因' --associations-json '{"业务线":"研发效能"}' --json
weacon-agent requirement link-meego --team-id 55 --requirement-id 123 --meego-url "$MEEGO_URL" --json
```

1. 使用用户指定的团队。接受 `meego.feishu.cn` 和 `meego.larkoffice.com` 的 HTTPS 工作项详情链接。
   直接录入只解析 URL，不访问 Meego，不需要插件、Token、企业邮箱或工作项读取权限。
   不向 Meego 写入。手填关联仅表明用户提供了该链接，不能证明工作项存在或当前用户有权访问。
2. `list` 返回团队需求和 `associationFields`。按项目、类型、工作项 ID 查重。
   对已关联工作项只传 URL 即可复用，已有名称和描述不会被覆盖。不要把工作项编号当成 Weacon 需求 ID。
3. 新建时传入需求名称（1–128 字）、可选描述（最多 2000 字）。可从用户已提供的资料整理，
   信息不足时向用户询问。根据 `associationFields` 的 `name` 和 `required` 填写团队关联字段，
   通过 `--associations-json` 提交字符串键值对，每项最多 500 字。缺少信息时按
   `REQUIREMENT_FIELDS_REQUIRED` 返回的 `missingFields` 一次补齐，禁止编造工作项内容。
4. 给已有 Weacon 需求补关联时使用 `link-meego`，只传团队、需求 ID 和链接。冲突时停止，
   不覆盖已有绑定。返回 `requirementId`、`requirementUrl` 和 `requirement.meegoSource`。
   `manual` 表示手填，不参与按 Meego ID 选择飞书通知群。`api` 表示来源已通过 API 查询。

## 创建工作区

```bash
weacon-agent task create --team-id 55 --name '排查缓存' --requirement-id 123 --devbox "$DEVBOX_ID" --repo app:main --json
weacon-agent task create --team-id 55 --name '排查缓存' --meego-url "$MEEGO_URL" --requirement-name '修复构建缓存' --requirement-description '定位缓存未命中原因' --json
```

- 指定需求 ID 或 Meego 链接二选一，均需团队 ID。使用链接新建需求时，
  `--requirement-name` 和 `--requirement-description` 填需求信息，`--associations-json` 填团队字段。
  `--name` 和 `--description` 只描述 Task。关联后团队成员可只读查看该 Task 下的对话历史。
- 未要求关联时可省略。省略 `--devbox` 使用调用机。空仓库创建空工作区。
  `--repo 名称:基准分支` 可重复，或用 `--repos-json '[{"name":"app","branch":"main","targetPath":"./src"}]'`。
  指定已登记的仓库并保持顺序。`--feature-id` 是新分支名。
- `accepted` 仅表示开发机已接收。用 `taskId`、`taskUrl` 核对工作区和初始化结果。
  在已有 Task 中创建 Chat 见 [对话说明](weacon-chat.md)。审批派单见 [派单说明](orchestrator.md)。

写命令支持 `--request-id <uuid>`，省略时自动生成。自动化应事先生成并持久保存。
网络超时或响应未知时只用原参数和原 UUID 重试，平台返回原记录和当前状态。
收到 `accepted` 或 `unknown` 时等待原 Task 的回调，失败时在原 Task 上处理，不换 UUID 重建。
使用新命令前先部署迁移 085 和新版 Platform，再升级调用端 Agent。旧平台拒绝时不得降级为插件查询。
