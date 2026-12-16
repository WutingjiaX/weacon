function isId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Metadata and completion uploads share /upsert. Desktop mounts have no local folder. */
export function parseLocalChatReceipt(value: unknown) {
  const { ok, chatId, taskId, folderId } = (value ?? {}) as Record<string, unknown>;
  if (ok !== true || !isId(chatId) || !isId(taskId) || (folderId !== null && !isId(folderId))) {
    throw new Error('Platform returned an invalid local chat receipt');
  }
  return { chatId, taskId, folderId };
}
