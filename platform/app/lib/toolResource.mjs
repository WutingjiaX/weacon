function recordValue(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function weaconResourcePath(value) {
  if (typeof value !== 'string') return undefined;
  const normalized = value.replaceAll('\\', '/');
  const marker = '/.weacon/';
  const markerIndex = normalized.indexOf(marker);
  if (markerIndex < 0) return undefined;
  const resourcePath = normalized.slice(markerIndex + marker.length);
  const segments = resourcePath.split('/');
  if (!resourcePath || segments.some((segment) => !segment || segment === '.' || segment === '..')) return undefined;
  return resourcePath;
}

export function viewImageResourcePath(name, input) {
  const normalizedName = String(name ?? '').toLowerCase().replaceAll(/[_-]/g, '');
  if (normalizedName !== 'viewimage') return undefined;
  return weaconResourcePath(recordValue(input).path);
}

function absoluteImagePath(value) {
  if (typeof value !== 'string') return undefined;
  if (value.startsWith('/')) return value;
  try {
    const url = new URL(value);
    if (url.protocol !== 'file:' || (url.hostname && url.hostname !== 'localhost')) return undefined;
    return decodeURIComponent(url.pathname);
  } catch {
    return undefined;
  }
}

export function codexViewImageResourcePath(item) {
  if (!item || typeof item !== 'object') return undefined;
  const type = String(item.type ?? '').toLowerCase().replaceAll(/[_-]/g, '');
  if (type === 'imageview') return absoluteImagePath(item.path ?? item.url);
  const name = item.name ?? item.tool;
  const input = item.input ?? item.arguments;
  const normalizedName = String(name ?? '').toLowerCase().replaceAll(/[_-]/g, '');
  if (normalizedName === 'viewimage') return absoluteImagePath(recordValue(input).path);
  return undefined;
}

export function mergeToolResourcePath(previousPath, nextPath) {
  return nextPath ?? previousPath;
}
