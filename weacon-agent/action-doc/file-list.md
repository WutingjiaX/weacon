# `file-list`

## 功能与契约

通用、只读的 DevBox 文件浏览与搜索能力，供 Claude Code/Codex `@文件` 补全以及后续 DevBox 文件管理页面复用。路径必须位于 agent 配置的虚拟 root 内；默认 root 为 `weacon-home`，对应宿主机 `~/.weacon`。可用 `WEACON_FILE_ROOTS=id=/absolute/path,...` 追加 root，仅限已认证的设备通道并应保持最小暴露范围。

payload 有三种 operation：

- `{ operation:'roots' }`：返回 `{ roots:[{id,label,writable}] }`，不暴露本机绝对路径。
- `{ operation?:'list', rootId?, path?, recursive?, query?, kinds?, includeHidden?, maxDepth?, limit?, cursor? }`：列目录或递归模糊搜索。`path` 是 root-relative POSIX 路径；`rootId` 默认 `weacon-home`；`kinds` 支持 `file | directory | symlink`；结果按目录优先、路径稳定排序并使用 opaque cursor 分页。
- `{ operation:'read', rootId?, path, limit? }`：读取文本文件供只读预览，默认最多 512 KiB、硬上限 1 MiB；结果包含 `{content,size,truncated}`，含 NUL 的二进制文件拒绝预览。
- `{ operation:'read', rootId?, path, encoding:'base64', offset?, length? }`：分块读取 PNG/JPEG/GIF/WebP/SVG 图片或 PDF 供通用资源预览；单块最大 1 MiB，结果包含 `{dataBase64,mimeType,size,offset,contentLength,eof,truncated}`。资源总大小必须不超过 20 MiB；首块校验 SVG/PDF 内容特征，SVG 额外拒绝 DOCTYPE，其他二进制类型拒绝读取。

成功结果为 `{ root:{id,label}, path, entries, nextCursor?, truncated }`。每个 entry 为 `{ id, name, path, relativePath, type, size?, modifiedAt?, extension?, symlinkTarget?, symlinkTargetType?, symlinkAccessible? }`：`path` 相对虚拟 root，`relativePath` 相对本次请求目录；根内软链额外返回根相对目标和目标类型，断链或越界软链仅返回 `symlinkAccessible:false`，不暴露根外目标。递归扫描最多 20,000 个目录项、深度最多 50、单页最多 500 条；达到扫描或分页上限时 `truncated:true`。非递归目录浏览不受 20,000 项扫描预算限制，调用方应通过 `nextCursor` 读取该层全部分页。

agent 对输入路径做 normalize + `realpath` 校验，拒绝绝对路径、`..` 逃逸以及解析后越过 root 的软链接。递归扫描时不主动跟随软链接；调用方可根据元数据按软链路径逐级展开根内目录链接，agent 每一级都重新执行 root 边界校验。文件内容只通过有大小上限的 `read` operation 返回。

## 执行记录与通知

`list` 结果额外提供 `total`（已扫描范围的匹配数）和 `scanTruncated`（扫描条目或深度上限）；旧字段保持兼容。可选 `exclude` 支持与 `file-search` 相同的 glob 排除规则，默认空列表。异步检索通过内部执行选项复用扫描器和安全边界，才启用缓存、可取消扫描及固定快照分页；同步调用保持原 cursor 和无缓存行为。
`file-search` 可通过内部执行选项启用完整扫描，取消扫描数量及深度预算；同步 `file-list` 不接受此开关，原有搜索预算保持不变。

单层 `list` 额外返回 `directoryVersion`（目录身份与纳秒级 mtime/ctime）和 `directoryChanged`（本页读取期间目录是否变化）。调用方必须在分页版本不一致或 `directoryChanged:true` 时丢弃当前分页结果并重新读取该层；Platform 最多尝试三次，持续变化则明确报错。输入路径保留首尾空白，不将合法目录名裁剪成另一个资源。旧 Agent 不提供版本字段时仍兼容读取，但不具备此并发变更检测能力。

该 action 是同步、只读、即时查询，不进入平台执行记录，也不派生通知，避免目录浏览和输入补全污染时间线与铃铛。本地 action audit log 仍统一记录请求和结果。

Platform 不写 `weacon_action_dispatches`（成功、拒绝、超时均不写）；反向传输仍保留交付队列；`operation:read` 的文本/二进制结果与 `file-read` 共用 Platform 既有消费后清理机制，正文消费后立即清空，超时和过期清扫阻止迟到结果回填。目录浏览和补全的 `list/roots` 响应语义保持不变。

过期清扫复用 [反向分块传输的待清理索引](./chat-session-transfer.md)，按主键分批清除遗留的 `operation:read` 正文。
本地日志通过有界异步队列记录请求及结果摘要（条目数、截断/分页标记），不再复制整页列表或读取正文；action 返回值保持不变。

## 上下游依赖

- 上游：platform 通用 DevBox 文件 API、task 工作区文件树与只读查看器；Claude Code/Codex chat `@文件` mention 浏览/搜索（空查询列当前仓库文件，输入关键字后递归搜索）。
- 实现：`weacon-agent/src/actions/files.ts`，由 `src/actions/index.ts` 分发；虚拟根默认来自 `identity.ts` 的 `weaconHome()`。
- 下游：无；只读取宿主机文件元数据或有上限的文本内容，不产生 callback。
- 长耗时 UI 检索：复用其扫描与安全边界的异步 `file-search`，见 [`file-search.md`](./file-search.md)。

Chat 工作目录候选仍按仓库独立限制 200 个目录、四层深度；读取遇到不存在错误时，
Platform 用 Task worktree 边界内的 `file-read` 确认仓库根缺失后才跳过。默认目录从
有效仓库结果计算，其他错误继续返回失败。仅需部署 Platform，沿用原 action 返回格式、
执行记录和通知语义。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-02 | Platform Chat 目录消费端跳过经 file-read 确认缺失的仓库根，保留有效候选和原目录预算；Agent payload/result 不变。 |
| 2026-12-02 | Platform 反向队列通过待清理索引筛选并分批清除过期 `read` 正文。 |
| 2026-11-15 | Platform 反向 SSE/WS 的 read 正文纳入消费后清理、超时防回填和过期兜底；不修改 list/roots、Agent 协议、执行记录或通知。 |
| 2026-10-28 | 剔除 Platform dispatch 落库；本地诊断日志异步写入，响应只记摘要，业务 payload/result 不变。 |
| 2026-10-22 | 单层目录浏览取消递归搜索的扫描预算限制；Worktree 文件树逐层按需加载并读齐分页，删除后只刷新所在目录。新增可选目录版本字段检测分页期间的内容变化，修复路径空白裁剪。旧 Agent 兼容读取，但缺少变更检测；超大目录仍可能被截断，平台明确提示更新。 |
| 2026-09-22 | 补充扫描完整性和总数、可选排除规则；异步 file-search 复用内部可取消扫描与快照缓存，同步调用默认行为不变。 |
| 2026-08-04 | 列表条目增加安全的软链目标元数据，支持 Worktree 树展示并逐级展开根内目录软链；断链和越界链接不可访问。 |
| 2026-07-29 | 通用二进制预览增加 SVG 与 PDF，并改为最大 1 MiB 分块读取；Platform 支持 HTTP Range/206 流式响应与加载错误预检。SVG 使用 CSP sandbox，Agent 校验 SVG/PDF 内容特征。 |
| 2026-07-29 | 扩展 `read` 的 `base64` 图片模式，供 `/resource` 与 Claude `view_image` 工具卡片复用同一 owner-only 资源预览链路。 |
| 2026-07-22 | Platform 将对话中指向 `~/.weacon` 的 Markdown 文件链接改写为 owner-only 资源预览 URL；服务端重新解析 chat/task/agent 归属并固定使用 `weacon-home` root，action 契约不变。 |
| 2026-07-17 | 新增受限文本文件读取，用于 task 工作区文件查看器。 |
| 2026-07-16 | Claude Code mention 复用文件浏览/搜索契约，无 action payload/result 变更。 |
| 2026-07-16 | Codex mention 消费端支持空查询浏览当前仓库文件，复用同一 list 契约，无 action payload/result 变更。 |
| 2026-07-16 | 新增虚拟 root、分页目录浏览与递归模糊搜索能力。 |

- 自托管版更新：直连请求从首次访问起校验设备绑定凭据。未绑定时返回 HTTP 401，执行记录与通知语义保持不变。
