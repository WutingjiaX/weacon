# Weacon Platform 设计规范（DESIGN.md）

> 本文件是 Weacon Platform 前端的**设计规范单一事实来源**。后续**所有**页面迭代都必须遵守本规范。
> 视觉常量的代码来源是 [`theme/tokens.ts`](./theme/tokens.ts)；本文档与之一一对应，**改 token 必回写本文档**（见文末「维护约束」）。

---

## 1. 设计原则（Graphite · 石墨）

Graphite 是 Weacon 平台的黑白灰 ADE 设计语言。任务列表、对话和工具输出会同时占据工作台，用灰阶明度、描边和留白建立阅读层级。语义色让用户扫一眼就知道哪个任务还在运行、哪个正在等待自己处理。

1. **结构和通用交互使用纯灰（零色相）**。焦点、常规链接、选中态和搜索命中使用灰阶，业务状态、需求关联图标、对话正文链接及信息提示使用语义色。
2. **边框分区，阴影表悬浮**——静态内容用 1px 描边分区，**不加阴影**；只有悬停抬起、选中项、下拉、弹窗这类“浮起来”的东西才有阴影。
3. **动效解释变化，不做装饰**——只用固定的四档时长；循环动画只允许出现在“运行中 / 在线”这类持续状态上。
4. **密而不挤**——13px 正文、32px 控件、4px 栅格。
5. **双主题与可访问性**——浅色默认，所有颜色走语义 token；正文对比度 ≥ 4.5:1，状态必须“颜色 + 文字”同时给出。
6. **组件统一**——UI 一律用 **antd（6.x）**，不自造基础组件、不散写内联样式还原 antd 已有能力。

---

## 2. 技术落地

| 事项 | 方案 |
| --- | --- |
| 组件库 | `antd@6`，配 `@ant-design/icons` |
| 主题注入 | `theme/ThemeProvider.tsx` 包 `ConfigProvider`，theme 取自 `theme/tokens.ts` |
| 主题模式 | `light` \| `dark` \| `system`，默认浅色，`system` 实时跟随操作系统，`localStorage` 记忆（key `weacon-theme`）；`useTheme()` 读取/切换 |
| SSR 样式 | `@ant-design/nextjs-registry` 的 `AntdRegistry`（在 `app/layout.tsx`）；`--bx-*` 变量表随首屏 HTML 输出 |
| 颜色钉定 | antd 算法会从种子色改写色板（深色下连主色都会变）；`tokens.ts` 在算法链末尾把颜色钉回语义 token |
| 守卫测试 | `bin/design-tokens.test.mjs` 拦截页面里写死的颜色、圆角、过渡时长 |

**新页面接入**：无需再包 Provider（已在根 `layout.tsx`）。直接用 antd 组件即可自动吃主题。

**两种消费方式**：
- TSX 内联样式：`getSemantic(mode).xxx`、`radius.xx`、`space[n]`
- CSS / CSS Module / 动效：`var(--bx-*)`（语义色按 kebab-case，如 `--bx-bg-subtle`；另有 `--bx-radius-*`、`--bx-dur-*`、`--bx-ease-*`、`--bx-font-code`）

---

## 3. 色彩规范

### 3.1 用色分工（强约束）

| 用途 | light | dark | 说明 |
| --- | --- | --- | --- |
| **主色（墨黑）** | `#171717` | `#ededed` | 主按钮、开关选中、强调。主按钮 = 实心底 + 反色字 |
| **中性强调** | `#333333` | `#d4d4d4` | 键盘焦点环、表单聚焦、链接、搜索命中 |
| **对话正文链接（蓝）** | `#285fce` | `#6ea0ff` | 消息正文里的网页链接与文件链接 |
| **运行中（绿）** | 图标与圆点 `#2fb344` / 标签文字 `#15803d` | 图标与圆点 `#2fb344` / 标签文字 `#3dd68c` | 列表转圈、处理中圆点与运行标签 |
| **需求关联（绿）** | `#2fb344` | `#2fb344` | 查看关联需求、打开 Meego 需求 |
| **信息（靛蓝）** | `#4f5bd5` | `#8f98ff` | 信息提示 |
| **待你处理（橙）** | 文字 `#a14f06` / 点与边框 `#c96a04` | `#f5a524` | 等待回答、授权确认、警告 |
| **完成 / 在线（绿）** | `#15803d` | `#3dd68c` | 成功提示和在线状态 |
| **失败（红）** | `#cf222e` | `#ff6b6b` | 错误、危险操作 |
| **离线 / 空闲（灰）** | `textDisabled` | `textDisabled` | |

- 一屏内**只给最主要的一个操作**上 primary，其余用默认 / text 按钮。
- 选中态用**中性色**表达（底色或抬起），不做彩色填充。
- 正文中的文字链接保留下划线。对话正文链接在默认、悬停和键盘聚焦时均使用蓝色，悬停和键盘聚焦时加粗下划线。
- 深色下主色近白：任何画在主色底上的内容（开关滑块、对勾、单选圆点、文字）都必须用 `textInverse`。
- 分类信息（机器人级别、仓库来源、权限模式等）不是状态，用默认灰色 Tag；`blue` / `purple` / `orange` 等 antd 预设色不再使用。

例如，用户选中一条等待授权的任务时，整行使用灰阶选中态，「待你处理」标记和确认卡片使用橙色。切换焦点或选中项时，任务的状态标记仍由业务状态决定。代码语法、diff 增删和终端 ANSI 色继续表达各自的内容语义。

### 3.2 语义色 token

| token | light | dark | 用途 |
| --- | --- | --- | --- |
| `colorPrimary` | `#171717` | `#ededed` | 主色 |
| `colorPrimaryHover` / `Active` | `#333333` / `#000000` | `#ffffff` / `#d4d4d4` | 主按钮交互态 |
| `colorAccent` / `colorLink` | `#333333` | `#d4d4d4` | 中性强调、链接 |
| `colorChatLink` | `#285fce` | `#6ea0ff` | 对话正文链接 |
| `colorAccentSoft` | `rgba(0,0,0,.16)` | `rgba(255,255,255,.20)` | 文字选区、搜索高亮 |
| `colorRunning` | `#2fb344` | `#2fb344` | 运行图标、处理中圆点 |
| `colorRequirementLink` | `#2fb344` | `#2fb344` | 需求关联图标 |
| `colorInfo` | `#4f5bd5` | `#8f98ff` | 信息提示 |
| `colorSuccess` | `#15803d` | `#3dd68c` | 完成 / 在线、运行标签文字 |
| `colorWarning` | `#a14f06` | `#f5a524` | 待处理（文字） |
| `colorWarningFill` | `#c96a04` | `#f5a524` | 待处理（状态点 / 边框） |
| `colorError` | `#cf222e` | `#ff6b6b` | 失败 |

终端固定深色，使用单独的 `terminal` 常量（xterm 需要真实色值），光标为 `#d4d4d4`，选区为 `rgba(255,255,255,.22)`。

### 3.3 背景层级（由底到浮层）

| token | light | dark | 用途 |
| --- | --- | --- | --- |
| `bgSider` | `#f7f7f7` | `#0e0e0e` | chrome：左导航与主从分栏的列表栏 |
| `bgBase` | `#fcfcfc` | `#121212` | 内容区底色 |
| `bgContainer` | `#ffffff` | `#171717` | 卡片 / 表面 |
| `bgSubtle` | `#f7f7f7` | `#1b1b1b` | 代码块 / 表头 / 标签底 |
| `bgUserBubble` | `#f0f0f0` | `#262626` | 对话流里的用户消息气泡 |
| `bgElevated` | `#ffffff` | `#1f1f1f` | 弹窗 / 下拉 / 浮层 |
| `bgSelectedCard` | `#f0f0f0` | `#1f1f1f` | 选中卡片的底色 |
| `bgSpotlight` | `#171717` | `#e5e5e5` | tooltip / 反色小面 |
| `bgHover` | `rgba(0,0,0,.045)` | `rgba(255,255,255,.055)` | hover 叠加层 / 可选卡片的默认淡底 |
| `bgActive` | `rgba(0,0,0,.07)` | `rgba(255,255,255,.10)` | 按下 / 选中填充 / 未选中卡片的悬停底色 |

### 3.4 交互态

| token | light | dark | 用途 |
| --- | --- | --- | --- |
| `controlFocusBorder` | `#333333` | `#d4d4d4` | 键盘焦点环、Input / Select / 对话输入框聚焦描边 |
| `controlFocusOutline` | `rgba(0,0,0,.16)` | `rgba(255,255,255,.22)` | 聚焦外圈（3px） |
| `controlSelectedBg` | `rgba(0,0,0,.07)` | `rgba(255,255,255,.09)` | 菜单 / 下拉 / 树的选中项 |

- **悬停只改底色、描边、阴影，不改尺寸**；可点击的网格卡片（`Card hoverable`）允许上浮 1px。
- 按下：按钮 `scale: .97`（整行按钮与紧凑按钮组除外）。
- 悬停才出现的操作，必须同时支持键盘聚焦；触屏上常显。
- 输入框与菜单优先使用 antd 主题配置。自定义复合控件把焦点样式画在可见的外框上，可参考 [对话输入框](./app/components/ChatComposerFrame.module.css) 的 `:focus-within`。

### 3.5 文字层级

| token | light | dark | 用途 |
| --- | --- | --- | --- |
| `textPrimary` | `#171717` | `#ededed` | 正文 / 标题 |
| `textSecondary` | `#525252` | `#ababab` | 次要文字 |
| `textTertiary` | `#6b6b6b` | `#8f8f8f` | 辅助、占位 |
| `textDisabled` | `#a3a3a3` | `#565656` | 禁用 / 离线状态点 |
| `textInverse` | `#ffffff` | `#111111` | 实心主色底上的文字 |

### 3.6 边框

| token | light | dark | 用途 |
| --- | --- | --- | --- |
| `borderSecondary` | `rgba(0,0,0,.08)` | `rgba(255,255,255,.08)` | 结构分区线、卡片描边 |
| `border` | `rgba(0,0,0,.12)` | `rgba(255,255,255,.12)` | 控件描边 |
| `borderStrong` | `rgba(0,0,0,.22)` | `rgba(255,255,255,.22)` | hover 描边 |

---

## 4. 阴影 / 圆角 / 动效 / 间距 / 字体

### 4.1 阴影（只表示“浮起”）

| 级别 | token | 用途 |
| --- | --- | --- |
| 0 | 无 | 静态卡片、分组、面板 |
| 1 | `shadowSm` | 悬停抬起、选中列表项、对话输入框、分段控件滑块 |
| 2 | `shadow` | 下拉 / Popover / 建议面板 / 通知（antd `boxShadow`、`boxShadowSecondary`） |
| 3 | `shadowLg` | 弹窗 / 命令面板（antd `Modal.boxShadow`） |

具体数值见 `tokens.ts`。深色下阴影较弱，靠表面明度 + 1px 亮环区分层级。

### 4.2 圆角 `radius`
`xs=4`（标签 / 复选框） · `sm=6`（按钮 / 输入 / 菜单项） · `md=10`（卡片 / 浮层 / 列表项） · `lg=14`（弹窗 / 对话输入框） · `full=999`

嵌套时：**内圆角 = 外圆角 − 内边距**（浮层 10、内边距 4 → 菜单项 6）。

### 4.3 动效 `motion`

| 时长 | 值 | 用途 |
| --- | --- | --- |
| `--bx-dur-press` | 80ms | 按下 |
| `--bx-dur-fast` | 120ms | 悬停变色、退场 |
| `--bx-dur-base` | 180ms | 菜单进场、折叠箭头 |
| `--bx-dur-slow` | 240ms | 弹窗、侧栏、展开收起 |

缓动：`--bx-ease-standard`（原地变化）· `--bx-ease-enter`（进场，减速）· `--bx-ease-exit`（退场，加速）。

- 循环动画仅限：状态点脉冲、`weacon-shimmer`（“正在思考 / 处理”）、加载 spinner。
- 虚拟列表里的行**不要**加进场动画（重新挂载会反复播放），也不要对行高做过渡（破坏滚动锚定）。
- `prefers-reduced-motion` 下全部降级。

### 4.4 间距 `space`（4 的倍数）
`1=4 · 2=8 · 3=12 · 4=16 · 5=20 · 6=24 · 7=32 · 8=40 · 9=48 · 10=64`
组件内小间距用 1–3；模块间距用 4–6；页面级留白用 6–8。

### 4.5 字体 `typography`
- 正文栈 `fontFamily`（`-apple-system` → Inter → 系统 → PingFang SC / 微软雅黑 / Noto Sans CJK 中文兜底）；代码/ID/IP 字段用 `fontFamilyCode`（JetBrains Mono → 系统等宽）。不远程加载字体。
- 版本号、计数等数字加 `className="weacon-tabular"`（等宽数字，刷新不抖动）。
- 字号 `fontSize`（偏小，贴近参考页）：`xs=11 · sm=12 · base=13 · md=14 · lg=16 · xl=20 · xxl=26`。
- 字重 `fontWeight`：`regular=400 · medium=500 · semibold=600 · bold=700`。标题用 semibold + 轻微负字距。
- 行高 `lineHeight`：`tight=1.3 · base=1.5 · relaxed=1.7`。

### 4.6 布局 `layout` / 层级 `zIndex`
- `pageMaxWidth=1160`、`pagePaddingX=24`、`pagePaddingY=24`、`headerHeight=52`、`siderItemHeight=32`。
- `siderWidth=220`（左导航展开）、`siderCollapsedWidth=64`（收起）、`rightPanelWidth=900`（可展开右侧栏默认宽度），拖拽范围 `rightPanelMinWidth=240`～`rightPanelMaxWidth=960`。
- z 轴：`sticky=100 · dropdown=1000 · modal=1200 · message=1400 · tooltip=1500`。

---

## 5. 组件规范（antd）

| 场景 | 用法 |
| --- | --- |
| 主操作 | `<Button type="primary">`（近黑底白字），一屏仅一个 |
| 次操作 | `<Button>`（默认）/ `<Button type="text">`（轻量，如图标按钮） |
| 表格 | `<Table>`，`pagination={false}` 用于短列表；ID/地址列用 `<Typography.Text code>` |
| 状态 | 机器在线状态用**状态点** `<span className="weacon-status-dot" style={{ color }}>`（在线 `colorSuccess` + 脉冲、离线 `textDisabled`、异常 `colorWarningFill`），并**同时给出文字**。业务状态用 `BusinessTag`，`running` 与 `success` 共用绿色标签样式，以文字区分，运行中可加转圈图标。其他类型包括 `warning`（待你处理）、`error` 和 `neutral` |
| 卡片 | `<Card>` 默认描边样式（静态无阴影）；可点击的网格卡片加 `hoverable` |
| 表单 | `<Form>` + `<Input>/<Select>`，控件高度统一 32 |
| 反馈 | `message` / `notification` / `Modal.confirm`——必须经 `App.useApp()` 拿实例（已在 Provider 挂 `<App>`），**不要**直接 `import { message }` 静态调用 |
| 排版布局 | `<Layout>`/`<Flex>`/`<Space>`，间距传 `space[n]`，不手写 margin 拼凑 |
| 图标 | `@ant-design/icons`；纯图标按钮必须带 `aria-label`（+ Tooltip） |
| 可选卡片 | 使用 `.weacon-select-card`，由 `data-active` 或语义适用时的 `aria-current` 表达选中。底色和边框由共享样式绘制。交互优先用原生按钮，其他充当按钮的元素须可聚焦并响应 Enter/Space |
| 分组容器 | 列表栏里的可折叠分组用 `className="weacon-group"` |
| 可展开块 | 工具调用 / 子任务的 `<details>` 加 `className="weacon-disclosure"` |
| 待你处理 | 授权 / 提问卡片用 `className="weacon-ask" data-pending={pending}`（橙色描边与淡底） |
| 对话流 | **用户消息**：浅灰气泡（`bgUserBubble` + `textPrimary`，圆角 `lg`），靠右。**AI 消息**：无底色、无气泡，直接落在画布上；子任务 / 技能 / 命令等 AI 侧卡片只用描边。长消息折叠时用户气泡沿用浅灰底，AI 内容用底部渐隐 |

成组的可选卡片应在默认状态下就能看出每项的边界，触屏和键盘操作时也能定位整块点击区域。未选中卡片用 `bgHover` 作淡底，悬停用 `bgActive` 加强反馈。选中卡片用 `bgSelectedCard`、`borderSecondary` 和 `shadowSm`，悬停时仍显示选中样式。浅色主题使用接近默认态的浅灰底，靠描边和阴影加强选中提示。键盘焦点使用独立描边。表格、菜单和树等紧凑列表通过行结构、分隔或缩进区分条目，沿用各自的行样式。

任务对话、需求对话、临时对话和历史预览共用两套对话面板。调整消息样式时同时检查 [Claude Code 面板](./app/tasks-claude-chat-panel.tsx) 和 [App Server 面板](./app/tasks-app-server-chat-panel.tsx)，覆盖普通消息、长消息折叠和气泡中的附件、提及与引用。待插入的用户消息沿用用户气泡，等待确认的授权卡片沿用业务状态提示。

---

## 6. 页面布局模式（强约束）

业务页放在 `app/(shell)/` 路由组，由共享布局挂载 `AppShell`（见 §8）。页面提供内容区，并经 `useShellHeader` 把标题和业务操作投递到常驻顶栏。

### 6.1 顶栏投递：`useShellHeader`

页面用 `useShellHeader({ title, actions, fullBleed }, deps)`（来自 `app/(shell)/ShellContext`）把标题、右侧业务按钮、内容模式上递到常驻顶栏。跨页跳转顶栏不重挂载，`deps` 变化时刷新（如 actions 里的 `loading`/`disabled` 随页面状态变）。

- `title`：字符串或节点；不传走路由默认（见 `nav.tsx` 的 `pageMetaFromPath`）。
- `actions`：本页业务按钮（如「刷新」「新增」）。一屏只给最主要的一个上 `type="primary"`（见 §3.1）。通知和主题切换等平台级操作由 `AppShell` 提供。
- `fullBleed`：内容模式，见 §6.2。

### 6.2 内容模式：常规留白 vs 全屏（`fullBleed`）

`AppShell` 的内容区有两种模式，由 `fullBleed` 切换：

| 模式 | `fullBleed` | 表现 | 适用 |
| --- | --- | --- | --- |
| **常规**（默认） | `false` / 不传 | Content 带页面留白（`pagePaddingX/Y=24`）+ 居中限宽（`maxWidth=pageMaxWidth=1160`）。内容随文档流自然增高、整页滚动。 | 表单页、列表页、文档型页面（如 `/repos`） |
| **全屏** | `true` | Content **去 padding、去居中限宽**，高度固定为 `calc(100vh - headerHeight)`、`overflow: hidden`。**页面自身不滚动**，由内部分区各自滚动。 | 需要铺满、分区独立滚动的工作台型页面（如 `/devbox` 主从分栏） |

> 全屏模式下，页面根节点应 `height: 100%; minHeight: 0`（让 flex 子项能正确收缩并触发内部滚动）。分区各自设 `overflowY: auto`。

### 6.3 主从分栏（Master–Detail）

「左侧列表选一项 → 右侧看/操作该项详情」的工作台布局，标准做法（活样例：`app/home-view.tsx` = 开发机页）：

- **外层**：`fullBleed: true` + 根 `display: flex; height: 100%; minHeight: 0`。
- **左栏（master）**：**固定宽度** `flex: '0 0 340px'`（禁止用百分比让它随内容抖动），`height: 100%; overflowY: auto`，内部小 padding（`space[3]`），底色 `s.bgSider`，右边界用 `borderInlineEnd: 1px solid ${s.borderSecondary}` 与详情分隔。列表项用 `<Card size="small" className="weacon-select-card" data-active={active}>`（或同类名的 `div`），底色、描边、选中态全部由 `theme/global.css` 绘制。
- **右栏（detail）**：`flex: 1; minWidth: 0`（`minWidth:0` 防止长内容撑破 flex）、`height: 100%; overflowY: auto`，内部 padding `space[5]`。
- **选中态**：用一个 `selectedId` state 驱动；列表加载后若无选中 / 选中项已消失，回落到第一项。
- **详情内嵌滚动块**：详情里的历史 / 日志等「只看当前」的长列表，包在 `maxHeight` + `overflow: auto` 的块里（活样例 `DevboxDetail` 的执行历史块 `maxHeight: 380`），与右栏滚动解耦，避免整屏跟着长列表无限增高。

### 6.4 空态

- 常规模式：`<Empty>` 直接给一段 `type="secondary"` 说明 + 引导下一步操作。
- 全屏模式：空态需外包 `height: 100%` 的 flex 居中容器，否则会贴在左上角。

---

### 6.5 外壳（AppShell）结构（v2）

- 桌面左导航的顺序为品牌（logo + Weacon + 副标题）、导航菜单（`<nav className="weacon-nav">`）、平台能力行（通知 / 主题 / 用户群）、空间切换器（个人 / 团队空间）、账户块。空间切换器在头像正上方，菜单向上展开。桌面左导航默认收起并显示图标入口，刷新后恢复用户在当前浏览器的展开或收起偏好。
- 导航选中项：中性填充（`controlSelectedBg`）+ 字重 500，不带指示条。
- 顶栏标题为页面 `<h1>`（`fontSize.md + 1`，semibold），全局搜索居中。

### 6.6 全局样式与 CSS 变量

- `ThemeProvider` 随首屏 HTML 输出两套主题的 `--bx-*` 变量表，切换主题只改 `<html data-theme>`。
- `theme/global.css`（根 layout 引入）只放 token 无法表达的全局细节：键盘焦点环、细滚动条、按下反馈、导航选中、代码编辑器灰阶、`weacon-select-card` / `weacon-group` / `weacon-disclosure` / `weacon-ask` / `weacon-status-dot` / `weacon-shimmer` / `weacon-tabular` 工具类、`prefers-reduced-motion` 降级。新增全局样式先确认 antd token 不能表达，再写到这里，**禁止**在页面里写全局选择器。
- 例外：登录页左侧品牌面板（`app/login/login.module.css`）固定为深色，不随主题切换，其色值为局部常量。

---

## 7. Token 用法：正确 vs 错误

```tsx
// ✅ 正确：用 antd 组件 + token，自动吃双主题
import { Button, Card, Typography } from 'antd';
import { space } from '@/theme/tokens';
<Card styles={{ body: { padding: space[6] } }}>
  <Button type="primary">保存</Button>
</Card>

// ❌ 错误：硬编码色值 + 散装内联样式（违反规范）
<div style={{ background: '#12151d', border: '1px solid #1e2230', borderRadius: 16 }}>
  <button style={{ background: '#1d1d1f', color: '#fff' }}>保存</button>
</div>
```

需要在自定义 style 里用色值时，走 `getSemantic(mode)`：

```tsx
const { mode } = useTheme();
const s = getSemantic(mode);
<pre style={{ color: s.textSecondary, fontFamily: tokens.typography.fontFamilyCode }} />
```

---

## 8. 参考实现（活样例）

- [共享布局](./app/%28shell%29/layout.tsx)挂载 [`AppShell`](./app/components/AppShell.tsx)，由它提供导航、顶栏和内容区。桌面端空间切换器在左下角账户块上方，主题切换在同一底部区域。移动端的空间和主题切换入口都在顶栏。业务页经 `useShellHeader` 投递 `title`、`actions` 和 `fullBleed`。
- [`app/login/page.tsx`](./app/login/page.tsx)——宽屏左右分栏：左固定深色品牌面板（细网格 + 特性列表），右登录卡（primary `Button` + 错误 `Alert`）；≤900px 只保留登录卡。登录页不套 AppShell。
- [`app/components/DevboxPicker.tsx`](./app/components/DevboxPicker.tsx) + [`DevboxDetailHeader.tsx`](./app/components/DevboxDetailHeader.tsx)——淡底可选卡片和状态点组成机器列表，桌面侧栏与移动端选择浮层复用同一套样式。详情头包含大标题、元信息行（状态 · 地址可复制 · 版本）和操作组，危险操作用 `type="text" danger` 降低视觉权重。
- [`app/repositories-view.tsx`](./app/repositories-view.tsx)——**常规内容模式**样例：套 `AppShell`，随文档流增高、整页滚动；按机分组 `Card` + `Table`。
- [`app/home-view.tsx`](./app/home-view.tsx) + [`app/components/DevboxDetail.tsx`](./app/components/DevboxDetail.tsx)——**全屏主从分栏**样例（见 §6.3）：`fullBleed` + 左固定 340px 卡片列表 + 右详情，两栏各自内部滚动；详情内再嵌 `maxHeight` 滚动的执行历史块。

---

## 9. 维护约束（强约束）

1. **单一事实来源**：所有视觉常量只在 [`theme/tokens.ts`](./theme/tokens.ts) 定义。页面**禁止**硬编码色值 / 阴影 / 圆角，禁止散装内联样式还原 antd 已有能力。
2. **改 token 必回写文档**：新增或修改语义 token / 尺度 token，必须**先改 `tokens.ts`**，并在同一次提交**回写本文档**对应表格（呼应仓库既有的 `ACTION.md` 索引 + `weacon-agent/action-doc/` 详情单一事实来源模式）。
3. **改布局模式必回写文档**：新增/调整内容模式（`fullBleed` 等）或主从分栏约定时，改 `AppShell` / `ShellContext` 的同一次提交须回写 §6 与 §8 的活样例。
4. **命名稳定**：token 命名一旦对外，不轻易改名——页面依赖它。
5. **守卫**：从仓库根目录运行 `node --test platform/bin/design-tokens.test.mjs`。它检查源码中的硬编码色值、圆角、动画或过渡时长，以及两套对话面板的气泡约定。确有例外时在测试的 `ALLOWED` 中记录原因。

### 新功能接入与验收

1. **选布局和参考页面**。常规列表或表单参考仓库页，独立滚动的工作台参考开发机页。顶栏统一使用 `useShellHeader`。
2. **复用主题和组件**。先用 antd 或现有 Weacon 组件，TSX 通过 `getSemantic(mode)` 和尺度 token 取值，CSS 使用 `var(--bx-*)`。反馈通过 `App.useApp()` 调用。
3. **走一遍实际交互**。在浅色和深色下检查默认、悬停、按下、选中、聚焦和禁用态。含搜索时检查命中高亮，含浮层时检查打开、关闭和焦点返回。用键盘确认焦点可见、操作可达，再检查状态标签与正文的可读性。
4. **检查相关场景**。改对话流时核对用户消息灰底和 AI 回复透明底。改动画或响应式布局时，分别检查减少动态效果和窄屏下的实际表现。提交前运行设计守卫。
