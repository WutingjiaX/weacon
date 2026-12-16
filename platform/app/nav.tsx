'use client';

// Weacon Platform — 共享左导航
// ===========================================================================
// 各页面（开发机 / 任务 …）共用同一份 NAV_ITEMS，并用 useNav() 拿到 onNavSelect
// 做路由跳转。新增页面：这里加一个 { key, icon, label } + 在 KEY_TO_PATH 里补一条
// 应用内相对路由即可（key 同时用作各页 <AppShell activeKey>）。
//
// ⚠️ basePath 陷阱：router.push()（next/navigation）**会自动补 basePath**，所以这里
// 传的是**应用内相对路径**（如 '/tasks'），**不要**再用 withBase() 手动拼——否则会
// 叠成 /weacon/weacon/tasks 而 404。（对比：原生 window.location / fetch 不会自动补，
// 那些地方才需要 withBase()，见 app/lib/basePath.ts。）
// ===========================================================================

import { useRouter } from 'next/navigation';
import { useCallback } from 'react';
import type { MenuProps } from 'antd';
import {
  ApartmentOutlined,
  ApiOutlined,
  CrownOutlined,
  CheckCircleOutlined,
  CodeOutlined,
  DesktopOutlined,
  ClockCircleOutlined,
  FileTextOutlined,
  FolderOpenOutlined,
  LinkOutlined,
  ProductOutlined,
  ProfileOutlined,
  RobotOutlined,
  TeamOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';

export const BEFORE_TEAM_SCOPE_CHANGE_EVENT = 'weacon:before-team-scope-change';
export interface BeforeTeamScopeChangeDetail { proceed: () => void }

export const BEFORE_SHELL_NAVIGATION_EVENT = 'weacon:before-shell-navigation';

export interface BeforeShellNavigationDetail {
  path: string;
}

export const NAV_ITEMS: MenuProps['items'] = [
  { key: 'devbox', icon: <DesktopOutlined />, label: '开发机' },
  { key: 'tasks', icon: <ApartmentOutlined />, label: '任务空间' },
  { key: 'approvals', icon: <CheckCircleOutlined />, label: '审批中心' },
  { key: 'requirements', icon: <FileTextOutlined />, label: '需求空间' },
  { key: 'scheduled-tasks', icon: <ClockCircleOutlined />, label: '定时任务' },
  { key: 'agent-configs', icon: <ThunderboltOutlined />, label: 'Agent 管理' },
  { key: 'bots', icon: <RobotOutlined />, label: '机器人配置' },
  {
    key: 'team-space',
    icon: <ProductOutlined />,
    label: '团队空间',
    children: [
      { key: 'scripts', icon: <CodeOutlined />, label: '脚本管理' },
      { key: 'repositories', icon: <FolderOpenOutlined />, label: '脚本配置' },
      { key: 'repository-templates', icon: <ProfileOutlined />, label: '仓库模板' },
      { key: 'team-bots', icon: <RobotOutlined />, label: '团队机器人' },
      { key: 'orca-connectors', icon: <LinkOutlined />, label: 'Orca 连接器' },
      { key: 'team-config', icon: <ApiOutlined />, label: '团队配置' },
      { key: 'team-digital-employees', icon: <TeamOutlined />, label: '数字员工' },
    ],
  },
  { key: 'super-admin', icon: <CrownOutlined />, label: '超级管理员' },
];

// 菜单 key → 应用内相对路由（不含 basePath，router.push 会自动补）。
const KEY_TO_PATH: Record<string, string> = {
  devbox: '/devbox',
  tasks: '/tasks',
  approvals: '/approvals',
  'scheduled-tasks': '/scheduled-tasks',
  'agent-configs': '/agents',
  bots: '/bots',
  'team-bots': '/team-bots',
  'orca-connectors': '/orca-connectors',
  requirements: '/requirements',
  repositories: '/repositories',
  scripts: '/scripts',
  'team-config': '/team-config',
  'team-digital-employees': '/team-digital-employees',
  'repository-templates': '/repository-templates',
  'super-admin': '/super-admin',
  settings: '/settings',
};

// 每个页面的 key + 默认标题（常驻 layout 按 pathname 推导 activeKey/title 用）。
// 页面可用 useShellHeader 覆盖 title（如需动态标题），不覆盖则用这里的默认值。
export const PAGE_META: Record<string, { key: string; title: string }> = {
  devbox: { key: 'devbox', title: '开发机' },
  tasks: { key: 'tasks', title: '任务' },
  approvals: { key: 'approvals', title: '审批中心' },
  'scheduled-tasks': { key: 'scheduled-tasks', title: '定时任务' },
  agents: { key: 'agent-configs', title: 'Agent 管理' },
  bots: { key: 'bots', title: '机器人配置' },
  'team-bots': { key: 'team-bots', title: '团队机器人' },
  'orca-connectors': { key: 'orca-connectors', title: 'Orca 连接器' },
  requirements: { key: 'requirements', title: '需求空间' },
  repositories: { key: 'repositories', title: '脚本配置' },
  scripts: { key: 'scripts', title: '脚本管理' },
  teams: { key: 'teams', title: '人员管理' },
  'team-config': { key: 'team-config', title: '团队配置' },
  'team-digital-employees': { key: 'team-digital-employees', title: '数字员工' },
  'repository-templates': { key: 'repository-templates', title: '仓库模板' },
  'super-admin': { key: 'super-admin', title: '超级管理员' },
  settings: { key: 'settings', title: '个人设置' },
};

/** 从 pathname（已剥 basePath）推导当前页的 { key, title }；不匹配回退到 devbox。 */
export function pageMetaFromPath(pathname: string): { key: string; title: string } {
  // pathname 形如 /devbox、/tasks（Next 已剥掉 basePath）。取第一段。
  const seg = pathname.split('/').filter(Boolean)[0] ?? 'devbox';
  return PAGE_META[seg] ?? PAGE_META.devbox;
}

/** 返回一个 onNavSelect：按菜单 key 跳到对应路由（basePath 由 router.push 自动补）。 */
export function useNav() {
  const router = useRouter();
  return useCallback(
    (key: string) => {
      const path = KEY_TO_PATH[key];
      if (!path) return;
      const event = new CustomEvent<BeforeShellNavigationDetail>(BEFORE_SHELL_NAVIGATION_EVENT, {
        cancelable: true,
        detail: { path },
      });
      if (window.dispatchEvent(event)) router.push(path);
    },
    [router],
  );
}
