import type { Command } from 'commander';
import { runPlugin, type PluginOptions } from './plugin-core/plugin-engine.js';

export function registerPluginCommand(program: Command): void {
  const plugin = program.command('plugin').description('connect native terminal sessions to Weacon using Provider tools and official Skills');
  plugin.command('protocol').option('--json').action(() => console.log(JSON.stringify({ version: 1, providers: ['claude-code', 'codex', 'traex', 'pi'] })));
  for (const action of ['install', 'status', 'doctor', 'uninstall'] as const) {
    plugin.command(action).description(`${action} Weacon terminal integration without changing supervisor/setup`)
      .option('--provider <providers...>', 'claude-code, codex, traex, pi and/or antigravity (default: claude-code and codex)')
      .option('--json', 'print per-provider machine-readable results')
      .action(async (options: PluginOptions) => {
        try {
          const selected = [...new Set(options.provider?.flatMap((value) => value.split(',')) ?? [])];
          const antigravity = selected.includes('antigravity');
          const otherProviders = selected.filter((provider) => provider !== 'antigravity');
          const results: Array<{ provider: string; providerHome: string; status: string; agentId?: string; message?: string }> =
            antigravity && !otherProviders.length ? [] : await runPlugin(action, { ...options, provider: otherProviders });
          if (antigravity) results.push(await (await import('./antigravity/local-plugin.js')).runAntigravityLocalPlugin(action));
          if (options.json) console.log(JSON.stringify(results, null, 2));
          else for (const result of results) console.log(`${result.provider}: ${result.status} (${result.providerHome})${result.agentId ? ` agent=${result.agentId}` : ''}${result.message ? ` — ${result.message}` : ''}`);
          if (results.some(result => ['failed', 'unsupported', 'offline'].includes(result.status))) process.exitCode = 1;
        } catch (error) { console.error(`[weacon-agent] ${error instanceof Error ? error.message : error}`); process.exitCode = 1; }
      });
  }
}
