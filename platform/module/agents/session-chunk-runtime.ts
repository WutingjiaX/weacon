import { sessionChunkRetention } from './session-chunk-retention';
import { ensureActionQuerySchema, ensureAgentWsSchema } from '../rds/schema';

const KEY = Symbol.for('weacon.session-chunk-cleanup.runtime');
interface CleanupState { timer?: ReturnType<typeof setInterval>; running: boolean }
type CleanupGlobal = typeof globalThis & { [KEY]?: CleanupState };

export function startSessionChunkCleanupRuntime(): void {
  const global = globalThis as CleanupGlobal;
  const state = global[KEY] ??= { running: false };
  if (state.timer) return;
  const sweep = async () => {
    if (state.running) return;
    state.running = true;
    try {
      await ensureActionQuerySchema();
      await sessionChunkRetention.sweep('sse');
      // Do not touch opt-in WS tables on installations without migration 048.
      if (process.env.WEACON_AGENT_WS_ENABLED === '1') {
        await ensureAgentWsSchema();
        await sessionChunkRetention.sweep('ws');
      }
    } catch (error) {
      console.warn('[weacon-session-chunk] expiry sweep failed:', error instanceof Error ? error.message : error);
    } finally { state.running = false; }
  };
  void sweep();
  state.timer = setInterval(() => void sweep(), 60_000);
  state.timer.unref?.();
}
