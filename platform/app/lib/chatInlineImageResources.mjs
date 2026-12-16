/** Compare representations within one already-correlated prompt only. Older
 * Agent events without a byte digest remain visible rather than losing images.
 */
export function inlineImagesWithoutResources(images, resources) {
  const hashes = new Set(resources.filter((resource) => resource.kind === 'image'
    && typeof resource.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(resource.sha256))
    .map((resource) => resource.sha256.toLowerCase()));
  return images.filter((image) => !image.byteSha256 || !hashes.has(image.byteSha256));
}
