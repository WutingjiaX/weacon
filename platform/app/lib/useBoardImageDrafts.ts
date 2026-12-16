'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { App } from 'antd';
import { MAX_CHAT_RESOURCES } from '../components/ChatResources';
import type { BoardImageDraft } from './boardChatCreation';

export function useBoardImageDrafts() {
  const { message } = App.useApp();
  const [images, setImages] = useState<BoardImageDraft[]>([]);
  const current = useRef(images);
  useEffect(() => () => current.current.forEach((image) => URL.revokeObjectURL(image.previewUrl)), []);
  const addFiles = useCallback(async (files: File[]) => {
    const next = [...current.current];
    for (const file of files) {
      if (!file.type.startsWith('image/')) { message.warning('这里只支持添加图片'); continue; }
      if (file.size > 10 * 1024 * 1024) { message.warning('每张图片不能超过 10 MB'); continue; }
      if (next.length >= MAX_CHAT_RESOURCES) { message.warning(`最多添加 ${MAX_CHAT_RESOURCES} 张图片`); break; }
      next.push({ id: crypto.randomUUID(), file, previewUrl: URL.createObjectURL(file) });
    }
    current.current = next;
    setImages(next);
  }, [message]);
  const removeImage = useCallback((id: string) => {
    const removed = current.current.find((image) => image.id === id);
    if (removed) URL.revokeObjectURL(removed.previewUrl);
    current.current = current.current.filter((image) => image.id !== id);
    setImages(current.current);
  }, []);
  return { images, addFiles, removeImage };
}
