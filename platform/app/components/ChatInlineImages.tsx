'use client';

import { Image } from 'antd';
import { radius, space } from '@/theme/tokens';
export { inlineImagesWithoutResources } from '../lib/chatInlineImageResources.mjs';

export interface ChatInlineImage {
  dataUrl: string;
  mimeType: string;
  byteSha256?: string;
}

const SAFE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

function inlineImage(value: unknown): ChatInlineImage | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const validBase64 = (data: string) => Boolean(data) && BASE64_PATTERN.test(data)
    && data.length % 4 !== 1 && (!data.includes('=') || data.length % 4 === 0);
  const digest = typeof record.weaconImageSha256 === 'string' && /^[a-f0-9]{64}$/i.test(record.weaconImageSha256)
    ? { byteSha256: record.weaconImageSha256.toLowerCase() } : {};
  const source = record.source && typeof record.source === 'object'
    ? record.source as Record<string, unknown>
    : null;
  if (record.type === 'image' && source?.type === 'base64') {
    const mimeType = String(source.media_type ?? '').toLowerCase();
    const data = String(source.data ?? '').replace(/\s/g, '');
    if (SAFE_IMAGE_TYPES.has(mimeType) && validBase64(data)) {
      return { dataUrl: `data:${mimeType};base64,${data}`, mimeType, ...digest };
    }
  }

  const candidate = typeof record.image_url === 'string'
    ? record.image_url
    : typeof record.url === 'string' && ['input_image', 'image'].includes(String(record.type))
      ? record.url
      : null;
  const match = candidate?.match(/^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/\s]*={0,2})$/i);
  if (!match || !validBase64(match[2].replace(/\s/g, ''))) return null;
  return {
    dataUrl: `data:${match[1].toLowerCase()};base64,${match[2].replace(/\s/g, '')}`,
    mimeType: match[1].toLowerCase(),
    ...digest,
  };
}

export function extractChatInlineImages(value: unknown): ChatInlineImage[] {
  const images: ChatInlineImage[] = [];
  const seen = new Set<string>();
  const visit = (current: unknown) => {
    const image = inlineImage(current);
    if (image && !seen.has(image.dataUrl)) {
      seen.add(image.dataUrl);
      images.push(image);
      return;
    }
    if (Array.isArray(current)) {
      for (const item of current) visit(item);
      return;
    }
    if (!current || typeof current !== 'object') return;
    for (const child of Object.values(current as Record<string, unknown>)) visit(child);
  };
  visit(value);
  return images;
}

export function ChatInlineImageGallery({ images }: { images?: ChatInlineImage[] }) {
  if (!images?.length) return null;
  return (
    <Image.PreviewGroup>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: space[2] }}>
        {images.map((image, index) => (
          <Image
            key={`${image.dataUrl.slice(0, 48)}:${index}`}
            src={image.dataUrl}
            alt={`对话图片 ${index + 1}`}
            style={{
              display: 'block',
              maxWidth: 360,
              maxHeight: 280,
              objectFit: 'contain',
              borderRadius: radius.sm,
              background: 'var(--bx-bg-hover)',
            }}
          />
        ))}
      </div>
    </Image.PreviewGroup>
  );
}
