export type PlatformButtonStyle = 'button' | 'text';

export function isPlatformButtonStyle(value: unknown): value is PlatformButtonStyle {
  return value === 'button' || value === 'text';
}

/** @deprecated Compatibility response only; platform actions always use text links. */
export function normalizePlatformButtonStyle(_value: unknown): 'text' {
  return 'text';
}
