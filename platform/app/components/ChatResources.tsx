'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ClipboardEventHandler, DragEventHandler, ReactNode } from 'react';
import { App, Avatar, Button, Spin, Typography } from 'antd';
import { CloseOutlined, FileOutlined, LoadingOutlined, PaperClipOutlined, UserOutlined } from '@ant-design/icons';
import { withBase } from '../lib/basePath';
import { radius, space, typography } from '@/theme/tokens';

const { Text } = Typography;
export const MAX_CHAT_RESOURCES = 4;

export interface ChatResource {
  resourceId: string;
  kind: 'image' | 'file';
  fileName: string;
  mimeType: string;
  byteSize: number;
  width?: number;
  height?: number;
}

export interface CollaborationTarget {
  userId: string;
  name?: string | null;
  email?: string | null;
  avatar?: string | null;
}

export function CollaborationUserTag({ target, onRemove, disabled }: {
  target: CollaborationTarget;
  onRemove: () => void;
  disabled?: boolean;
}) {
  const label = target.email || target.name || target.userId;
  return (
    <div
      style={{
        display: 'inline-flex', alignItems: 'center', gap: space[1], maxWidth: 280,
        padding: `2px 2px 2px ${space[1]}px`, borderRadius: radius.full,
        background: 'var(--bx-color-accent-soft)',
        border: '1px solid color-mix(in srgb, var(--bx-color-accent) 28%, transparent)', marginBottom: space[2],
      }}
      title={`协同发起给 ${label}`}
    >
      <Text style={{ fontSize: typography.fontSize.xs, color: 'inherit' }}>@</Text>
      <Avatar size={20} src={target.avatar || undefined} icon={<UserOutlined />} />
      <Text ellipsis style={{ maxWidth: 190, fontSize: typography.fontSize.xs }}>{label}</Text>
      <Button type="text" size="small" shape="circle" icon={<CloseOutlined style={{ fontSize: 10 }} />}
        aria-label={`取消 @ ${label}`} onClick={onRemove} disabled={disabled}
        style={{ width: 22, minWidth: 22, height: 22 }} />
    </div>
  );
}

function resourceUrl(chatId: string, resourceId: string): string {
  return withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/resources/${encodeURIComponent(resourceId)}`);
}

export async function uploadChatResource(chatId: string, file: File): Promise<ChatResource> {
  const form = new FormData();
  form.set('file', file);
  const response = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/resources`), {
    method: 'POST',
    body: form,
  });
  const body = await response.json().catch(() => {
    throw new Error(response.status === 413
      ? '附件上传失败：请求超过服务器大小限制 (HTTP 413)'
      : `附件上传失败 (HTTP ${response.status})：服务器返回异常响应，请稍后重试`);
  });
  if (!response.ok || !body.ok) throw new Error(body.error || `附件上传失败 (${response.status})`);
  return body.resource as ChatResource;
}

export function useChatResourceUpload({
  chatId,
  resources,
  onChange,
  disabled,
}: {
  chatId: string;
  resources: ChatResource[];
  onChange: (resources: ChatResource[]) => void;
  disabled?: boolean;
}) {
  const { message } = App.useApp();
  const [uploading, setUploading] = useState(false);
  const uploadGeneration = useRef(0);

  useEffect(() => {
    uploadGeneration.current += 1;
    setUploading(false);
  }, [chatId]);

  const uploadFiles = useCallback(async (files: File[]) => {
    if (files.length === 0) return;
    if (disabled || uploading) {
      message.warning('当前无法上传附件');
      return;
    }
    const available = MAX_CHAT_RESOURCES - resources.length;
    if (available <= 0) {
      message.warning(`每条消息最多添加 ${MAX_CHAT_RESOURCES} 个附件`);
      return;
    }
    if (files.length > available) {
      message.warning(`每条消息最多添加 ${MAX_CHAT_RESOURCES} 个附件`);
    }

    const selected = files.slice(0, available);
    const generation = uploadGeneration.current;
    const failures: string[] = [];
    let next = [...resources];
    setUploading(true);
    try {
      for (const file of selected) {
        try {
          const resource = await uploadChatResource(chatId, file);
          if (generation !== uploadGeneration.current) return;
          next = [...next, resource];
          onChange(next);
        } catch (error) {
          failures.push(`${file.name}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (failures.length > 0 && generation === uploadGeneration.current) {
        message.error(failures.length === 1 ? failures[0] : `${failures.length} 个附件上传失败：${failures.join('；')}`);
      }
    } finally {
      if (generation === uploadGeneration.current) setUploading(false);
    }
  }, [chatId, disabled, message, onChange, resources, uploading]);

  const removeResource = useCallback((resource: ChatResource) => {
    onChange(resources.filter((item) => item.resourceId !== resource.resourceId));
    void fetch(resourceUrl(chatId, resource.resourceId), { method: 'DELETE' }).catch(() => undefined);
  }, [chatId, onChange, resources]);

  return { uploading, uploadFiles, removeResource };
}

function clipboardImages(data: DataTransfer): File[] {
  const itemFiles = Array.from(data.items)
    .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter((file): file is File => file != null);
  return itemFiles.length > 0
    ? itemFiles
    : Array.from(data.files).filter((file) => file.type.startsWith('image/'));
}

export function useChatImagePaste({
  uploadFiles,
  supported,
  disabled,
}: {
  uploadFiles: (files: File[]) => Promise<void>;
  supported: boolean;
  disabled?: boolean;
}): { onPaste: ClipboardEventHandler<HTMLTextAreaElement> } {
  const { message } = App.useApp();

  const onPaste = useCallback<ClipboardEventHandler<HTMLTextAreaElement>>((event) => {
    const images = clipboardImages(event.clipboardData);
    if (images.length === 0) return;
    event.preventDefault();
    if (!supported) {
      message.warning('当前 Agent 不支持图片输入');
      return;
    }
    if (disabled) {
      message.warning('当前无法粘贴图片');
      return;
    }
    void uploadFiles(images);
  }, [disabled, message, supported, uploadFiles]);

  return { onPaste };
}

function hasDraggedFiles(dataTransfer: DataTransfer): boolean {
  return Array.from(dataTransfer.types).includes('Files');
}

function droppedFiles(dataTransfer: DataTransfer): { files: File[]; skippedDirectories: number } {
  const fileItems = Array.from(dataTransfer.items).filter((item) => item.kind === 'file');
  if (fileItems.length === 0) return { files: Array.from(dataTransfer.files), skippedDirectories: 0 };
  const files: File[] = [];
  let skippedDirectories = 0;
  for (const item of fileItems) {
    const entry = (item as DataTransferItem & {
      webkitGetAsEntry?: () => { isDirectory: boolean } | null;
    }).webkitGetAsEntry?.();
    if (entry?.isDirectory) {
      skippedDirectories += 1;
      continue;
    }
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return { files, skippedDirectories };
}

export function useChatResourceDrop({
  uploadFiles,
  disabled,
}: {
  uploadFiles: (files: File[]) => Promise<void>;
  disabled?: boolean;
}) {
  const { message } = App.useApp();
  const [dragActive, setDragActive] = useState(false);
  const dragDepth = useRef(0);

  useEffect(() => {
    if (!disabled) return;
    dragDepth.current = 0;
    setDragActive(false);
  }, [disabled]);

  const onDragEnter = useCallback<DragEventHandler<HTMLDivElement>>((event) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepth.current += 1;
    if (!disabled) setDragActive(true);
  }, [disabled]);

  const onDragOver = useCallback<DragEventHandler<HTMLDivElement>>((event) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = disabled ? 'none' : 'copy';
  }, [disabled]);

  const onDragLeave = useCallback<DragEventHandler<HTMLDivElement>>((event) => {
    event.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragActive(false);
  }, []);

  const onDrop = useCallback<DragEventHandler<HTMLDivElement>>((event) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepth.current = 0;
    setDragActive(false);
    if (disabled) {
      message.warning('当前无法上传附件');
      return;
    }
    const dropped = droppedFiles(event.dataTransfer);
    if (dropped.skippedDirectories > 0) message.warning('暂不支持上传文件夹');
    void uploadFiles(dropped.files);
  }, [disabled, message, uploadFiles]);

  return { dragActive, dropHandlers: { onDragEnter, onDragOver, onDragLeave, onDrop } };
}

export function ChatResourceDropOverlay({ visible }: { visible: boolean }) {
  if (!visible) return null;
  return (
    <div
      aria-hidden="true"
      style={{
        position: 'absolute', inset: space[1], zIndex: 40, pointerEvents: 'none',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        border: '2px dashed var(--bx-color-accent)', borderRadius: radius.md,
        background: 'var(--bx-color-accent-soft)', backdropFilter: 'blur(1px)',
      }}
    >
      <Text strong style={{ color: 'var(--bx-color-accent)' }}><PaperClipOutlined /> 松开以上传资源</Text>
    </div>
  );
}

export function ChatResourceGallery({ chatId, resources }: { chatId: string; resources?: ChatResource[] }) {
  if (!resources?.length) return null;
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: space[2], marginBottom: space[2] }}>
      {resources.map((resource) => resource.kind === 'image' ? (
        <a key={resource.resourceId} href={resourceUrl(chatId, resource.resourceId)} target="_blank" rel="noreferrer" title={resource.fileName}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={resourceUrl(chatId, resource.resourceId)} alt={resource.fileName} style={{ display: 'block', width: 144, height: 108, objectFit: 'cover', borderRadius: radius.sm, background: 'var(--bx-bg-hover)' }} />
        </a>
      ) : (
        <a key={resource.resourceId} href={resourceUrl(chatId, resource.resourceId)} target="_blank" rel="noreferrer" title={resource.fileName} style={{ display: 'flex', alignItems: 'center', gap: space[2], maxWidth: 280, padding: `${space[2]}px ${space[3]}px`, color: 'inherit', border: '1px solid color-mix(in srgb, currentColor 18%, transparent)', borderRadius: radius.sm }}>
          <FileOutlined /><Text ellipsis style={{ color: 'inherit' }}>{resource.fileName}</Text><Text style={{ color: 'inherit', opacity: 0.72 }}>{Math.ceil(resource.byteSize / 1024)} KB</Text>
        </a>
      ))}
    </div>
  );
}

export function ChatAttachmentPicker({
  chatId,
  resources,
  uploadFiles,
  removeResource,
  uploading,
  disabled,
  trailing,
  iconOnly,
  compact,
  getPreviewUrl,
  accept,
  uploadDisabled,
}: {
  chatId: string;
  resources: ChatResource[];
  uploadFiles: (files: File[]) => Promise<void>;
  removeResource: (resource: ChatResource) => void;
  uploading: boolean;
  disabled?: boolean;
  trailing?: ReactNode;
  iconOnly?: boolean;
  compact?: boolean;
  getPreviewUrl?: (resource: ChatResource) => string;
  accept?: string;
  uploadDisabled?: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    try {
      await uploadFiles(Array.from(files));
    } finally {
      if (inputRef.current) inputRef.current.value = '';
    }
  };

  return (
    <div style={{ marginBottom: compact ? 0 : space[2], minWidth: 0 }}>
      {resources.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: space[2], marginBottom: space[2] }}>
          {resources.map((resource) => (
            <div key={resource.resourceId} style={{ position: 'relative' }}>
              {resource.kind === 'image' ? <>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={getPreviewUrl?.(resource) ?? resourceUrl(chatId, resource.resourceId)} alt={resource.fileName} style={{ display: 'block', width: 88, height: 66, objectFit: 'cover', borderRadius: radius.sm }} />
              </> : <div title={resource.fileName} style={{ display: 'flex', alignItems: 'center', gap: space[1], width: 180, height: 66, padding: space[2], border: '1px solid var(--bx-border)', borderRadius: radius.sm }}><FileOutlined /><Text ellipsis>{resource.fileName}</Text></div>}
              <Button aria-label={`移除 ${resource.fileName}`} type="text" size="small" icon={<CloseOutlined />} onClick={() => removeResource(resource)} disabled={disabled || uploading} style={{ position: 'absolute', top: 2, right: 2, color: 'var(--bx-text-inverse)', background: 'var(--bx-bg-spotlight)', opacity: 0.85 }} />
            </div>
          ))}
        </div>
      )}
      <div style={compact ? { display: 'flex', alignItems: 'center', gap: space[1], minWidth: 0 } : undefined}>
        <input ref={inputRef} type="file" accept={accept} multiple hidden onChange={(event) => void upload(event.target.files)} />
        <Button
          aria-label={uploading ? '上传中' : '添加附件'}
          title={uploading ? '上传中' : '添加附件'}
          size={compact ? 'middle' : 'small'}
          type={compact ? 'text' : 'default'}
          style={compact ? { flexShrink: 0 } : undefined}
          icon={uploading ? <LoadingOutlined spin /> : <PaperClipOutlined />}
          onClick={() => inputRef.current?.click()}
          disabled={disabled || uploading || uploadDisabled}
        >
          {!iconOnly && (uploading ? '上传中' : '添加附件')}
        </Button>
        {trailing}
        {uploading && <Spin size="small" style={{ marginLeft: space[2] }} />}
      </div>
    </div>
  );
}
