export class BotConfigError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function parseExpectedConfigVersion(value: unknown): number | undefined {
  // Older clients omit this field; still detect changes during their save operation.
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new BotConfigError(400, '机器人配置版本无效');
  }
  return value;
}
