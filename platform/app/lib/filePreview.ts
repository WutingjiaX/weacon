const PREVIEW_IMAGE_EXTENSIONS = new Set(['avif', 'bmp', 'gif', 'ico', 'jpeg', 'jpg', 'png', 'svg', 'webp']);
const PREVIEW_AUDIO_EXTENSIONS = new Set(['m4a', 'mp3', 'ogg', 'wav']);
const PREVIEW_VIDEO_EXTENSIONS = new Set(['mp4', 'ogv', 'webm']);

export function filePreviewKind(filePath: string): 'image' | 'audio' | 'video' | 'pdf' | null {
  const extension = filePath.toLowerCase().split('.').pop() ?? '';
  if (PREVIEW_IMAGE_EXTENSIONS.has(extension)) return 'image';
  if (PREVIEW_AUDIO_EXTENSIONS.has(extension)) return 'audio';
  if (PREVIEW_VIDEO_EXTENSIONS.has(extension)) return 'video';
  return extension === 'pdf' ? 'pdf' : null;
}

export const PREVIEW_CONTENT_TYPES: Record<string, string> = {
  avif: 'image/avif',
  bmp: 'image/bmp',
  gif: 'image/gif',
  ico: 'image/x-icon',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  pdf: 'application/pdf',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  ogv: 'video/ogg',
  webm: 'video/webm',
};
