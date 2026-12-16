export function inlineImagesWithoutResources<T extends { byteSha256?: string }>(
  images: T[], resources: Array<{ kind?: string; sha256?: string }>,
): T[];
