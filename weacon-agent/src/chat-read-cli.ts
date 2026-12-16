import { CHAT_READ_TIMEOUT_MS, validateChatOperationInput } from './chat-operations.js';
import { writeChatReadSnapshot } from './chat-read-context.js';

export async function executeChatRead(options: { chat: string; output: string; json?: boolean }, connection: { url: string; token: string }): Promise<void> {
  const input = validateChatOperationInput({ operation: 'read', chat: options.chat });
  if (!options.output.trim()) throw new Error('--output must be a non-empty directory');
  const controller = new AbortController();
  let interrupted = false;
  const cancel = () => { interrupted = true; controller.abort(new Error('Chat read cancelled')); };
  const timer = setTimeout(() => controller.abort(new Error('Chat read timed out')), CHAT_READ_TIMEOUT_MS + 5000);
  timer.unref();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  let result: Record<string, unknown>;
  try {
    const response = await fetch(`${connection.url}/internal/chat-operations`, {
      method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' }, body: JSON.stringify(input),
    });
    const body: unknown = await response.json();
    if (!response.ok || !body || typeof body !== 'object' || (body as { ok?: unknown }).ok !== true) {
      throw new Error(String((body as { error?: string } | null)?.error ?? `Chat context request failed (HTTP ${response.status})`));
    }
    result = await writeChatReadSnapshot(body, options.output, controller.signal);
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error), cancelled: interrupted };
  } finally {
    clearTimeout(timer);
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
  console.log(JSON.stringify(result, null, options.json ? 0 : 2));
  if (interrupted) process.exitCode = 130;
  else if (result.ok !== true) process.exitCode = 1;
}
