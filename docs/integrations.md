# 可选集成

基础部署只需要 MySQL 和一个本地账号。凭据由部署者保管，配置修改后重启平台。平台和设备需要分别配置。请为不同入口生成独立的随机密钥，例如运行 `openssl rand -hex 32`。

平台将配置解析为独立的启用标志，见 [plugins.mjs](../platform/module/integrations/plugins.mjs)。除基本登录和数据库外，未配置时相关入口默认关闭。需要后台处理的集成由 [runtime.ts](../platform/module/integrations/runtime.ts) 按需加载。平台不会从外部下载并执行任意服务端插件。

## OpenID Connect

将回调地址注册成 `<WEACON_PUBLIC_URL>/api/auth/oidc/callback`，平台和签发者均使用 HTTPS。
设置 `WEACON_OIDC_ISSUER`、`WEACON_OIDC_CLIENT_ID`、`WEACON_OIDC_CLIENT_SECRET` 和逗号分隔的
`WEACON_OIDC_EMAILS`。签发者须提供经过验证的邮箱。平台按小写邮箱匹配用户，相同邮箱的本地和 OIDC 登录会访问同一账号。
如果只使用 OIDC，可以在验证成功后移除 `WEACON_ACCOUNTS`。管理员邮箱单独配置在 `WEACON_SUPER_ADMIN_EMAILS`。

## 飞书与 Lark

- 平台通知使用 `LARK_APP_ID`、`LARK_APP_SECRET`。可选 `LARK_API_BASE` 默认为 `https://open.feishu.cn/open-apis`。
- 卡片交互需要 `LARK_VERIFICATION_TOKEN`、`LARK_ENCRYPT_KEY` 和 `WEACON_LARK_CARD_WORKER_ENABLED=1`。配置事件地址 `<WEACON_PUBLIC_URL>/api/lark/card-callback`。
- 用户自建机器人独立使用 `WEACON_USER_BOT_GATEWAY_ENABLED=1` 和专用的 `WEACON_BOT_CREDENTIAL_KEY`。先备份密钥，数据库中的加密凭据依赖同一密钥。平台管理员应审核哪些用户有权把设备和聊天暴露给外部群组。
- 回调里的外部 HTTP 操作会把对应数据发送给目标系统。仅启用已审查的应用和目标。

## Orca 与团队编排

设置 `WEACON_ORCA_ENABLED=1` 并重启后，团队管理员可在团队空间管理 [Orca 连接器](../orca-plugin/README.md)。插件安装在用户选择的桌面环境。注册链接和外部工具权限由管理员保存。关闭集成前先断开活跃连接。

[群内研发编排](../dev-orchestrator/SKILL.md) 是独立的可选示例。部署者需要能验证消息与卡片来源的外部运行器、团队权限、常驻开发机和总任务。用环境变量指定来源，不要从消息正文提取执行设备身份。普通任务无需安装此示例。

## macOS 桌面应用

平台环境设置 `WEACON_DESKTOP_URL` 和 `WEACON_DESKTOP_TERMINAL_ENABLED=1`。URL 须与 `WEACON_PUBLIC_URL` 一致并使用 HTTPS。执行完数据库迁移后重启平台，再[构建客户端](../weacon-mac/README.md)。应用内置 CLI 与 Agent，Web 登录使用系统浏览器。模型工具仍由用户单独安装与授权。

## DeepSeek Harness

使用 `pnpm run cli setup --dsh` 可在设备的 `~/.weacon/runtime/dsh/` 安装隔离的 Node 和 SDK。只在需要该提供方时执行。安装器使用 [独立 npm 锁文件](../weacon-cli/runtime/dsh/package-lock.json)。同版本重复执行会校验锁文件，遇到内容不匹配时保留原目录供检查。提供方账号、模型和服务费用由部署者管理。

## Webhook

默认返回 404。设置至少 32 个字符的 `WEACON_WEBHOOK_SECRET` 后，受信任的调用端需要携带
`Authorization: Bearer <secret>` 和 `Content-Type: application/json`。
保护此密钥，它可用于向外部群组发送通知。只允许可信服务访问这些接口。

`POST /api/webhook/bot-notify` 支持 `taskid`、`requirementid`、`groupid`、`meegoid` 四选一定位群组。
正文使用 `title`、`message` 或 `json`，可选 `botid` 和 `level`。示例请求体如下。

```json
{"groupid":"oc_example","title":"Build","message":"Tests passed","level":"success"}
```

`POST /api/webhook/resume-chat` 仅接收 JSON 对象并写审计记录，不触发模型执行。Meego 观察入口 `POST /meego-webhook` 使用独立的
`WEACON_MEEGO_WEBHOOK_SECRET`。仅通过能验证上游事件并添加该请求头的网关接入。Webhook 审计记录保留 14 天。

## 会话导出

使用已绑定的设备执行 `weacon-agent chat read --chat '<URL>' --output '<private-directory>' --json`。
原生会话可能包含代码、命令和密钥。只在完全隔离、所有成员均互相信任的部署中才考虑设置
`WEACON_PUBLIC_SESSION_EXPORTS=1`。这会允许持有会话标识的访问者无需登录下载原生记录，包含其他账号的会话。

## 托管设备与更新

默认从检出目录运行，更新时停止设备，切换版本，重新构建并连接。
有独立发包流程的部署者可以使用受信任的 HTTPS npm 注册表。平台和独立安装的 CLI 同时设置
`WEACON_NPM_REGISTRY`，由平台指定确切版本。源码安装不从注册表升级自身。

有端口映射的工作区可在设备侧指定 `MY_HOST_IP`、`WEACON_PORT_MAPPING_FILE`、
可选的 `WEACON_CLOUD_GIT_SSH_COMMAND` 并传入 `--cloud-ide`。映射文件示例为
`{"exposed":[{"local_port":51888,"cloud_port_port":51888}]}`。普通机器优先使用 `--ws`。
