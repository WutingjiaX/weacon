import { nativeClientMessageId, nativeUserItem } from './message-attribution.js';
import { createHash } from 'node:crypto';

type Row = Record<string, unknown>;

/** Display metadata only. Do not write this projection into model input/session. */
export function withCodexImageHashes(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  return content.map((part) => {
    if (!part || typeof part !== 'object' || !['input_image', 'image'].includes(String(part.type))) return part;
    const { weaconImageSha256: _untrustedDigest, ...image } = part as Row;
    const source = image.source as Row | undefined;
    const sourceType = String(source?.media_type ?? '').toLowerCase();
    const sourceData = String(source?.data ?? '').replace(/\s/g, '');
    const claude = image.type === 'image' && source?.type === 'base64'
      && ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(sourceType)
      && sourceData && /^[A-Za-z0-9+/]*={0,2}$/.test(sourceData)
      && sourceData.length % 4 !== 1 && (!sourceData.includes('=') || sourceData.length % 4 === 0);
    const candidate = claude ? `data:${sourceType};base64,${sourceData}`
      : typeof image.image_url === 'string' ? image.image_url
      : typeof image.url === 'string' ? image.url : '';
    const match = /^data:image\/(?:png|jpeg|gif|webp);base64,([A-Za-z0-9+/\s]*={0,2})$/i.exec(candidate);
    const data = match?.[1].replace(/\s/g, '');
    if (!data || data.length % 4 === 1 || (data.includes('=') && data.length % 4 !== 0)) return image;
    const bytes = Buffer.from(data, 'base64');
    return bytes.length ? { ...image, weaconImageSha256: createHash('sha256').update(bytes).digest('hex') } : image;
  });
}

export function codexInlineVisuals(content: unknown): Row[] {
  const annotated = withCodexImageHashes(content);
  return Array.isArray(annotated) ? annotated.filter((part): part is Row => Boolean(part)
    && typeof part === 'object' && ['input_image', 'image'].includes(String(part.type))) : [];
}

/** Native response images can supplement a UserMessage only through an explicit
 * native ID or client ID. Same-turn membership/text/order is not identity proof.
 */
export function codexCanonicalVisuals(rows: Iterable<Row>): {
  byNativeId: Map<string, Row[]>; matchedResponseRows: Set<number>;
} {
  const canonical = new Map<string, Set<string>>();
  const associate = (key: string, id: string) => {
    const values = canonical.get(key) ?? new Set<string>();
    values.add(id);
    canonical.set(key, values);
  };
  const responses: Array<{ index: number; keys: string[]; visuals: Row[] }> = [];
  let index = 0;
  for (const row of rows) {
    const payload = row.payload as Row | undefined;
    const item = row.type === 'event_msg' && payload?.type === 'item_completed' ? nativeUserItem(payload) : undefined;
    if (item) {
      associate(`native:${item.id}`, String(item.id));
      const client = nativeClientMessageId(item);
      if (client) associate(`client:${client}`, String(item.id));
    }
    if (row.type === 'response_item' && payload?.type === 'message' && payload.role === 'user') {
      const visuals = codexInlineVisuals(payload.content);
      if (visuals.length) {
        const client = nativeClientMessageId(payload);
        responses.push({ index, visuals, keys: [
          ...(typeof payload.id === 'string' ? [`native:${payload.id}`] : []),
          ...(client ? [`client:${client}`] : []),
        ] });
      }
    }
    index++;
  }
  const byNativeId = new Map<string, Row[]>(), matchedResponseRows = new Set<number>();
  for (const response of responses) {
    const matches = new Set(response.keys.flatMap((key) => [...(canonical.get(key) ?? [])]));
    // Conflicting native/client IDs must never move a picture to another actor.
    if (matches.size !== 1) continue;
    const [id] = matches;
    byNativeId.set(id, [...(byNativeId.get(id) ?? []), ...response.visuals]);
    matchedResponseRows.add(response.index);
  }
  return { byNativeId, matchedResponseRows };
}
