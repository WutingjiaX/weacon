'use client';

import { ConfigProvider, Menu } from 'antd';
import type { MenuProps } from 'antd';
import { EllipsisOutlined } from '@ant-design/icons';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, typography } from '@/theme/tokens';
import styles from './MobileNavigation.module.css';

/** Only the top row is icon-only; overflow and nested menus retain their labels. */
export function MobileNavigation({ items, activeKey, onSelect }: {
  items: MenuProps['items'];
  activeKey: string;
  onSelect?: (key: string) => void;
}) {
  const { mode } = useTheme();
  const s = getSemantic(mode);

  return (
    <ConfigProvider theme={{ components: { Menu: {
      iconSize: typography.fontSize.lg,
      horizontalItemSelectedBg: s.bgActive,
      horizontalItemBorderRadius: radius.sm,
      activeBarHeight: 2,
    } } }}>
      <Menu
        className={styles.navigation}
        aria-label="页面导航"
        mode="horizontal"
        selectedKeys={[activeKey]}
        items={items}
        overflowedIndicator={<EllipsisOutlined aria-label="更多导航" />}
        onClick={({ key }) => onSelect?.(String(key))}
        style={{ minWidth: 0, flex: 1, background: 'transparent', borderBottom: 0 }}
      />
    </ConfigProvider>
  );
}
