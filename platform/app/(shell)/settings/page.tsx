import SettingsView from '../../settings-view';

// 个人设置页 server wrapper（挂在 {basePath}/settings）。
// 入口在左下角头像 popover 的「个人设置」；UI 是 client 组件 SettingsView。
// force-dynamic 关掉全路由缓存，保证命中 server / middleware 登录门控链路。

export const dynamic = 'force-dynamic';

export default function SettingsPage() {
  return <SettingsView />;
}
