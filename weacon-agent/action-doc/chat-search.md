# `chat-search`

## Bot 正文 grep（2026-11-17）

团队 Orchestrator 在其授权的 Task 和 Chat 集合中复用此正文提取模式。
Platform 在快照、扫描和结果披露时复核来源 DevBox、托管来源（如有）、目标授权版本及原生会话身份，
仅返回 user/assistant 片段。Orchestrator 的签名游标绑定团队、来源 DevBox、来源 Task（如有）、发起人、
授权版本和查询条件，并保留同一快照的字节与记录位置。游标有效期为 15 分钟。
Bot 的调用身份由各自独立的 Platform 入口负责核验。

现有全局搜索 v1 不变。新增 `mode:'bot-context-grep'`，复用同一个只读 action、
两路传输的 ephemeral/消费即清理和本地 audit 脱敏，不新增 action、callback、执行记录或通知。

Platform 先以 `{mode:'bot-context-grep',probe:true,patterns:['weacon-grep-probe']}`
探测 `result.grepVersion===1`；探测不带用户词或会话身份，不支持时显式报告旧 Agent，
不把真实搜索词发给旧版本。消费 Agent 与来源 Agent 均需更新，先部署 Platform；CLI 包无变更，无 migration。

实际 payload 为：

```json
{
  "mode": "bot-context-grep",
  "chatId": "chat-00000001", "taskId": "task-00000001",
  "sessionId": "session-00000001", "provider": "codex", "exportId": "UUID-v4",
  "patterns": ["压缩", "metadata"], "match": "any", "ignoreCase": true,
  "role": "visible", "limit": 3, "offset": 0, "record": 1
}
```

- 只读已有 `chat-session-transfer download-*` 的 ready 快照；拒绝调用方路径，校验 exportId、Chat、Task、session、provider 和到期时间。打开时验证真实路径、文件属性、inode 与声明大小。
- `patterns` 为 1–8 个非空、无控制字符的字面字符串，每项最多 200 Unicode 字符；不执行 shell/正则。默认 match=any、ignoreCase=false。all 要求同一个正文包含全部词。
- role=visible（默认，仅 user/assistant）、user、assistant、tool、all。五种 Provider 的原生 JSONL 使用各自消息提取器：Claude user/assistant、Codex response_item、TraeX response_item/history_mutation append、Pi message、DSH 主 session native-event。默认不搜系统/developer、reasoning、协议元数据、重复 event_msg、已识别的 Weacon/飞书注入资料；工具输入输出只在 tool/all 下参与。
- 返回 `{grepVersion:1,hits,snapshotId,snapshotAt,sha256,scannedBytes,hasMore,nextOffset,nextRecord,nextSkipRecord,partialReasons}`。hit 包含 role、最多约 602 字符的 snippet、matchedPatterns、`location:{record,textField}`、由 export/位置生成的稳定 hitId；Platform 补来源及 sessionId/provider/chatId。
- offset 为快照字节位置，record 为 1 起始原生行号，skipRecord 只由上页 nextSkipRecord 继续携带。每条原生记录最多返回一个片段。分页继续相同快照、条件和原文位置，不重复已返回记录。
- 单次源端扫描约 2 秒、32 MiB；单行解析最多 2 MiB，超过的行标记 oversized-record 并跳过，不影响后续行。巨大原始行跨预算时返回 skipRecord 游标，继续跳过到行尾，内存保持有界。损坏/未写完行报告 invalid-or-incomplete-record；这些都是资料缺口，不能声称无匹配。该限制仅用于搜索解析，不限制原文下载。

Platform `/api/agents/bot-context` 提供 grep-init/status/results/cleanup，CLI 默认自动轮询，
超时返回 searchId 可继续。每页最多 100 片段、每 session 最多 3 条；暂停位置由 nextCursor 继续。
每页最多 100 个已扫描/失败会话、128 MiB 扫描预算和约 2 分钟；完整候选范围按既有列表上界游标继续，
扫描在源机器执行，Platform 仅接收片段和描述符。每个搜索串行调度，多个搜索独立并发（每来源 turn 最多 2 个，平台最多保留 64 个）。
分页游标是服务端不透明 searchId，绑定源 Agent/Task/Chat/provider/turn 和完整搜索条件；
重试同一续页返回同一个 searchId。覆盖统计按当前页输出，并列出明确的失败原因，
不支持的旧 Agent、离线、文件缺失和超时不能记成没有命中。

搜索状态/片段保留在当前 Platform 进程内 15 分钟，每分钟回收；活跃快照下载逐块续期。进程重启或过期返回 410。
源端快照复用既有 24 小时 TTL。显式 cleanup 取消搜索并回收无其他续页引用的快照；
搜索清理携带 download-cleanup 的 revoke:true，源端保存身份绑定的取消标记，阻止迟到 init 复活。标记仅含元数据并按既有 TTL 回收。
选中的搜索快照由搜索持有，下载后保留供其他命中及续页读取；普通非搜索下载仍按原链路清理。清理失败由导出 TTL 兜底。
每次结果读取和下载重新校验同一 Bot/当前发起人/目标权限，扫描返回后也复核后才保存片段。

注入标签采用线性字符扫描，畸形/未闭合属性不会触发正则回溯；当前请求只从非历史包装层提取。

代码：`session-grep.ts`、`session-grep-text.ts`、Platform `module/bot-context/grep*.ts`。

## 功能与契约

面向平台全局搜索的同步、只读 action。仅扫描 Platform 已授权名单内的原生聊天 session 完整 JSONL 文件；用户/助手正文、工具输入与输出、协议字段均可命中。不解析或预先提取正文，不建立内容索引，不扫描 worktree、配置目录或用户提供的任意路径。

已有 `file-search` 只搜索名称/路径，使用虚拟文件根与异步 callback，不能合理承载聊天内容和逐 Chat 授权名单，因此新增独立 action。

payload：

```json
{
  "query": "定时任务",
  "sessions": [
    {
      "chatId": "chat-00000001",
      "taskId": "task-00000001",
      "sessionId": "session-00000001",
      "provider": "claude-code"
    }
  ],
  "limit": 40
}
```

- `query` 必须为非空字符串，最多 200 个 Unicode 字符；不接受控制字符或换行。按大小写不敏感的连续字面子串匹配，保留查询两侧空格；正则和 shell 特殊字符无特殊意义。
- `sessions` 必须为数组，最多 400 项，允许空数组；各 ID 限 8–128 个 ASCII 字母、数字、`_` 或 `-`，`chatId` 不得重复。`provider` 为 `claude-code | codex | traex | pi`。
- `limit` 为 1–100 的整数，默认 40；每个 Chat 最多返回 3 条不同原始行。
- 非法输入返回 `{ok:false,type:'chat-search',error:'chat-search: ...'}`，不静默缩小范围或修改 query。

成功 result：

```json
{
  "searchVersion": 1,
  "matches": [{ "chatId": "chat-00000001", "lineNumber": 12, "snippet": "…工具输出中的定时任务…" }],
  "truncated": false,
  "scannedSessions": 1,
  "missingSessions": 0,
  "elapsedMs": 15
}
```

- `lineNumber` 是原始 JSONL 文件从 1 开始的行号，不承诺对应可见聊天气泡；点击结果定位到 Chat，由 UI 展示原始行号。`snippet` 为匹配前后各最多 80 字符及查询文本（上限约 360 字符），可能包含原始 JSON 转义；控制字符被替换为空格。
- 结果按授权名单顺序、原始文件行序输出。一个原始行内多处命中只返回一条。
- `scannedSessions` 为已完成搜索或已达到每 Chat 结果上限的 session 数；rg 确认无命中的文件直接计入，有命中文件需流式找到片段后才计入。缺失/不可读、资源上限跳过及超时未完成的不计入。
- `missingSessions` 表示没有可用原生文件或打开失败的会话数；定位阶段触发总时限时未检查的会话不会被谎报为缺失。
- `truncated:true` 表示结果受限或部分内容不可用，附 `partialReason`（可多项、逗号分隔）：`missing-sessions`、`unreadable-or-changed-session`、`unsafe-or-unreadable-session`、`unreadable-session-directory`、`changed-session`、`deadline`、`directory-limit`、`byte-limit`、`output-limit`、`per-chat-limit`、`result-limit`、`busy` 或 `search-failed`。
- 命中每 Chat/全局上限时保守标记截断，不为确认是否存在第 4/第 101 条额外扫描。零命中且 `truncated:true` 不能显示为“全部内容均无匹配”。
- 旧 Agent 对未知 action 返回 `ok:false`/`unknown action type`；Platform 将其识别为需要升级。Platform 先用固定探测词和空 `sessions` 验证协议，按 Agent 版本与进程身份缓存 30 秒，确认支持后才发送用户查询，避免旧 Agent 把未知 action 的查询记入日志。仅 `searchVersion:1` 可按本契约消费。

## 执行形态与资源限制

同一次请求直接返回终态，不创建异步任务或 callback。全机最多同时执行 2 次；额外请求立即以 `busy` 返回部分结果。每次约 4 秒总时限、最多 40,000 个目录项、已打开文件快照大小合计最多 2 GiB、最多 400 个文件句柄。资源受限时明确返回 partial，不无限排队。

反向 SSE 在持久化接收状态、确认 accepted 并保存游标后，独立执行 `chat-search`，继续消费停止、插入等控制指令。重复投递仍按 inbox 的 running/completed 状态去重；搜索结果沿原有 result 事件回传，Platform 继续等待终态，不将 accepted 当作搜索完成。其他 action 保持既有串行执行顺序；直连 HTTP 和 WS 的请求、响应协议不变。

优先用 `rg --mmap --fixed-strings --ignore-case --files-with-matches`、最多 2 个线程预筛。通过参数数组传 query，禁止 shell 拼接；通过 mmap 避免为巨型单行扩张堆缓冲，不输出原始长行。Linux/macOS 将已验证文件描述符继承给 rg，固定读取 inode，输出仅受控 fd 名称（最多约 32 KiB）。无 rg 或不支持 fd 路径的平台自动使用同一流式扫描，无额外依赖。

片段读取使用固定 64 KiB 缓冲和有限的跨块上下文，不将文件或巨大 JSONL 行整体读入内存。匹配在后半行或 UTF-8/查询跨块时仍可找到。文件打开时固定当前字节长度，片段扫描仅读取此前缀；追加内容下一次查询可见，观察到文件大小变化会返回 `changed-session`。rg 预筛不是事务快照，活动文件的结果为尽力而为。原生文件中不合法/尚未写完的 JSON 仍可按原始文本匹配。

## 安全约束

- Platform 负责查询前完成用户、Task、Chat、团队和 DevBox 权限验证，只发送当前调用者可枚举的 session 列表；Agent 不接受调用方提供的路径。
- 沿用原生 locator 的 Provider home、文件命名、目录层级与 legacy home 兼容规则。搜索使用异步只读定位器；不调用会创建目录、同步 auth/config/skills 的 `*HomeForSession` 初始化函数。
- 普通文件必须位于对应受控 `projects` / `sessions` 根内。允许既有需求 Task 的 `sessions → ~/.weacon/feature/<数字ID>/provider-sessions` 受控链接；拒绝普通 task home、内容目录、文件的越界软链。不递归跟随目录软链。
- 打开前后校验 realpath 与 inode，使用 `O_NOFOLLOW`，后续由固定文件句柄扫描。只返回 Chat ID、原始行号和有界片段，不返回宿主机绝对路径。
- 原始内容可能包含工具输出中的敏感文本，只能发送给该 Chat 的授权读者；Platform 不得将 query、授权 session 名单或片段写入持久 action 审计/执行记录/通知。

## 执行记录与通知

该 action 是高频只读 UI 查询，无业务执行结论：不写 Platform action trace、不派生通知、不发送 durable callback。直连走 ephemeral dispatch，反向 SSE/WS 的查询与临时结果在消费或超时后清理，过期清理补偿进程退出造成的遗留，迟到和重复结果不重新填入终态行；本地 audit 脱敏 query、session 名单、错误详情和结果片段，仅记录有界统计。不写 session、配置、索引或内容缓存。

过期清扫复用 [反向分块传输的待清理索引](./chat-session-transfer.md)，按主键清除查询及结果正文。

## 上下游依赖

- 上游：Platform 全局搜索按权限生成 session 名单，按 DevBox 并行调用并合并。
- 实现：`weacon-agent/src/actions/chat-search.ts`；定位器 `chat-search-locator.ts`，rg 预筛/片段流式扫描 `chat-search-scan.ts`。
- 分发：`weacon-agent/src/actions/index.ts` 的 `chat-search` 分支。
- 下游：只读各 Provider 主 session 原生文件，不包含未在授权名单列出的 subagent sidecar 或附件文件。

## 本地终端会话（2026-11-12）

2026-11-14 起同样接受已登记的本地 TraeX 来源，按 locator 校验
`TRAE_HOME/cli/sessions`；复用现有 TraeX 扫描器，不回退创建托管 Home。

每个已授权 session 可增加 `localSession:{locatorId,providerHomeKey,sessionId}`，通过私有注册表校验 Home、原生身份和 inode 后，继续复用原扫描与片段预算。定位失败显式返回 partial，不回退到托管 Home，也不读取调用方提供的绝对文件路径。

本地登记和生命周期元数据走独立鉴权业务 API，不新增 Action trace 或 callback；原生正常完成可携带完成标识及最终回答，复用平台原有完成通知。通知发送失败由本地持久队列重投，本地卡片只提供查看入口，不开放续聊；已有 Action 的执行记录与通知语义保持不变。协议、升级顺序及来源边界见 [本地终端接入](../../docs/guidance/local-terminal-chats.md)。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-12 | Orchestrator 支持机主从本机终端检索，游标绑定来源 DevBox 及授权版本。 |
| 2026-12-09 | 团队 Orchestrator 复用可见正文 grep 和快照传输，行数与段落保留原边界。 |
| 2026-12-02 | Platform 反向队列通过待清理索引筛选并分批清除过期查询和结果。 |
| 2026-11-17 | 新增 Bot 正文 grep 模式、五 Provider 提取、同快照续扫与下载、权限复核、异步平台任务及缺口统计；现有全局原始行搜索保持不变；覆盖 TraeX mutation、线性标签解析和取消先于 init 的源端隔离。 |
| 2026-11-16 | 本地来源增加 Pi，沿用受控 locator 与已有只读协议，不创建托管 Home；原执行记录和通知语义不变。 |
| 2026-11-14 | 本地来源扩展到 TraeX，沿用受控 locator、原有搜索协议及权限边界。 |
| 2026-11-12 | 接入本地终端会话的私有 locator 与只读边界，复用现有核心链路；详见本地终端会话章节。 |
| 2026-10-21 | 反向 SSE 在确认接收后独立执行搜索，避免连续慢查询阻塞停止等控制指令；保留 inbox 去重、重启恢复及结果补发语义。 |
| 2026-10-21 | 新增已授权原生会话全文件搜索；支持四 Provider、rg/流式降级、长行有界片段、时间/资源上限及显式部分结果。 |


### 本地 Pi 来源（2026-11-16）

已登记的 Pi session 同样通过私有 locator 校验原生存储根、session header 和 inode，
只读搜索/下载/引用复用既有扫描、snapshot、chunk/hash，不创建 Task-local Home。
普通托管运行、native 删除及 fork 不因此开放。无新增 payload/callback、执行记录或通知。
