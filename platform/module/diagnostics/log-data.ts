/** Bound diagnostic serialization before JSON.stringify, including wide arrays/cycles. */
export function sanitizeLogData(value: unknown, sensitiveKeys: RegExp): unknown {
  let chars = 200_000;
  let nodes = 4_096;
  const seen = new WeakSet<object>();
  const visit = (input: unknown, depth: number): unknown => {
    if (--nodes < 0 || chars <= 0 || depth > 16) return '[truncated]';
    if (typeof input === 'string') {
      const text = input.slice(0, chars);
      chars -= text.length;
      return text.length < input.length ? `${text}…[truncated]` : text;
    }
    if (input === null || typeof input !== 'object') return typeof input === 'bigint' ? String(input) : input;
    if (seen.has(input)) return '[circular]';
    seen.add(input);
    if (Array.isArray(input)) {
      const result: unknown[] = [];
      for (let index = 0; index < input.length && nodes > 0 && chars > 0; index++) result.push(visit(input[index], depth + 1));
      if (result.length < input.length) result.push('[truncated]');
      return result;
    }
    const result: Record<string, unknown> = Object.create(null);
    for (const key in input) {
      if (!Object.hasOwn(input, key)) continue;
      if (chars <= 0 || nodes <= 0) { result._truncated = true; break; }
      chars -= key.length;
      result[key.slice(0, 256)] = sensitiveKeys.test(key) ? '[REDACTED]' : visit((input as Record<string, unknown>)[key], depth + 1);
      // Redacted fields also consume a node to bound objects with many secrets.
      if (sensitiveKeys.test(key)) nodes -= 1;
    }
    return result;
  };
  return visit(value, 0);
}
