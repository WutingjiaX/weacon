# `chat-resource`

## 临时对话附件（2026-11-20）

临时 Chat 的所有 operation 由 Platform 增补 `taskId` 与
`temporaryChat:{generation:number,mainChatId?:string}`，Agent 分派层校验当前 manifest。
附件仍按独立 chatId 保存于既有资源根；reset-temporary 等待已接收资源操作退出后，
连同旧 Chat 的全部资源一并清理。迟到上传、读取及缺少代次的退役 Chat 请求被拒绝，
不会复活旧资源。普通 Chat 的 payload/result、容量、执行记录与通知语义保持。
需先部署 Platform 再升级声明 temporaryChatByChat:1 的 Agent；weacon-cli 无变化。

## 功能与契约

Provider 无关的对话附件资源 action。Platform 通过同一个 action 将浏览器上传的文件分块写入 DevBox，并代理历史消息的附件读取和未发送资源删除。图片是带内容嗅探、尺寸信息和原生视觉输入能力的特殊附件。资源根固定为 `~/.weacon/tmp/resource/<chatId>/`，调用方只能提交受限的 `chatId` / `resourceId`，不能控制绝对路径或最终文件扩展名。

payload 由 `operation` 区分，所有 operation 都必须包含 `{ chatId, resourceId }`：

- `upload-init`：另含 `{ fileName, mimeType, byteSize, sha256 }`。单个附件最大 10MB；创建 `<resourceId>.part` 与 `<resourceId>.meta.json` 私有 metadata，返回 `{ resourceId, nextOffset, status }`。同 id、size、hash 的重试幂等。
- `upload-chunk`：另含 `{ offset, dataBase64 }`，解码后单块最大 1MB。只允许在当前末尾追加；已完整写入且内容相同的 chunk 可幂等重试。返回 `{ receivedBytes, nextOffset }`。
- `upload-complete`：校验总大小和 SHA-256；图片额外校验 magic bytes 并规范 MIME、扩展名和尺寸，普通文件使用安全化扩展名，随后原子 rename，返回不含绝对路径的完整资源描述符。
- `import-local`：另含 `{ taskId, absolutePath }`。允许导入 DevBox 本机任意绝对路径下已经存在的常规图片文件；`taskId` 为兼容字段，不再参与路径限制。解析真实路径并校验 10MB 大小上限和图片 magic bytes 后复制到资源目录，返回资源描述符。同一 `resourceId` 的重试复用已写入资源。
- `stat`：返回资源描述符。
- `read`：另可含 `{ offset?, length? }`，每次最多读取 1MB，返回 `{ mimeType, byteSize, offset, contentLength, eof, dataBase64 }`。
- `delete`：删除 part/完整文件/metadata；重复删除成功返回 `{ deleted:false }`。

资源描述符为 `{ resourceId, chatId, kind:'image'|'file', fileName, mimeType, byteSize, sha256, width?, height?, status }`。原始文件名仅用于展示，不参与磁盘路径。`upload-chunk.dataBase64` 在 agent action audit 中强制脱敏。

## 执行记录与通知

不接入 action trace 和通知。一次逻辑上传会产生 init、多次 chunk、complete 调用，把每块写入执行记录或通知会制造高频噪声；Platform Composer 直接展示上传进度与即时错误。agent 的本地 action audit 仍记录各操作的非二进制元数据。

## 安全约束

- 所有路径由 agent 从严格校验的 id 推导，禁止路径穿越、软链接目标和调用方传入路径。
- `import-local.absolutePath` 是唯一可传入的绝对路径。Agent 会解析 `realpath` 并要求目标是常规文件，但不限制其必须位于 Task worktree；调用方可导入当前 Agent 进程有权读取的任意本机图片。
- 文件/目录权限分别为 `0600` / `0700`；完成前只暴露 `.part`。
- 图片 MIME 声明必须与 magic bytes 一致；SVG 按普通文件处理，不进入原生图片输入。
- 此操作具备磁盘读写能力。`/action` 使用设备绑定凭据，直连仅限可信网络。
- 已发送资源由 chat 生命周期管理；只清理过期 `.part` 或未使用资源，不能按普通 tmp 文件无条件删除，否则历史图片失效。

## 上下游依赖

- 上游：Platform `POST /api/tasks/chat/[chatId]/resources`、附件代理 GET/DELETE API。
- 实现：`weacon-agent/src/actions/chat-resources.ts`，由 `src/actions/index.ts` 分发；资源根 helper 位于 `src/identity.ts`。
- 下游：`task-chat-send` / `task-chat-send-codex` 只接收 resourceId 引用并在 agent 侧重新解析 ready 资源；Platform callback history 只保存公开资源描述符。

## 用户 Bot 原生文件附件

用户 Bot 的当前消息及直接引用消息可携带 ZIP、PDF、JSON 等飞书原生文件附件，普通 @ 与 `/tasks` 沿用既有资源上传与 Provider 文件路径处理。单文件 10 MB、每轮共 4 个附件，ZIP 保存原文件；payload/result、Agent 实现和容量限制均不变。文字与文件沿用原合批节奏并保留各文件消息 ID，涉及不同发送者的文件消息分开授权；纯文本伪造的附件包装会在入站时转义，已有合法 v1 附件记录继续兼容。

群内直接引用的合并转发、卡片、富文本和音视频由 Platform 解析。卡片只提取可见正文及结构化资源，转发仅遍历消息详情中经 `upper_message_id` 挂在目标下的子树。沿用当前消息优先、每轮共 4 个附件、单个 10 MB 的限制。语音和视频作为文件交付。群历史及单独触发总结的合并转发不下载附件，URL、飞书文档和云盘链接不自动下载或导出。

[飞书消息资源接口](https://open.larkoffice.com/document/server-docs/im-v1/message/get-2) 对合并转发子消息和卡片可能返回 `234043`。仅明确由当前应用上传的资源可用该 Bot 的上传资源接口读取。其余资源始终使用所属消息 ID 和资源键。合并转发及卡片中无法下载的资源按编号标明缺失，仍交付可读正文和成功下载的附件。普通消息的必需附件下载失败仍中止本轮。只上传成功取得的原始字节，不改变 action 参数、执行记录或通知。

## 平台 Bot 引用完成卡片

只有私聊原接收人直接回复允许续聊的完成卡时，平台才处理该回复。平台核验应用、
发送者、卡片推送身份、Chat 归属和权限。以 `parent_id` 定位原卡，使用各条新消息
自身的 `message_id` 与结构化资源键下载图片和文件。只读取用户新发送的附件，
卡片内原有图片和正文中的 URL 不参与下载。同一私聊中直接回复同一卡片的消息在首条
到达后 2 秒内合为一轮，按新消息 ID 去重。

托管 Claude Code、Codex、TraeX 支持图片和普通文件，Pi、DeepSeek Harness 仅支持图片。
可续聊的本地终端只接收普通文字。每轮合计最多 4 个附件，单个上限 10 MB。
平台沿用原 Chat 的分块上传，按顺序保存已完成的资源 ID。任一必需附件不可用时整轮不派发，
明确未发送时释放表单并清理未使用的资源。派发结果不明确时保留资源，只核对原回执。
接收后标记资源已用，更新原卡片，卡片更新失败不重复派发。仍无单独的资源执行记录和通知。

## Platform Chat 分享续聊

Platform 开启当前 Chat 的分享续聊后，已登录访问者可沿用原 Chat owner 的资源命名空间
上传附件、读取附件及删除未使用附件；服务端先校验当前 Chat 的操作授权，再解析 owner。
已使用附件的删除保护保持不变，不扩展 `import-local` 的浏览器入口或其他 Chat 权限。
Agent payload/result、执行记录与通知约定均不变；分享配置依赖 Platform migration 063。

## Agent 子对话附件

Platform 先确认消息操作者对源 Chat 的权限，将原消息已使用的附件按稳定子资源 ID
复制到独立子对话。逐块复用 `read`、`upload-init`、`upload-chunk` 和 `upload-complete`，
校验完整大小及 SHA-256 后登记 ready 引用。复制使用既有调用和重试语义，
资源传输随派发状态展示，无独立通知。

网页 `@Agent` 按工作区配置派发时，Platform 从来源 DevBox 分块读取，在目标 DevBox 按稳定资源 ID 上传并校验。
目标附件登记到独立 Chat、Task 和发起人名下，由聊天 action 读取 ready 引用。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-16 | 平台 Bot 私聊引用完成卡片时，按新消息 ID 读取原生附件并上传至对应 Chat。 |
| 2026-12-16 | Platform 用户 Bot 支持提取群聊直接引用的卡片正文和可读取附件，保留转发、卡片中受限资源的缺失提示。 |
| 2026-12-10 | 网页 `@Agent` 在跨工作区派发时复用分块协议交付原消息附件。 |
| 2026-12-02 | 显式 @Agent 的子对话复用分块读写，按子资源 ID 幂等复制授权附件。 |
| 2026-11-20 | 临时资源操作校验当前代次，覆盖时随旧 Chat 清理，迟到上传拒绝。 |
| 2026-11-05 | Platform 用户 Bot 新增原生文件附件入口；沿用既有 10 MB/4 附件协议，其他内容处理不变。 |
| 2026-10-29 | Platform Chat 分享授权覆盖当前 Chat 的附件操作，复用原 owner 命名空间与已使用保护；Agent 协议不变。 |
| 2026-08-20 | `import-local` 取消 Task worktree 路径边界，允许导入 DevBox 本机任意绝对路径图片。 |
| 2026-08-20 | 新增 `import-local`，安全导入 Task worktree 内的 Agent 图片产物供 Platform 和用户 Bot 展示。 |
| 2026-07-28 | metadata sidecar 改为 `.meta.json`，避免覆盖用户上传的 `.json` 正文；读取兼容旧 sidecar。 |
| 2026-07-22 | 泛化为通用附件资源；图片保留内容嗅探、尺寸信息和原生视觉输入。 |
| 2026-07-16 | 新增统一对话图片资源 action，支持分块上传、校验、读取、删除和日志脱敏。 |

- 自托管版更新：直连请求从首次访问起校验设备绑定凭据。未绑定时返回 HTTP 401，执行记录与通知语义保持不变。
