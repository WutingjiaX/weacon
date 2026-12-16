# `file-read` / `file-write`

## 功能与契约

供 Platform 服务端编排使用的通用文件内容 action。路径支持绝对路径与 `~/` home-relative
路径；两个 action 均不进入浏览器通用 action allowlist，调用方必须在服务端实施业务路径白名单；独立的全局本人机器文件搜索入口按下文的 owner-only 边界授权。

- `file-read { path, allowedRoot?, limit?, cursor? }`：文件返回 `{ exists:true, kind:'file', content, size }`；目录返回
  `{ exists:true, kind:'directory', entries:[{name,kind}], nextCursor?, truncated }`；路径不存在返回
  `{ exists:false, kind:'missing' }`。可选 `includeEditVersion:true` 为文本响应附加 `textUpdates:1`，
  可保存且完整读取的文件另返回 `editVersion`。
- `file-write { path, content, allowedRoot? }`：创建父目录，以独立 `0600` 临时文件原子替换目标文件，
  返回 `{ saved:true }`。
- `file-write { operation:'update-text', path, content, editVersion }`：按读取版本原子更新现有绝对路径文本，
  成功返回 `{ saved:true, editVersion }`，供下一次保存。文件变化返回 `FILE_CHANGED`，不可写返回 `FILE_READ_ONLY`。
- `file-write { operation:'create'|'rename'|'delete', path, allowedRoot, name? }`：
  必须指定工作区真实路径边界，不允许操作根目录。`create` 排他创建空文件，已存在时报错；
  `rename` 更改文件、链接或目录的同级名称（`name` 不含路径分隔符）；文件用排他 hard-link + unlink，链接用排他 symlink + unlink，
  目录用排他 mkdir 预留目标后 rename，拒绝覆盖已有同名资源；`delete` 删除文件、链接或递归删除目录。
  操作只解析父目录真实路径，不跟随叶节点链接，支持删除断链，拒绝通过父目录链接越界。
  成功返回 `{ saved:true, operation }`。未知 operation 拒绝执行。
- `file-write { operation:'rename', repositoryName, name }`：仓库目录改名复用上述能力，
  Agent 从 managed repository registry 解析真实路径，不接受浏览器传入路径；`name` 是新的末级目录名。
  同时锁定新旧仓库名，拒绝同名仓库和已存在的目标路径。linked repo 同步更新登记名称、路径和
  位于原目录内的 gitCommonDir；登记写入失败时尝试将目录改回。返回
  `{ saved:true, operation:'rename', name, path, oldPath }`。
  只移动目录，不修复 Git worktree、历史 Task 名称、脚本或软链，不创建旧路径兼容链接。
  Platform owner-only `POST /api/agents/[id]/repos/rename` 仅接收 `{ name, newName }`，
  UI 展示路径变化及引用失效风险。沿用文件操作即时反馈和本地 audit，不产生 callback、平台执行记录或铃铛通知。
  老 Agent 因缺少 allowedRoot/path 拒绝该请求；需要升级 Agent，不会回退到文本写入。

文件路径保留首尾空白，不裁剪实际文件名。Task API 拒绝反斜杠路径，不将其转换为
目录分隔符，避免删除或改名命中另一个资源。读取与保存同样保留路径空白。

Platform Task 文件树通过鉴权的 `PATCH /api/tasks/[taskId]/files` 调用上述操作，
由服务端固定 allowedRoot 到该 Task worktree。请求不携带 content，旧 Agent 将拒绝请求，
不会误走文本保存覆盖已有文件；新能力需升级 Agent，原有读取和保存契约保持不变。

Worktree 代码面板的 JSON 格式化在浏览器校验当前编辑内容，仅调整空白，并复用
`PUT /api/tasks/[taskId]/files` → `file-write` 保存格式化结果。无效 JSON、只读文件和
截断预览不触发写入；保存失败保留编辑内容供重试。payload/result 和权限边界保持不变，
无需升级 Agent，沿用文本保存的 audit 与即时反馈约定。

这些操作在 UI 内同步反馈，不产生 callback、平台执行记录或铃铛通知，避免日常文件编辑
污染任务时间线；DevBox 通用 action audit 仍记录操作及结果。删除前由 UI 二次确认。

文本内容硬上限为 1 MiB；读取拒绝含 NUL 的二进制内容。目录仅返回一级条目，流式读取
默认每页最多 500 项、硬上限 1000 项，超过时返回 `truncated:true` 与 opaque
`nextCursor`；下一次传回 cursor 继续流式读取后续条目，不递归也不一次加载完整目录。
目录结果增加可选 `directoryVersion`（目录身份与纳秒级 mtime/ctime）和 `directoryChanged`。
分页版本变化或本页读取期间目录变化时，Platform 丢弃已读分页并重新获取当前层，避免删除条目导致偏移分页漏文件。

通用 action audit 只记录路径、字节数和结果元数据；读取或写入的 `content` 不落日志。
本地日志使用有界异步队列，不阻塞文件响应；`file-read` 不写 Platform dispatch 生命周期表，包含失败和超时。反向传输仍使用既有交付队列；`file-read` 的正文结果在 Platform 消费后立即清空，超时后拒绝迟到结果回填，消费方崩溃或即时清理失败由现有每分钟到期清扫兜底。队列只保留投递回执和路径/操作元数据，不长期保存文本或二进制正文。

过期清扫复用 [反向分块传输的待清理索引](./chat-session-transfer.md)，按主键分批清除遗留正文。
传入 `allowedRoot` 时，agent 会解析真实路径并拒绝通过 `..` 或 symlink 越出该目录。
`allowedRoot`、目标及其最近存在父目录统一按真实路径比较，因此兼容 `$HOME` 或工作目录
本身是软链接的宿主机布局。

## 安全边界

这是 Agent 内部通用能力，不自行限制到某个业务目录。Platform 面向浏览器的入口必须实施各自的路径范围校验。
下文的全局本人机器路径和 Task 绝对路径入口按实际设备 owner 授权，其他入口把业务 key 映射为服务端定义的固定路径。

## 全局本人机器文件搜索

Platform 全局 Command/Ctrl + K 的文件分类复用既有 `file-read`，不修改 Agent 运行时协议：

- 搜索只接受完整绝对路径或 `~/` 路径（最多 4096 字符，无控制字符），仅查询当前用户本人拥有的机器，包含绑定邮箱/SSO 身份；团队共享机器、共享 Chat 或 Task 权限不能授权此入口。
- 搜索按机器最多四并发，用 `{path,encoding:'base64',offset:0,length:1}` 检查精确文件路径，不递归扫描；不存在或目录不作为文件结果，离线/失败单独提示。
- 既有 `file-read {path,allowedRoot?,encoding:'base64',offset?,length?}` 返回 `{exists,kind,size,dataBase64,offset,contentLength,eof}`，每块最大 1 MiB。Platform 复用既有 `/api/agents/[id]/files` 的 `read-absolute/preview-absolute/download-absolute` 与 Task 文件 API 共用处理，预览及下载每个分块都重新校验真实 owner；下载无总大小上限，支持 Range/206 和取消后停止后续分块。
- **这是对本人机器全路径读取的显式业务授权**，因此此独立入口不固定 Task allowedRoot；不扩大原资源预览、Task 文件树或通用 action API 的权限。该入口不得改为 `requireDevboxUse` 或接受团队共享权限。
- 文本预览最多前 1 MiB；图片、PDF、音视频按 MIME 白名单内联，SVG 等资源响应带 CSP sandbox 与 nosniff，HTML 等内容作为文本显示；现有读取器判定为二进制或浏览器不可预览的文件显示下载。下载沿用既有文件 MIME 与 attachment 响应。
- 同一查询的机器结果沿用搜索弹窗内存缓存，切 Tab/重开不重复搜索；手动重试或修改关键词才重查。预览和下载继续实时检查归属与文件存在性。
- 复用 direct HTTP、反向 SSE、WS 的 dispatch，不要求 Platform 直连本地设备。沿用高频只读即时查询：不产生 callback、平台执行记录或铃铛通知，分块正文不写 dispatch 生命周期日志。

无需新增 migration、升级或发布 Agent/CLI；需部署 Platform。旧 Agent 若不支持既有 base64 分块返回明确升级提示，不回退文本下载。

## Platform Task 绝对路径面包屑

Task 文件接口的 `list-absolute` 经 `requireDevboxOwner` 校验后复用 `file-read {path,cursor}` 列出一级目录。
每页返回条目及可选目录版本，响应前重新核验设备归属。前端完整读取每一级分页，目录变化时重新读取，
供绝对路径面包屑展开使用。Task 内绝对文件预览及下载、worktree 内文件下载支持既有反向通道。
绝对文件读取仍为 owner 专属，worktree 下载仍固定真实 `allowedRoot`，沿用即时响应，无执行记录或通知。
仅需更新 Platform，无 Agent/CLI 协议变更或数据迁移。

## Platform Task 外部文件编辑

Task 文件 API 的 `read-absolute` 明确请求编辑版本。面板通过 `PUT` 的 `{absolutePath,content,editVersion}`
保存，服务端检查 Task 管理权限及当前 DevBox owner，并以实际 owner 身份派发 `update-text`。
仍通过相对路径 `PUT {path,content}` 保存 worktree 文件，服务端固定其 `allowedRoot`。
全局搜索、共享 Task 与共享 Chat 沿用各自原有的读取范围，绝对文件写入入口仅供该设备 owner 使用。

保存仅面向 Agent 账号可写、完整加载的现有 UTF-8 普通文件，内容上限为 1 MiB。多重硬链接及带特殊权限位的文件保持只读。
软链接路径写入解析出的目标，保留链接本身。版本包含原内容和文件身份，Agent 在替换前复核路径及文件状态。
同目录临时文件保留目标 UID、GID 和权限位，原子替换目标。版本冲突返回 HTTP 409，前端保留当前编辑内容。

网页以即时保存反馈处理成功和失败，复用已有本机脱敏审计，不产生 callback、平台执行记录或铃铛。
反向 SSE/WS 继续使用既有 action 交付队列。新版 Platform 与新版 Agent 配合开放编辑，旧 Agent 缺少编辑版本时继续只读，
未知操作拒绝，禁止回退到可创建文件的通用写入形态。不涉及 CLI 或数据库迁移。

## Platform 共享 Task 只读入口

Platform 共享 Task 观察者复用 file-read 浏览目录、读取文本和下载/预览，服务端固定 allowedRoot 为当前 Task worktree，拒绝绝对路径与越界软链；file-write 仍要求 Task 管理权限。观察者目录按需展开，不使用开发机级 file-list/file-search。

仅调整 Platform 授权与消费方式，Agent payload/result、执行记录与通知语义保持不变，无需升级 Agent。

## Platform Chat 分享续聊

分享续聊开启时，Platform 复用 `file-read` 为链接访问者提供当前 Task 的文件候选、
目录候选及资源预览。每次读取固定真实 `allowedRoot` 为 Task worktree、Task 生成图目录
或本 Chat 附件目录；共享入口不授予任意 `/tmp`、其他 Task 或开发机通用文件读取。
候选检索分页、有界遍历且不跟随目录软链；资源分块读取允许已有反向 transport，
原开发机下载的 direct-only 默认行为保持不变。无新增 callback、通知或 Agent action。

Chat 工作目录候选遇到目录不存在错误时，Platform 复用 `file-read` 核验对应仓库根，
固定 `allowedRoot` 为当前 Task worktree；只有返回 `exists:false,kind:missing` 才跳过该仓库。
owner 和设备使用者沿用原有文件访问校验，分享访问者通过受限 `readWorktree` 读取。
权限、网络、越界及仓库根仍存在时的子目录读取失败继续报错。
新会话的目录响应通过可选 `missingDirectories` 返回经核验缺失的路径，嵌套仓库取最早
缺失的祖先。未锁定的草稿指向这些路径时切回有效默认目录或 `.`。Task 仓库关联和历史
会话继续保留。部署 Platform 即可生效，沿用现有 Agent 协议、即时只读查询及其执行记录
和通知语义。

个人 Bot 兼容旧机时，Platform 在可能替换整个 Task 资产目录的派发之前，用受限的 `file-read`
检查当前 Task 的 `agent-runtime/chats`。服务端根据已授权的 Task 固定 `path` 和 `allowedRoot`，
最多读取一条目录项或一字节文件内容。仅明确返回路径缺失或空目录时，继续校验平台端会话引用并预留派发。
目录有内容时保护现有快照，读取失败按暂时不可探测处理。复用原同步只读响应、审计和通知语义。

## Orchestrator 开发机能力发现

Orchestrator 仅从当前团队有效的数字员工分享设备读取 `~/.dot.md`。
Platform 固定 `allowedRoot` 为账号主目录 `~`，Agent 拒绝越出主目录的软链。
沿用 base64 分块读取，每份说明最多 32 KiB，并按设备报告缺失、
离线或读取失败。响应前重新校验来源 DevBox、托管来源（如有）及设备分享范围。沿用临时正文清理、审计脱敏和
即时只读反馈，无 callback、Platform 执行记录或铃铛通知。

`orchestrator list` 在成功时返回实际 `descriptionPath` 与 `description`，文件缺失时直接返回
`missing`。按设备 ID 与 `agents` 候选对应，分享 Agent 本身不授予机器文件读取权限。
沿用现有读取路径，无需迁移或升级目标 DevBox 的 Agent。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-16 | macOS 同级重命名链接时原样保留链接文本，包含断链。保持排他创建，不跟随叶节点。 |
| 2026-12-14 | Orchestrator 设备说明响应增加 `descriptionPath`，固定读取 `~/.dot.md`。 |
| 2026-12-12 | 机主可从本机终端查询当前团队共享 DevBox 的能力说明。 |
| 2026-12-11 | Orchestrator 共享 DevBox 能力说明改读 `~/.dot.md`，真实路径边界为 Agent 账号主目录。 |
| 2026-12-10 | Task 设备 owner 可按文件版本保存 worktree 外的现有文本文件，冲突时拒绝覆盖。 |
| 2026-12-09 | Task 面板复用绝对路径单层目录读取，允许经反向通道预览绝对文件及下载。 |
| 2026-12-09 | 团队 Orchestrator 在授权的共享 DevBox 范围复用固定文件读取能力。 |
| 2026-12-08 | Platform 在旧机个人 Bot 的 Task 资产派发前复用受限 `file-read` 检查独立会话快照。 |
| 2026-12-02 | Platform Chat 目录发现复用受限 file-read 确认已删除仓库根，仅跳过明确缺失的目录，保留历史元数据及权限/传输错误；无 Agent 运行时协议变更。 |
| 2026-12-02 | Platform 反向队列通过待清理索引筛选并分批清除过期文件正文。 |
| 2026-11-15 | Platform 反向 SSE/WS 的 file-read 结果纳入既有消费后清理、超时防回填和过期兜底；仅调整 Platform，不新增 Agent 协议、执行记录或通知。 |
| 2026-11-15 | Platform 全局搜索复用既有 base64 分块读取，在严格本人机器归属边界内检查绝对/home-relative 文件路径并预览、全屏和下载；原共享资源权限不变，无 Agent/CLI 协议升级。 |
| 2026-10-29 | Chat 分享续聊消费受限 file-read，候选与每块预览均固定当前 Task/Chat 真实边界，保留原 owner 路径及通知语义。 |
| 2026-10-28 | 移除 file-read 的 Platform dispatch 日志落库；本地诊断日志异步写入，读取/写入协议及权限保持不变。 |
| 2026-10-23 | Platform Worktree JSON 格式化复用原有文本保存链路；校验失败、只读或截断时不写入，Agent 契约不变。 |
| 2026-10-22 | 目录读取增加兼容的版本与页内变化标记，供 Worktree 观察者在目录变动后重新获取当前层分页。 |
| 2026-10-14 | 共享 Task 观察者开放受限只读查询，写入及执行权限保持隔离。 |
| 2026-09-22 | 复用 file-write rename 支持目录及 managed repo 目录改名；同步 linked 登记，明确不迁移外部引用。 |
| 2026-09-21 | file-write 扩展创建空文件、无覆盖文件改名和资源删除，供 Task 文件树右键菜单使用；原有保存兼容。 |
| 2026-08-04 | 修复 allowed root 与目标路径 canonicalize 不一致导致 `$HOME` 为软链接时误报越界。 |
| 2026-08-04 | 新增通用文本读取、目录列举与原子保存 action。 |
