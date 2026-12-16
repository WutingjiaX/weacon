# Bot 历史对话召回：启用与验收

## 启用顺序

1. 按现有迁移发布流程审核并应用 `065_bot_context_group_environment.sql`，不要由运行时自动建表。
2. 部署新 Platform。缺少 065 时，原有聊天保持可用，新的 Bot 召回上下文不启用。
3. 在 `platform/` 对历史来源执行 dry run；确认范围后使用 `--apply`。脚本支持所选的数据源，输出只有进度统计，不输出会话正文：

   ```bash
   node --conditions=react-server --experimental-strip-types bin/backfill-bot-chat-origins.mjs
   node --conditions=react-server --experimental-strip-types bin/backfill-bot-chat-origins.mjs --apply
   ```

   回填采用固定 Chat 主键上界及每批 200 条，重复运行跳过已有来源。只登记在 Chat 创建前已存在、且明确指向相同 Task/Provider 的 Bot 入站消息；排除 `/tasks`、链接续聊和有歧义的映射。旧数据不足以证明来源的对话不会混入结果。新 Chat 在创建事务中直接登记，不依赖回填。

4. 发布并升级 `@weacon/weacon-agent`。不要求修改或发布 `weacon-cli`。Bot 已有 Chat 在下一普通 turn 恢复当前上下文；Agent 重启后也通过该链路恢复。

## 使用

```bash
weacon-agent bot-context list --limit 50 --order desc --json
weacon-agent bot-context list --query '支付重构' --since '2026-09-01T00:00:00+08:00' --json
weacon-agent bot-context download --chat CHAT_ID_A --chat CHAT_ID_B --json
```

列表查询只读数据库，包含需求/群名称、Chat ID/标题、创建时间、Provider 和 session 元数据是否存在。默认创建时间倒序，以时间和 Chat ID 稳定分页；`nextCursor` 必须配合原筛选条件使用。时间输出为 UTC ISO 字符串，`since` 包含边界，`until` 不包含边界。名称搜索不读取会话正文。

下载只处理指定 Chat 的主原生 session。文件位于当前 Chat 选定的工作目录（Task worktree 内）的
`.weacon-context/bot-history/<消费ChatId>/batch-*/`，包含 manifest 和逐 Chat 的 session.jsonl。
默认并发 3，可设置 1–8。CLI 对每项返回独立结果，验证 SHA-256 后才发布；部分失败退出码为 1。
manifest 包含来源、Provider、快照时间、大小、hash、路径与错误，不包含原文。
目录 0700、文件 0600；工作目录位于 Git 仓库内时增加对应路径的本地 info/exclude，不改仓库 .gitignore。
再次下载时懒清理当前 Chat 七天前的批次；Chat 删除清理消费副本，Task 归档/删除随 worktree 回收。
远端临时快照主动清理失败时由既有导出 TTL 回收。

## 正文搜索与快照核对

先部署支持 grep 的 Platform，再升级消费与来源 Agent；无需新 migration 或 weacon-cli 更新。
旧来源机器会在 coverage 中报告 unsupported-agent，list/download 原有调用继续兼容。

```bash
weacon-agent bot-context grep --pattern '压缩' --pattern '模型' --match any --ignore-case --json
weacon-agent bot-context grep --search-id SEARCH_ID --json
weacon-agent bot-context grep --pattern '压缩' --pattern '模型' --match any --ignore-case --cursor NEXT_CURSOR --json
weacon-agent bot-context download --session SESSION_ID --provider codex --chat CHAT_ID --snapshot-id SNAPSHOT_ID --json
weacon-agent bot-context grep --search-id SEARCH_ID --cleanup --json
```

先读片段筛选 session，再下载原快照核对。all 为同一条消息包含全部词；默认只搜用户/助手可见正文，
工具输入输出需显式 role=tool/all。since/until 是 Chat 创建时间；query 仍筛名称。
每页每 session 最多 3 片段，hasMore 时原筛选条件配合 nextCursor 续扫。
coverage 是本页已发现/完整扫描/失败数量与已扫描字节，不把未扫描、离线、旧 Agent 或记录缺口算成无命中。

平台搜索状态保留 15 分钟，绑定当前 turn；平台重启/过期明确返回 410。搜索/结果/下载逐次复核权限。
指定 snapshot-id 禁止替换成新原文；需刷新时显式重新 grep 或去掉 snapshot-id 下载最新版本。
源快照由已有导出 TTL 回收，显式 cleanup 在无其他续页引用时立即清除。搜索持有的快照在下载后保留供后续读取，活跃下载逐块续期以保护大文件。

验收补充：五 Provider 的中文和 JSON 转义、all 的消息边界、工具 opt-in、平台资料去重；
跨来源部分失败、分页条件变更拒绝、旧 turn/撤销权限拒绝；活动原生文件追加后，命中仍能下载到搜索时的 SHA-256 相同快照；
损坏/未写完/超大记录明确报告缺口，超过预算能继续，不阻塞健康检查。
TraeX 验收使用真实 history_mutation 格式；未闭合标签保持有界解析；取消先于初始化到达时不生成快照。
仓库根目录与 Platform 的 pnpm test 均自动先构建 Agent，干净检出无需手工准备 dist。

## 验收要点

- 在两个群分别由同一个 Bot 创建 Chat。第三个 Bot 对话能够先查清单、再下载相关 Chat；来源可位于不同 DevBox。
- Bot 私聊可以作为召回入口，但私聊历史不进入跨群资料清单。Bot 来源 Chat 从网页续聊仍保留入口。
- 普通平台新建 Chat、同需求的其他平台 Chat、另一个 Bot 的历史不会获得该 Skill 或进入结果。
- Owner 只能召回其有需求团队访问权的资料；协作者同时要求 Bot 允许协同、本人和 Bot Owner 都有目标需求访问权。跨团队协同关闭时进一步限定来源团队。第三方 Bot/未知身份拒绝跨群召回。
- 每次下载操作及每个传输块均重查权限。网页续聊发起人从逐消息归因读取，Bot 消息从 Inbox/队列读取，不借用 DevBox owner。Task 内无效 token 不回退宿主控制身份。
- 召回 token 固定绑定创建时的 turnId；旧轮次或普通 Task token 不能继承后续 Owner 的 scope。Codex/TraeX 在 Bot 普通 turn 前更新当前 Chat 的进程，使工具环境取得新 token，仍恢复同一原生 session。
- 运行中 steer 引入新发起人时保守撤销本轮召回能力，下一普通 turn 重新建立，避免沿用原发起人的权限。首版不支持从该混合轮次继续召回。
- Skill 只注入名称、描述和包内 SKILL.md 路径；原文按需读取。它不参与全局 Composer 自动扫描，不修改共享 Provider Home。
- 旧 Agent 忽略可选上下文字段，原聊天继续运行；新 CLI 在旧平台或没有当前 Bot scope 时明确报错。

本入口使用专门鉴权。已有 `/api/public/chat-session-exports` 的持链接可下载规则保持原状，不能把 Bot 入口的权限过滤视为对既有公开下载策略的收紧。
