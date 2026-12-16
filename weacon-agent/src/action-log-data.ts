/** Bound traversal as well as output: diagnostics must not walk an entire large result. */
export function boundedLogData(value: unknown): unknown {
  let remaining = 12 * 1024;
  let nodes = 256;
  const visit = (input: unknown, depth: number): unknown => {
    if (--nodes < 0 || remaining <= 0 || depth > 8) return '[truncated]';
    if (typeof input === 'string') {
      const limit = Math.min(remaining, 8 * 1024);
      remaining -= Math.min(input.length, limit);
      return input.length > limit ? `${input.slice(0, limit)}…[truncated]` : input;
    }
    if (input === null || typeof input !== 'object') return typeof input === 'bigint' ? String(input) : input;
    if (Array.isArray(input)) {
      const out: unknown[] = [];
      for (let index = 0; index < input.length && nodes > 0 && remaining > 0; index++) out.push(visit(input[index], depth + 1));
      if (out.length < input.length) out.push(`[${input.length - out.length} more items]`);
      return out;
    }
    const out: Record<string, unknown> = Object.create(null);
    for (const key in input) {
      if (!Object.hasOwn(input, key)) continue;
      if (nodes <= 0 || remaining <= 0) { out._truncated = true; break; }
      remaining -= key.length;
      out[key.slice(0, 256)] = visit((input as Record<string, unknown>)[key], depth + 1);
    }
    return out;
  };
  return visit(value, 0);
}
