/**
 * MySQL DATETIME columns do not carry timezone information. Always bind Date
 * values as explicit UTC wall-clock strings so the RDS driver cannot apply the
 * host's Asia/Shanghai offset a second time.
 */
export function utcSqlDate(value: Date): string {
  if (Number.isNaN(value.getTime())) throw new Error('Invalid SQL date');
  return value.toISOString().slice(0, 23).replace('T', ' ');
}

function normalizeSqlValue(value: unknown): unknown {
  if (value instanceof Date) return utcSqlDate(value);
  if (Array.isArray(value)) return value.map(normalizeSqlValue);
  return value;
}

export function normalizeSqlParameters<T extends Record<string, unknown> | unknown[]>(values: T): T {
  if (Array.isArray(values)) return values.map(normalizeSqlValue) as T;
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, normalizeSqlValue(value)]),
  ) as T;
}
