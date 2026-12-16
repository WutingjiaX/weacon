// Weacon Platform — Design Tokens（单一事实来源 / Single Source of Truth）
// ===========================================================================
// 本文件是平台所有视觉常量的**唯一来源**。所有页面/组件的颜色、背景、文字、
// 边框、阴影、圆角、间距、字体、动效一律从这里取，禁止在页面里硬编码色值或散装样式
// （bin/design-tokens.test.mjs 会拦截）。
//
// 设计语言「Graphite（石墨）」：结构和交互使用中性色，彩色表达业务状态。
//
// 分三层：
//   ① primitive —— 原始调色板（纯中性灰 + 状态色）。只在本文件内引用。
//   ② semantic  —— 语义 token，分 light / dark 两份，字段完全一致。页面用它。
//   ③ 输出      —— antd ThemeConfig（lightTheme / darkTheme）与 --bx-* CSS 变量。
//
// 消费方式：
//   · TSX 内联样式：getSemantic(mode).xxx / radius.xx / space[n]
//   · CSS / CSS Module / 动效：var(--bx-*)（见 buildCssVariables）
//
// 维护约束：新增/修改语义 token 必须在本文件改，并回写 DESIGN.md 的 token 表。
// ===========================================================================

import type { ThemeConfig } from 'antd';
import { theme as antdTheme } from 'antd';

// ---------------------------------------------------------------------------
// ① Primitive —— 原始调色板
// ---------------------------------------------------------------------------

/** 纯中性灰阶（零色相）。light 与 dark 的结构色都从这里或其同族深色取。 */
const neutral = {
  0: '#ffffff',
  25: '#fcfcfc',
  50: '#f7f7f7',
  100: '#f0f0f0',
  200: '#e5e5e5',
  300: '#d4d4d4',
  400: '#a3a3a3',
  500: '#6b6b6b', // 辅助文字：在 #f7f7f7 上仍 ≥ 4.5:1
  600: '#525252',
  700: '#3d3d3d',
  800: '#333333',
  900: '#171717', // 墨黑：浅色主色
  950: '#000000',
} as const;

/** 深色主题的表面阶梯（由底到浮层）。 */
const night = {
  chrome: '#0e0e0e',
  base: '#121212',
  container: '#171717',
  subtle: '#1b1b1b',
  elevated: '#1f1f1f',
  bubble: '#262626',
} as const;

/** 状态色和链接色。文字用色在对应主题底上均 ≥ 4.5:1。 */
const accent = {
  indigo: '#4f5bd5',
  indigoDark: '#8f98ff',
  blue: '#285fce',
  blueDark: '#6ea0ff',
  activityGreen: '#2fb344', // 运行指示图标、状态点与需求关联图标
  green: '#15803d',
  greenDark: '#3dd68c',
  amber: '#a14f06', // 文字
  amberFill: '#c96a04', // 状态点 / 边框（非文字，≥ 3:1）
  amberDark: '#f5a524',
  red: '#cf222e',
  redDark: '#ff6b6b',
} as const;

// ---------------------------------------------------------------------------
// ② Semantic —— 语义 token（页面只用这一层）
// ---------------------------------------------------------------------------

export interface SemanticTokens {
  // 主色 / 功能色
  colorPrimary: string; // 墨黑 / 近白：主按钮、强调
  colorPrimaryHover: string;
  colorPrimaryActive: string;
  colorInfo: string; // 信息提示
  colorSuccess: string; // 完成 / 在线
  colorWarning: string; // 待你处理（文字用色）
  colorWarningFill: string; // 待你处理（状态点 / 边框）
  colorError: string; // 失败
  colorRunning: string; // 运行中
  colorRequirementLink: string; // 需求关联图标
  colorLink: string;
  colorChatLink: string; // 对话正文链接
  /** 中性强调色：自定义控件、强调文本与描边。 */
  colorAccent: string;
  /** 中性强调底：文字选区、搜索命中高亮。 */
  colorAccentSoft: string;

  // 背景层级（由底到浮层）
  bgBase: string; // 内容区底色
  bgContainer: string; // 卡片 / 表面
  bgElevated: string; // 弹窗 / 下拉 / 浮层
  bgSelectedCard: string; // 可选卡片的选中底色
  bgSpotlight: string; // tooltip / 反色小面
  bgHover: string; // hover 叠加层
  bgActive: string; // 按下叠加层
  bgSider: string; // chrome：左导航与主从分栏的列表栏
  bgSubtle: string; // 次级表面：代码块 / 表头 / 标签底
  bgUserBubble: string; // 对话流里用户消息气泡（浅灰）；AI 消息无底色

  // 交互态
  controlFocusBorder: string;
  controlFocusOutline: string;
  controlSelectedBg: string; // 选中项的中性填充

  // 文字层级
  textPrimary: string;
  textSecondary: string;
  textTertiary: string;
  textDisabled: string;
  textInverse: string; // 反色底上的文字

  // 边框
  border: string; // 控件描边
  borderSecondary: string; // 结构分区线 / 卡片描边
  borderStrong: string; // hover 描边

  // 阴影：只表示“浮起”。静态内容用边框分区，不加阴影。
  shadowSm: string; // 1 级：悬停 / 选中 / 输入框容器
  shadow: string; // 2 级：下拉 / Popover / 通知
  shadowLg: string; // 3 级：弹窗 / 命令面板
}

/** 浅色主题（默认）。 */
export const lightSemantic: SemanticTokens = {
  colorPrimary: neutral[900],
  colorPrimaryHover: neutral[800],
  colorPrimaryActive: neutral[950],
  colorInfo: accent.indigo,
  colorSuccess: accent.green,
  colorWarning: accent.amber,
  colorWarningFill: accent.amberFill,
  colorError: accent.red,
  colorRunning: accent.activityGreen,
  colorRequirementLink: accent.activityGreen,
  colorLink: neutral[800],
  colorChatLink: accent.blue,
  colorAccent: neutral[800],
  colorAccentSoft: 'rgba(0, 0, 0, 0.16)',

  bgBase: neutral[25],
  bgContainer: neutral[0],
  bgElevated: neutral[0],
  bgSelectedCard: neutral[100],
  bgSpotlight: neutral[900],
  bgHover: 'rgba(0, 0, 0, 0.045)',
  bgActive: 'rgba(0, 0, 0, 0.07)',
  bgSider: neutral[50],
  bgSubtle: neutral[50],
  bgUserBubble: neutral[100],

  controlFocusBorder: neutral[800],
  controlFocusOutline: 'rgba(0, 0, 0, 0.16)',
  controlSelectedBg: 'rgba(0, 0, 0, 0.07)',

  textPrimary: neutral[900],
  textSecondary: neutral[600],
  textTertiary: neutral[500],
  textDisabled: neutral[400],
  textInverse: neutral[0],

  border: 'rgba(0, 0, 0, 0.12)',
  borderSecondary: 'rgba(0, 0, 0, 0.08)',
  borderStrong: 'rgba(0, 0, 0, 0.22)',

  shadowSm: '0 1px 2px rgba(0, 0, 0, 0.06), 0 1px 3px rgba(0, 0, 0, 0.05)',
  shadow:
    '0 0 0 1px rgba(0, 0, 0, 0.06), 0 4px 8px -2px rgba(0, 0, 0, 0.08), 0 12px 24px -6px rgba(0, 0, 0, 0.10)',
  shadowLg:
    '0 0 0 1px rgba(0, 0, 0, 0.07), 0 8px 16px -4px rgba(0, 0, 0, 0.10), 0 28px 56px -12px rgba(0, 0, 0, 0.24)',
};

/** 深色主题。主色反相为近白，延续无彩色语言。 */
export const darkSemantic: SemanticTokens = {
  colorPrimary: '#ededed',
  colorPrimaryHover: neutral[0],
  colorPrimaryActive: neutral[300],
  colorInfo: accent.indigoDark,
  colorSuccess: accent.greenDark,
  colorWarning: accent.amberDark,
  colorWarningFill: accent.amberDark,
  colorError: accent.redDark,
  colorRunning: accent.activityGreen,
  colorRequirementLink: accent.activityGreen,
  colorLink: neutral[300],
  colorChatLink: accent.blueDark,
  colorAccent: neutral[300],
  colorAccentSoft: 'rgba(255, 255, 255, 0.20)',

  bgBase: night.base,
  bgContainer: night.container,
  bgElevated: night.elevated,
  bgSelectedCard: night.elevated,
  bgSpotlight: neutral[200],
  bgHover: 'rgba(255, 255, 255, 0.055)',
  bgActive: 'rgba(255, 255, 255, 0.10)',
  bgSider: night.chrome,
  bgSubtle: night.subtle,
  bgUserBubble: night.bubble,

  controlFocusBorder: neutral[300],
  controlFocusOutline: 'rgba(255, 255, 255, 0.22)',
  controlSelectedBg: 'rgba(255, 255, 255, 0.09)',

  textPrimary: '#ededed',
  textSecondary: '#ababab',
  textTertiary: '#8f8f8f',
  textDisabled: '#565656',
  textInverse: '#111111',

  border: 'rgba(255, 255, 255, 0.12)',
  borderSecondary: 'rgba(255, 255, 255, 0.08)',
  borderStrong: 'rgba(255, 255, 255, 0.22)',

  shadowSm: '0 1px 2px rgba(0, 0, 0, 0.5), 0 0 0 1px rgba(255, 255, 255, 0.05)',
  shadow: '0 0 0 1px rgba(255, 255, 255, 0.09), 0 12px 28px -6px rgba(0, 0, 0, 0.6)',
  shadowLg: '0 0 0 1px rgba(255, 255, 255, 0.11), 0 28px 64px -12px rgba(0, 0, 0, 0.75)',
};

/** 终端固定为深色，不随主题切换。xterm 需要真实色值，不能用 CSS 变量。 */
export const terminal = {
  background: '#111111',
  foreground: '#d4d4d4',
  textStrong: '#ffffff',
  cursor: neutral[300],
  selection: 'rgba(255, 255, 255, 0.22)',
  border: 'rgba(255, 255, 255, 0.12)',
  borderStrong: 'rgba(255, 255, 255, 0.42)',
  fill: 'rgba(255, 255, 255, 0.08)',
  error: accent.redDark,
  errorBorder: 'rgba(255, 107, 107, 0.55)',
  errorFill: 'rgba(255, 107, 107, 0.16)',
} as const;

// ---------------------------------------------------------------------------
// 与主题无关的尺度 token（圆角 / 动效 / 间距 / 字体 / 层级 / 布局）
// ---------------------------------------------------------------------------

/** 圆角。嵌套时：内圆角 = 外圆角 − 内边距。 */
export const radius = {
  xs: 4, // 标签 / 复选框
  sm: 6, // 按钮 / 输入框 / 菜单项
  md: 10, // 卡片 / 浮层
  lg: 14, // 弹窗 / 对话输入框
  full: 999,
} as const;

/** 动效。进场减速、退场加速且更短；循环动画只用于“运行中”。 */
export const motion = {
  duration: {
    press: 80, // 按下
    fast: 120, // 悬停变色 / 退场
    base: 180, // 菜单进场 / 折叠箭头
    slow: 240, // 弹窗 / 侧栏 / 展开收起
  },
  easing: {
    standard: 'cubic-bezier(0.2, 0, 0, 1)',
    enter: 'cubic-bezier(0.16, 1, 0.3, 1)',
    exit: 'cubic-bezier(0.4, 0, 1, 1)',
  },
} as const;

/** 间距刻度（4 的倍数）。 */
export const space = {
  0: 0,
  1: 4,
  2: 8,
  3: 12,
  4: 16,
  5: 20,
  6: 24,
  7: 32,
  8: 40,
  9: 48,
  10: 64,
} as const;

/** 字体。system 栈 + 等宽栈（用于 agentId / ip 等代码字段）。 */
export const typography = {
  fontFamily:
    '-apple-system, BlinkMacSystemFont, "Inter", ui-sans-serif, system-ui, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Noto Sans SC", Helvetica, Arial, sans-serif',
  fontFamilyCode:
    '"JetBrains Mono", ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
  fontSize: {
    xs: 11,
    sm: 12,
    base: 13, // 正文基准
    md: 14,
    lg: 16,
    xl: 20,
    xxl: 26,
  },
  fontWeight: {
    regular: 400,
    medium: 500,
    semibold: 600,
    bold: 700,
  },
  lineHeight: {
    tight: 1.3,
    base: 1.5,
    relaxed: 1.7,
  },
} as const;

/** 布局尺度。 */
export const layout = {
  pageMaxWidth: 1160, // 主内容最大宽度
  pagePaddingX: space[6], // 24
  pagePaddingY: space[6], // 24
  headerHeight: 52,
  siderItemHeight: 32, // 左导航菜单项高度
  siderWidth: 220, // 左侧导航栏展开宽度
  siderCollapsedWidth: 64, // 左侧导航栏收起宽度
  rightPanelWidth: 900, // 可展开右侧栏默认宽度
  rightPanelMinWidth: 240, // 拖拽调整下限
  rightPanelMaxWidth: 960, // 拖拽调整上限
} as const;

/** z-index 层级。 */
export const zIndex = {
  base: 0,
  sticky: 100,
  dropdown: 1000,
  modal: 1200,
  message: 1400,
  tooltip: 1500,
} as const;

// ---------------------------------------------------------------------------
// ③-a CSS 变量 —— 供 theme/global.css、CSS Module 与内联动效消费
// ---------------------------------------------------------------------------

const kebab = (name: string) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const declarations = (entries: Array<[string, string]>) =>
  entries.map(([name, value]) => `--bx-${name}:${value};`).join('');

/**
 * 生成两套主题的 --bx-* 变量样式表。ThemeProvider 把它随首屏 HTML 输出，
 * 切换主题只改 <html data-theme>。
 */
export function buildCssVariables(): string {
  const semantic = (s: SemanticTokens) =>
    declarations(Object.entries(s).map(([name, value]) => [kebab(name), value as string]));
  const scales = declarations([
    ...Object.entries(radius).map(([name, value]): [string, string] => [`radius-${name}`, `${value}px`]),
    ...Object.entries(motion.duration).map(([name, value]): [string, string] => [`dur-${name}`, `${value}ms`]),
    ...Object.entries(motion.easing).map(([name, value]): [string, string] => [`ease-${name}`, value]),
    ['font-code', typography.fontFamilyCode],
  ]);
  return `:root{${scales}${semantic(lightSemantic)}}:root[data-theme='dark']{${semantic(darkSemantic)}}`;
}

// ---------------------------------------------------------------------------
// ③-b antd 映射 —— ThemeConfig（交给 ConfigProvider）
// ---------------------------------------------------------------------------

/** 状态色的柔和底与描边（Tag / Alert 等）。 */
function tint(hex: string, alpha: number): string {
  const channel = (offset: number) => parseInt(hex.slice(offset, offset + 2), 16);
  return `rgba(${channel(1)}, ${channel(3)}, ${channel(5)}, ${alpha})`;
}

/**
 * antd 的算法会从种子色推导出实际色板（深色下连主色本身都会被改写，浅色近黑主色
 * 推导出的选中底是深灰）。这里在算法链末尾把用到的色值钉回语义 token，保证
 * antd 组件与自定义样式看到的是同一套颜色。
 */
function pinColors(s: SemanticTokens, dark: boolean) {
  const soft = dark ? 0.12 : 0.08;
  const line = dark ? 0.32 : 0.28;
  const status = (name: 'Success' | 'Warning' | 'Error' | 'Info', color: string) => ({
    [`color${name}`]: color,
    [`color${name}Bg`]: tint(color, soft),
    [`color${name}BgHover`]: tint(color, soft + 0.06),
    [`color${name}Border`]: tint(color, line),
    [`color${name}BorderHover`]: tint(color, line + 0.2),
    [`color${name}Hover`]: color,
    [`color${name}Active`]: color,
    [`color${name}Text`]: color,
    [`color${name}TextHover`]: color,
    [`color${name}TextActive`]: color,
  });
  return {
    colorPrimary: s.colorPrimary,
    colorPrimaryHover: s.colorPrimaryHover,
    colorPrimaryActive: s.colorPrimaryActive,
    colorPrimaryBg: s.controlSelectedBg,
    colorPrimaryBgHover: s.bgActive,
    colorPrimaryBorder: s.borderStrong,
    colorPrimaryBorderHover: s.borderStrong,
    colorPrimaryText: s.colorPrimary,
    colorPrimaryTextHover: s.colorPrimaryHover,
    colorPrimaryTextActive: s.colorPrimaryActive,
    ...status('Success', s.colorSuccess),
    ...status('Warning', s.colorWarning),
    ...status('Error', s.colorError),
    ...status('Info', s.colorInfo),
    colorErrorBgFilledHover: tint(s.colorError, soft + 0.06),
    colorErrorBgActive: tint(s.colorError, soft + 0.1),
    colorLink: s.colorLink,
    colorLinkHover: s.colorLink,
    colorLinkActive: s.colorLink,
  };
}

/** 把一份语义 token + 尺度 token 组装成 antd ThemeConfig。 */
function buildTheme(s: SemanticTokens, dark: boolean): ThemeConfig {
  const seconds = (ms: number) => `${ms / 1000}s`;
  const baseAlgorithm = dark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm;
  const pinned = pinColors(s, dark);
  // 表单类控件共用的 hover / focus 表现：灰描边加深 → 强描边 + 柔和外圈。
  const field = {
    borderRadiusSM: radius.sm,
    hoverBorderColor: s.borderStrong,
    activeBorderColor: s.controlFocusBorder,
    activeShadow: `0 0 0 3px ${s.controlFocusOutline}`,
  };

  return {
    cssVar: { key: 'weacon' }, // 输出 CSS 变量，便于双主题切换与运行时消费
    algorithm: [baseAlgorithm, (_seed, map) => ({ ...map!, ...pinned })],
    token: {
      colorPrimary: s.colorPrimary,
      colorInfo: s.colorInfo,
      colorSuccess: s.colorSuccess,
      colorWarning: s.colorWarning,
      colorError: s.colorError,
      colorLink: s.colorLink,
      linkDecoration: 'underline',
      linkHoverDecoration: 'underline',
      linkFocusDecoration: 'underline',

      colorBgBase: dark ? s.bgBase : neutral[0],
      colorBgLayout: s.bgBase,
      colorBgContainer: s.bgContainer,
      colorBgElevated: s.bgElevated,
      colorBgSpotlight: s.bgSpotlight,

      colorText: s.textPrimary,
      colorTextSecondary: s.textSecondary,
      colorTextTertiary: s.textTertiary,
      colorTextQuaternary: s.textDisabled,
      // 实心主色底上的文字走反色（浅色白字 / 深色黑字）。
      colorTextLightSolid: s.textInverse,

      colorBorder: s.border,
      colorBorderSecondary: s.borderSecondary,

      controlOutline: s.controlFocusOutline,
      controlItemBgHover: s.bgHover,
      controlItemBgActive: s.controlSelectedBg,
      controlItemBgActiveHover: s.bgActive,
      colorBgTextHover: s.bgHover,
      colorBgTextActive: s.bgActive,
      colorFillQuaternary: s.bgSubtle,

      borderRadius: radius.sm,
      borderRadiusLG: radius.md,
      borderRadiusSM: radius.xs,

      fontFamily: typography.fontFamily,
      fontFamilyCode: typography.fontFamilyCode,
      fontSize: typography.fontSize.base,
      fontWeightStrong: typography.fontWeight.semibold,

      // 阴影：2 级用于浮层，1 级用于轻微抬起；3 级只在 Modal 上覆盖。
      boxShadow: s.shadow,
      boxShadowSecondary: s.shadow,
      boxShadowTertiary: s.shadowSm,

      motionDurationFast: seconds(motion.duration.fast),
      motionDurationMid: seconds(motion.duration.base),
      motionDurationSlow: seconds(motion.duration.slow),
      motionEaseInOut: motion.easing.standard,
      motionEaseOut: motion.easing.enter,
      motionEaseOutCirc: motion.easing.enter,
      motionEaseInOutCirc: motion.easing.standard,

      controlHeight: 32,
      lineWidth: 1,
      wireframe: false,
    },
    components: {
      Button: {
        controlHeight: 32,
        borderRadius: radius.sm,
        borderRadiusSM: radius.sm,
        primaryShadow: 'none',
        defaultShadow: 'none',
        dangerShadow: 'none',
        fontWeight: typography.fontWeight.medium as number,
        defaultBg: s.bgContainer,
        defaultBorderColor: s.border,
        defaultHoverBg: s.bgSubtle,
        defaultHoverColor: s.textPrimary,
        defaultHoverBorderColor: s.borderStrong,
        defaultActiveBg: s.bgActive,
        defaultActiveColor: s.textPrimary,
        defaultActiveBorderColor: s.borderStrong,
        textHoverBg: s.bgHover,
        textTextHoverColor: s.textPrimary,
        textTextColor: s.textSecondary,
        paddingInline: space[3],
      },
      Card: {
        borderRadiusLG: radius.md,
        boxShadowTertiary: 'none',
        paddingLG: space[5],
      },
      Table: {
        borderRadius: radius.md,
        headerBg: s.bgSubtle,
        headerColor: s.textSecondary,
        headerBorderRadius: radius.md,
        headerSplitColor: 'transparent',
        borderColor: s.borderSecondary,
        rowHoverBg: s.bgSubtle,
        rowSelectedBg: s.controlSelectedBg,
        rowSelectedHoverBg: s.bgActive,
        cellPaddingBlock: space[3],
        fontSize: typography.fontSize.base,
      },
      Input: { ...field, borderRadius: radius.sm, controlHeight: 32 },
      InputNumber: { ...field, borderRadius: radius.sm },
      DatePicker: { ...field, borderRadius: radius.sm },
      Mentions: field,
      Select: {
        borderRadius: radius.sm,
        borderRadiusSM: radius.sm,
        controlHeight: 32,
        hoverBorderColor: s.borderStrong,
        activeBorderColor: s.controlFocusBorder,
        activeOutlineColor: s.controlFocusOutline,
        optionSelectedBg: s.controlSelectedBg,
        optionActiveBg: s.bgHover,
      },
      Modal: {
        borderRadiusLG: radius.lg,
        boxShadow: s.shadowLg,
        contentBg: s.bgElevated,
        headerBg: s.bgElevated,
        titleFontSize: typography.fontSize.lg,
      },
      Tag: { borderRadiusSM: radius.xs, defaultBg: s.bgSubtle, defaultColor: s.textSecondary },
      Tabs: {
        itemColor: s.textSecondary,
        itemHoverColor: s.textPrimary,
        itemSelectedColor: s.textPrimary,
        itemActiveColor: s.textPrimary,
        inkBarColor: s.colorPrimary,
        titleFontSize: typography.fontSize.base,
      },
      Segmented: {
        itemSelectedBg: dark ? s.bgActive : s.bgElevated,
        trackBg: s.controlSelectedBg,
        itemColor: s.textSecondary,
        itemHoverColor: s.textPrimary,
        itemHoverBg: s.bgHover,
        itemSelectedColor: s.textPrimary,
      },
      Tooltip: { borderRadius: radius.sm },
      Popover: { borderRadiusLG: radius.md },
      Progress: { defaultColor: s.colorPrimary },
      Switch: { handleShadow: s.shadowSm },
      // 浮层圆角 10 − 内边距 4 = 菜单项圆角 6。
      Dropdown: { borderRadiusLG: radius.md, borderRadiusSM: radius.sm },
      Alert: { borderRadiusLG: radius.md },
      Empty: { colorTextDescription: s.textTertiary },
      Tree: { borderRadius: radius.sm, nodeSelectedBg: s.controlSelectedBg, nodeHoverBg: s.bgHover },
      Menu: {
        itemBg: 'transparent',
        itemColor: s.textSecondary,
        itemHoverBg: s.bgHover,
        itemHoverColor: s.textPrimary,
        itemSelectedBg: s.controlSelectedBg,
        itemSelectedColor: s.textPrimary,
        itemActiveBg: s.bgActive,
        subMenuItemBg: 'transparent',
        groupTitleColor: s.textTertiary,
        itemMarginBlock: 2,
        itemMarginInline: 0,
        itemHeight: layout.siderItemHeight,
        itemBorderRadius: radius.sm,
        iconSize: 15,
        fontSize: typography.fontSize.base,
        activeBarWidth: 0,
        activeBarHeight: 0,
      },
      Layout: {
        headerBg: s.bgContainer,
        bodyBg: s.bgBase,
        headerHeight: layout.headerHeight,
        siderBg: s.bgSider,
      },
    },
  };
}

/** 浅色主题（默认）。传给 ConfigProvider 的 theme。 */
export const lightTheme: ThemeConfig = buildTheme(lightSemantic, false);

/** 深色主题。 */
export const darkTheme: ThemeConfig = buildTheme(darkSemantic, true);

export type ThemeMode = 'light' | 'dark';
export type ThemePreference = ThemeMode | 'system';

/** 按模式取 antd ThemeConfig。 */
export function getTheme(mode: ThemeMode): ThemeConfig {
  return mode === 'dark' ? darkTheme : lightTheme;
}

/** 按模式取语义 token（页面里需要直接消费色值时用，如自定义 style）。 */
export function getSemantic(mode: ThemeMode): SemanticTokens {
  return mode === 'dark' ? darkSemantic : lightSemantic;
}

// 供非主题相关消费方直接引用
export const tokens = {
  neutral,
  accent,
  radius,
  motion,
  space,
  typography,
  layout,
  zIndex,
} as const;
