'use client';

import { ConfigProvider, theme } from 'antd';

export function AntdProvider({ children }: Readonly<{ children: React.ReactNode }>) {
	return <ConfigProvider theme={{
		algorithm: theme.darkAlgorithm,
		token: {
			colorPrimary: '#4ad7b3', colorInfo: '#5ba7ff', colorSuccess: '#54d38a',
			colorWarning: '#f7ad58', colorBgBase: '#071018', colorBgContainer: '#0d1822',
			colorBorder: '#20303d', borderRadius: 10, fontSize: 14,
		},
		components: {
			Card: { colorBgContainer: '#0d1822' },
			Layout: { bodyBg: '#071018', headerBg: 'rgba(7, 16, 24, .88)' },
			Table: { headerBg: '#101e2a', rowHoverBg: '#101e2a' },
		},
	}}>{children}</ConfigProvider>;
}
