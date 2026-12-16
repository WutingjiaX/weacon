import { Suspense } from 'react';
import TasksView from '../../tasks-view';

// 任务页 server wrapper。
// ---------------------------------------------------------------------------
// 与开发机页同构：真正的 UI 是 client 组件 TasksView。这里只包一层 server
// 页面导出 route segment config。force-dynamic 关掉全路由缓存，保证每次请求都命中
// server / middleware 链路（登录门控由 middleware 的通配 matcher 覆盖）。
// ---------------------------------------------------------------------------

export const dynamic = 'force-dynamic';

export default function TasksPage() {
  return (
    <Suspense fallback={null}>
      <TasksView />
    </Suspense>
  );
}
