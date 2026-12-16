import type { Metadata } from 'next';
import { AntdProvider } from './AntdProvider';
import './styles.css';

export const metadata: Metadata = { title: 'Weacon Metrics', description: 'Weacon platform independent analytics dashboard' };


export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN">
      <body>
        <AntdProvider>{children}</AntdProvider>
      </body>
    </html>
  );
}
