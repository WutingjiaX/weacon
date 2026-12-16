'use client';

import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { Button, Flex, Tooltip, Typography } from 'antd';
import { AlignLeftOutlined, FileTextOutlined, DownloadOutlined, FullscreenOutlined, FullscreenExitOutlined } from '@ant-design/icons';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import { withBase } from '../lib/basePath';
import { fileMachineType, fileResourceDirectory, fileResourceSize, fileResourceType, fileResourceUrl } from '../lib/globalFileSearch';
import type { Extension } from '@codemirror/state';
import { languageExtensionForPath } from '../lib/codeMirrorLanguage';
import { filePreviewKind } from '../lib/filePreview';
import { FileResourceContent } from './FileResourceContent';
import { TaskFileCodeEditor } from './TaskFileCodeEditor';
import styles from './GlobalSearch.module.css';

interface Preview { ok: boolean; content?: string; binary?: boolean; size?: number; truncated?: boolean; error?: string }

export function FileResourcePreview({ file, machine, deviceType }: {
  file: { agentId: string; path: string; size: number }; machine?: string; deviceType?: 'devbox' | 'local';
}) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [wrap, setWrap] = useState(false);
  const [extensions, setExtensions] = useState<Extension[]>([]);
  const [fullscreen, setFullscreen] = useState(false);
  const panelRef = useRef<HTMLElement>(null);
  const url = withBase(fileResourceUrl(file));
  const mediaUrl = withBase(fileResourceUrl(file, 'preview-absolute'));
  const downloadUrl = withBase(fileResourceUrl(file, 'download-absolute'));
  const filename = file.path.split('/').at(-1);
  const kind = filePreviewKind(file.path);
  const textPreview = !kind && preview?.ok && !preview.binary;
  const wrapLabel = `${wrap ? '关闭' : '开启'}自动换行（Option+Z / Alt+Z）`;
  useEffect(() => {
    const controller = new AbortController();
    setPreview(null);
    void languageExtensionForPath(file.path).then((extension) => { if (!controller.signal.aborted) setExtensions([extension]); });
    if (filePreviewKind(file.path)) { setPreview({ ok: true }); return () => controller.abort(); }
    void fetch(url, { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok || body.ok !== true) throw new Error(body.error || '文件预览失败');
        if (!controller.signal.aborted) setPreview(body as Preview);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setPreview({ ok: false, error: reason instanceof Error ? reason.message : '文件预览失败' });
      });
    return () => controller.abort();
  }, [url, file.path]);

  useEffect(() => {
    const handleWrapKey = (event: KeyboardEvent) => {
      if (textPreview && event.altKey && !event.ctrlKey && !event.metaKey && event.code === 'KeyZ'
        && panelRef.current?.contains(document.activeElement)) {
        event.preventDefault(); setWrap((current) => !current);
      }
    };
    window.addEventListener('keydown', handleWrapKey);
    return () => window.removeEventListener('keydown', handleWrapKey);
  }, [textPreview]);

  useEffect(() => {
    if (!fullscreen) return;
    const handleKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
        setFullscreen(false);
      } else if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation(); setFullscreen(false);
      } else if (event.key === 'Tab') {
        const panel = panelRef.current;
        if (!panel) return;
        const controls = [...panel.querySelectorAll<HTMLElement>(
          'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),iframe,audio[controls],video[controls],[tabindex]:not([tabindex="-1"])',
        )].filter((element) => element.getClientRects().length > 0);
        const first = controls[0], last = controls.at(-1);
        const active = document.activeElement;
        if (!first || !panel.contains(active) || (event.shiftKey && active === first) || (!event.shiftKey && active === last)) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      }
    };
    window.addEventListener('keydown', handleKey, true);
    return () => window.removeEventListener('keydown', handleKey, true);
  }, [fullscreen]);

  // Keep the viewer at the same React/DOM position so editors, media and PDF
  // frames retain their scroll, selection and playback state across fullscreen.
  return <section ref={panelRef} aria-label="文件预览" role={fullscreen ? 'dialog' : undefined} aria-modal={fullscreen || undefined} className={`${styles.filePreview} ${fullscreen ? styles.fullscreenPreview : ''}`}
    style={{ background: s.bgContainer, color: s.textPrimary, borderColor: s.borderSecondary,
      '--search-border': s.borderSecondary, '--search-muted': s.textSecondary, '--search-surface': s.bgContainer,
      '--search-radius': `${radius.sm}px`, '--search-gap': `${space[3]}px`, '--search-unit': `${space[1]}px`,
    } as CSSProperties}>
    <Flex align="center" justify="space-between" gap={space[2]} className={styles.previewToolbar} style={{ borderColor: s.border }}>
      <FileTextOutlined aria-hidden="true" style={{ fontSize: typography.fontSize.xl, color: s.textSecondary }} />
      <div className={styles.identity}>
        <div className={styles.previewTitle}>
          <Typography.Text strong ellipsis title={filename}>{filename}</Typography.Text>
          <span className={styles.typeBadge}>{fileResourceType(file.path)}</span>
          <span className={styles.typeBadge}>只读</span>
        </div>
        <div className={styles.resultSubtitle} style={{ color: s.textSecondary, fontSize: typography.fontSize.xs }}>
          {[machine, fileMachineType(deviceType), fileResourceSize(file.size)].filter(Boolean).join(' · ')}
        </div>
      </div>
      <Flex gap={space[1]} className={styles.previewActions}>
      {textPreview && <Tooltip title={wrapLabel}>
        <Button type="text" icon={<AlignLeftOutlined />} aria-label={wrapLabel} aria-pressed={wrap} aria-keyshortcuts="Alt+Z"
          onClick={() => setWrap((current) => !current)} style={{ background: wrap ? s.bgActive : undefined }} />
      </Tooltip>}
      <Button type="text" href={downloadUrl} download icon={<DownloadOutlined />} aria-label="下载文件" title="下载文件" />
      <Button type="text" icon={fullscreen ? <FullscreenExitOutlined /> : <FullscreenOutlined />}
        aria-label={fullscreen ? '退出全屏' : '全屏预览'} title={fullscreen ? '退出全屏' : '全屏预览'} onClick={() => setFullscreen(!fullscreen)} />
      </Flex>
    </Flex>
    <div className={styles.previewPath} style={{ color: s.textSecondary, fontSize: typography.fontSize.xs }}>
      <Typography.Text ellipsis title={file.path} copyable={{ text: file.path, tooltips: ['复制完整路径', '已复制'] }} style={{ color: 'inherit', fontSize: 'inherit', width: '100%' }}>
        {fileResourceDirectory(file.path)}{fileResourceDirectory(file.path).endsWith('/') ? '' : ' / '}{filename}
      </Typography.Text>
    </div>
    <div className={styles.previewContent}><FileResourceContent path={file.path} file={preview} loading={!preview} previewUrl={mediaUrl} downloadUrl={downloadUrl}
      onError={(error) => setPreview({ ok: false, error })}>
      <TaskFileCodeEditor value={preview?.content ?? ''} editable={false} extensions={extensions}
        onChange={() => {}} onCreateEditor={() => {}} json={false} formatDisabled saving={false} onFormat={() => {}}
        wrap={wrap} onToggleWrap={() => setWrap((current) => !current)} preview />
    </FileResourceContent></div>
    <Flex justify="space-between" gap={space[3]} className={styles.previewStatus}>
      <span>{fileResourceType(file.path)}</span>
      <span>{preview?.truncated ? '文件较大，仅展示前 1 MiB' : '只读预览'}</span>
    </Flex>
  </section>;
}
