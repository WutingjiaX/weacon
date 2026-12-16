import { ensureCodexAppServer } from './codex-update.js';
import { ensureAgentTargetVersion, isStableVersion } from './npm.js';
import type { Supervisor } from './supervisor.js';

/**
 * Explicit Agent updater used by the platform Update action.
 */
export class AgentUpdater {
  constructor(private readonly supervisor: Supervisor) {}

  /**
   * Called by the local control server for a platform-driven update.
   *
   * `restart` (default true): gracefully restart after Agent changes or Codex
   * verification. The control server passes `restart: false` so it can
   * send its HTTP response FIRST and only then restart — the restart kills the
   * very agent process that was handling the request, so it must happen after
   * that response has flushed.
   */
  async checkAndUpdate(
    targetVersion: string,
    opts: { restart?: boolean } = {},
  ) {
    const restart = opts.restart ?? true;
    const target = targetVersion.trim();
    if (!isStableVersion(target)) throw new Error('invalid Agent targetVersion');
    if (process.env.WEACON_SOURCE_AGENT_VERSION) return ensureAgentTargetVersion(target);
    const codex = await ensureCodexAppServer();
    const result = await ensureAgentTargetVersion(target);
    console.log(`[weacon-cli] platform-directed update: installed=${result.from ?? 'none'} target=${result.to ?? 'unknown'}`);
    if (restart && (result.updated || 'codexVersion' in codex)) await this.supervisor.restart();
    return { ...result, ...codex };
  }
}
