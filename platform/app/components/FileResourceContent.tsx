'use client';

import type { ReactNode } from 'react';
import { Button, Empty, Flex, Spin, Typography } from 'antd';
import { DownloadOutlined, FileOutlined } from '@ant-design/icons';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, space } from '@/theme/tokens';
import { filePreviewKind } from '../lib/filePreview';

/** Shared rendering extracted from the Task file panel. Text remains the caller's existing editor. */
export function FileResourceContent({ path, file, loading, previewUrl, downloadUrl, onError, children }: {
  path: string;
  file: { ok: boolean; binary?: boolean; size?: number; error?: string } | null;
  loading: boolean;
  previewUrl: string | null;
  downloadUrl: string | null;
  onError: (error: string) => void;
  children?: ReactNode;
}) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const previewKind = filePreviewKind(path);
  const centered = { width: '100%', height: '100%', padding: space[4], overflow: 'auto' };
  if (loading) return <Flex justify="center" style={{ padding: space[6] }}><Spin size="small" /></Flex>;
  if (file?.ok && previewKind === 'image' && previewUrl) return <Flex align="center" justify="center" style={centered}>
    <img src={previewUrl} alt={path.split('/').pop() ?? '图片预览'}
      style={{ display: 'block', maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }} onError={() => onError('图片预览加载失败')} />
  </Flex>;
  if (file?.ok && previewKind === 'pdf' && previewUrl) return <iframe src={previewUrl} title={path.split('/').pop() ?? 'PDF 预览'}
    style={{ width: '100%', height: '100%', border: 0 }} onError={() => onError('PDF 预览加载失败')} />;
  if (file?.ok && previewKind === 'audio' && previewUrl) return <Flex align="center" justify="center" style={centered}>
    <audio controls src={previewUrl} style={{ width: 'min(100%, 560px)' }} onError={() => onError('音频预览加载失败')}><track kind="captions" /></audio>
  </Flex>;
  if (file?.ok && previewKind === 'video' && previewUrl) return <Flex align="center" justify="center" style={centered}>
    <video controls src={previewUrl} style={{ display: 'block', maxWidth: '100%', maxHeight: '100%' }} onError={() => onError('视频预览加载失败')}><track kind="captions" /></video>
  </Flex>;
  if (file?.ok && !file.binary) return <>{children}</>;
  if (downloadUrl) return <Flex vertical align="center" justify="center" gap={space[3]} style={centered}>
    <FileOutlined style={{ fontSize: 32, color: s.textTertiary }} />
    <Typography.Text>{file?.error ?? '该二进制文件暂不支持内联预览'}</Typography.Text>
    {file?.size != null && <Typography.Text type="secondary">{file.size.toLocaleString()} bytes</Typography.Text>}
    <Button type="primary" icon={<DownloadOutlined />} href={downloadUrl}>下载文件</Button>
  </Flex>;
  return <Empty description={file?.error ?? '文件读取失败'} image={Empty.PRESENTED_IMAGE_SIMPLE} />;
}
