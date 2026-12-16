#!/usr/bin/env node
import crypto from 'node:crypto';
import { registerLocalChatCommands } from './local-chats/cli.js';
import { startLocalChats } from './local-chats/runtime.js';
import { fingerprint as localChatBindingFingerprint } from './local-chats/store.js';
import { Command } from 'commander';
import { registerChatStatusCommand } from './chat-status.js';
import { registerChatOperationsCommands } from './chat-operations-cli.js';
import { registerWorkspaceCommands } from './workspace-cli.js';
import { registerOrchestratorCommands } from './orchestrator-cli.js';
import { registerBotContextCommands } from './bot-context-cli.js';
import { registerAgentConfigCommands } from './agent-config-cli.js';
import { registerDownloadSession } from './download-session-command.js';
import { registerPluginCommand } from './plugin-command.js';
import { startPluginRecovery } from './actions/plugin.js';
import { createHeartbeat, type HeartbeatHandle } from './heartbeat.js';
import { getAgentId, ensureWeaconHome, ensureReposRoot, ensureTasksRoot } from './identity.js';
import { getVersion } from './version.js';
import { shutdownRepoOperations } from './actions/repo-runtime.js';
import { shutdownRepoCloneScheduler } from './actions/repo-clone-scheduler.js';
import { shutdownGitQueries } from './actions/git.js';
import { configureWsCallbackTransport, sendCallback, startCallbackOutbox } from './callback.js';
import type { WsChannelHandle } from './ws-channel.js';
import { flushActionLogs, startLogRetention } from './logger.js';
import { startPortMonitor, type PortMonitorHandle } from './port-monitor.js';
import { startPortInventory } from './port-inventory.js';
import { writeConnectionStatus } from './connection-status.js';
import { reconcileManagedSkills } from './managed-skills.js';
import { validateScheduledTaskInput, validateScheduledTaskUpdateInput, validateScheduledTaskTriggerInput } from './scheduled-tasks.js';
import { resolveAdvertisedEndpoint, validateAdvertiseIp } from './advertised-ip.js';
import { parseBotConfig, requestBotSetting, type BotSettingRequest } from './bot-setting.js';
import { clearLocalControl, publishLocalControl, readLocalControl } from './local-control.js';
import { prewarmPiRuntime, shutdownPiRuntimePrewarm } from './actions/pi-runtime.js';
import { executeTargetNotify, registerTargetNotifyStatus } from './target-notify-cli.js';
import { startTargetNotifyOutbox } from './target-notify-outbox.js';
import { resolveNotifyUiOptions, type NotifyUiOptions } from './notify-ui-options.js';

const DEFAULT_PORT = 51888;
const DEFAULT_WEACON_URL = 'http://127.0.0.1:4600/weacon';

const program = new Command();
program.name('weacon-agent').description('per-dev-machine agent: HTTP action server + Weacon reporter').version(getVersion());

program
  .command('start')
  .description('start the HTTP action server and report to the Weacon platform')
  .option('-p, --port <port>', 'preferred port to listen on', String(process.env.WEACON_AGENT_PORT ?? DEFAULT_PORT))
  .option('--strict-port', 'fail instead of selecting an available port when the preferred port is occupied')
  .option('-b, --weacon-url <url>', 'Weacon platform base URL', process.env.WEACON_URL ?? DEFAULT_WEACON_URL)
  .option('-a, --auth <key>', 'one-time binding key from the platform (required to register)', process.env.WEACON_AUTH)
  .option('--local-device', 'connect to Weacon through an outbound reverse channel')
  .option('--ws', 'connect through the isolated outbound WebSocket transport')
  .option('--cloud-ide', 'report the Cloud IDE externally mapped IP and port')
  .option('--advertise-ip <ip>', 'override the IPv4 address reported to Platform', (value: string) => {
    try { return validateAdvertiseIp(value); }
    catch (error) {
      // Older CLI versions and flags after --auth reach this parser directly.
      // Publish terminal state before exiting so the supervisor does not retry.
      writeConnectionStatus('fatal', error instanceof Error ? error.message : String(error));
      throw error;
    }
  })
  // Tolerate extra flags/args forwarded by weacon-cli (business passthrough)
  // that this version doesn't yet implement, instead of erroring on them.
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .action(async (opts: { port: string; weaconUrl: string; auth?: string; strictPort?: boolean; localDevice?: boolean; ws?: boolean; cloudIde?: boolean; advertiseIp?: string }) => {
    if (!opts.auth?.trim()) {
      writeConnectionStatus('fatal', 'Missing device binding key');
      throw new Error('Missing device binding key. Use the command from the Weacon device page.');
    }
    // These service modules load node-pty through the terminal/action runtime.
    // One-shot commands must remain usable when native dependencies need repair.
    const [{ startServer }, { reportToWeacon }, tasks, { startReverseChannel }] = await Promise.all([
      import('./server.js'), import('./report.js'), import('./actions/tasks.js'), import('./reverse-channel.js'),
    ]);
    const { cleanupStaleSubagentMcpConfigs, listActiveChatIds, shutdownActiveChatTurns } = tasks;
    const preferredPort = Number(opts.port);
    const weaconUrl = opts.weaconUrl;

    // Expose the resolved Weacon URL to actions via env. The `repo-clone`
    // action runs the clone asynchronously and reports its outcome back via
    // POST <weaconUrl>/api/callback — but runAction() has no direct access to
    // this option, so we thread it through the environment (same pattern as
    // WEACON_CLI_CONTROL_URL for `update-agent`).
    process.env.WEACON_URL = weaconUrl;
    // Keep the consumed binding key only in the resident Agent process. Provider
    // processes use opaque local context tokens and never receive this credential.
    if (opts.auth) process.env.WEACON_AUTH = opts.auth;

    // Create the ~/.weacon work root up-front. All agent state and future
    // working files / dependencies live under here.
    const home = ensureWeaconHome();
    ensureReposRoot();
    ensureTasksRoot();
    cleanupStaleSubagentMcpConfigs();
    console.log(`[weacon-agent] work root: ${home}`);
    const managedSkills = reconcileManagedSkills();
    for (const result of managedSkills) {
      const detail = result.error ? `: ${result.error}` : '';
      const message = `[weacon-agent] managed skill ${result.skill} (${result.provider}): ${result.status}${detail}`;
      if (result.status === 'failed') console.warn(message);
      else console.log(message);
    }
    const stopLogRetention = startLogRetention();

    const agentId = getAgentId();
    writeConnectionStatus('connecting');

    let heartbeat: HeartbeatHandle | undefined;
    let wsChannel: WsChannelHandle | null = null;
    const handle = await startServer(preferredPort, {
      host: opts.ws || opts.localDevice ? '127.0.0.1' : (process.env.WEACON_AGENT_BIND_HOST || '0.0.0.0'),
      strictPort: opts.strictPort, auth: opts.auth, heartbeat: () => heartbeat?.snapshot(),
      ...(opts.ws ? { wsCallback: (body: import('./callback.js').CallbackBody) => wsChannel?.sendCallback(body) ?? Promise.resolve(false) } : {}),
    });
    const port = handle.port;
    const localControl = publishLocalControl(port, opts.ws ? { transport: 'reverse-ws', weaconUrl } : undefined, localChatBindingFingerprint());
    process.env.WEACON_AGENT_LOCAL_URL = `http://127.0.0.1:${port}`;
    const fallback = port !== preferredPort ? ` (preferred :${preferredPort} was unavailable)` : '';
    console.log(`[weacon-agent] v${getVersion()} listening on :${port}${fallback} (agentId=${agentId})`);
    let advertisedEndpoint: Awaited<ReturnType<typeof resolveAdvertisedEndpoint>>;
    try {
      advertisedEndpoint = await resolveAdvertisedEndpoint(weaconUrl, port, opts);
    } catch (error) {
      writeConnectionStatus('fatal', error instanceof Error ? error.message : String(error));
      throw error;
    }

    if (opts.localDevice && opts.ws) throw new Error('--local-device and --ws are mutually exclusive');
    if ((opts.localDevice || opts.ws) && !opts.auth) throw new Error(`${opts.ws ? '--ws' : '--local-device'} requires --auth`);
    if (opts.ws) {
      const { startWsChannel } = await import('./ws-channel.js');
      wsChannel = startWsChannel(weaconUrl, opts.auth as string, {
        port, get ip() { return advertisedEndpoint.ip; }, reportPort: advertisedEndpoint.port, activeChatIds: listActiveChatIds,
      });
    }
    if (wsChannel) configureWsCallbackTransport(wsChannel.sendCallback);
    startCallbackOutbox(weaconUrl);
    const stopPluginRecovery = startPluginRecovery();
    const stopTargetNotifyOutbox = startTargetNotifyOutbox();
    const stopLocalChats = startLocalChats();
    const portInventory = startPortInventory();

    let portMonitor: PortMonitorHandle | undefined;
    const ensurePortMonitor = () => {
      if (!portMonitor) portMonitor = startPortMonitor(weaconUrl);
    };
    let reverseChannel: ReturnType<typeof startReverseChannel> | undefined;
    let closing = false;
    heartbeat = createHeartbeat({
      enabled: !opts.ws,
      report: async (signal, quiet) => {
        let fatal = false;
        const connected = await reportToWeacon(
          weaconUrl, port, opts.auth, quiet, opts.localDevice,
          undefined, advertisedEndpoint,
          { signal, onFatal: () => { fatal = true; } },
        );
        return { connected, fatal };
      },
      onResult: ({ connected, error }) => {
        if (error) writeConnectionStatus('retrying', error, opts.localDevice ? 'reverse-sse' : 'direct-http');
        if (connected) {
          // Bind successfully before opening the authenticated SSE channel.
          if (opts.localDevice && !reverseChannel) reverseChannel = startReverseChannel(weaconUrl, opts.auth as string);
          ensurePortMonitor();
        }
      },
    });

    // Graceful shutdown so weacon-cli can restart us cleanly on version bump.
    const shutdown = async (sig: string) => {
      stopPluginRecovery();
      if (closing) return;
      closing = true;
      console.log(`[weacon-agent] received ${sig}, shutting down…`);
      heartbeat?.stop();
      stopTargetNotifyOutbox();
      stopLocalChats();
      stopLogRetention();
      reverseChannel?.stop();
      wsChannel?.stop();
      shutdownGitQueries();
      await portMonitor?.stop();
      await portInventory.stop();
      await handle.close();
      clearLocalControl(process.pid);
      // Freeze queued clones before waiting on any other subsystem; otherwise
      // an active clone could release a slot and start queued work mid-shutdown.
      shutdownRepoCloneScheduler();
      await shutdownPiRuntimePrewarm();
      await shutdownActiveChatTurns();
      await shutdownRepoOperations();
      await flushActionLogs();
      process.exit(0);
    };
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
    process.on('SIGINT', () => void shutdown('SIGINT'));
    // Install shutdown hooks before the first asynchronous report.
    heartbeat.start();
    if (opts.ws) {
      try { ensurePortMonitor(); }
      catch (error) { console.warn('[weacon-agent] port monitor startup failed:', error); }
    }
    // Warm Pi only after startup validation and shutdown hooks are installed.
    // The asynchronous version probe and prewarm never gate other providers.
    void prewarmPiRuntime().catch((error) => {
      console.warn(`[weacon-agent] Pi dependency prewarm skipped: ${error instanceof Error ? error.message : String(error)}`);
    });
  });

const WEEKDAYS: Record<string, number> = {
  monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6, sunday: 7,
};

async function runBotSetting(request: BotSettingRequest): Promise<Record<string, unknown>> {
  const localControl = readLocalControl();
  const localUrl = process.env.WEACON_AGENT_LOCAL_URL ?? localControl?.url;
  const contextToken = process.env.WEACON_TASK_CONTEXT_TOKEN ?? localControl?.token;
  if (localUrl && contextToken) {
    const response = await fetch(`${localUrl.replace(/\/+$/, '')}/internal/bot-setting`, {
      method: 'POST',
      headers: { authorization: `Bearer ${contextToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(request),
    });
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok || body.ok !== true) throw new Error(typeof body.error === 'string' ? body.error : `weacon-agent returned HTTP ${response.status}`);
    return body;
  }
  const weaconUrl = process.env.WEACON_URL;
  const auth = process.env.WEACON_AUTH;
  if (!weaconUrl || !auth) throw new Error('bot-setting must run after weacon-cli start');
  return requestBotSetting(weaconUrl, auth, request);
}

program
  .command('bot-setting')
  .description('create a User Bot or update its configuration')
  .option('--name <name>', 'name used when creating a new bot', 'Weacon AI 助手')
  .option('--update-config <json>', 'partially update a bot using a JSON object')
  .option('--json', 'print machine-readable progress')
  .action(async (opts: { name: string; updateConfig?: string; json?: boolean }) => {
    if (opts.updateConfig) {
      const result = await runBotSetting({ operation: 'update-config', config: parseBotConfig(opts.updateConfig) });
      console.log(JSON.stringify(result, null, opts.json ? 0 : 2));
      return;
    }
    let result = await runBotSetting({ operation: 'provision', name: opts.name });
    let provisioning = result.provisioning as Record<string, unknown> | undefined;
    if (!provisioning || typeof provisioning.id !== 'string') throw new Error('Platform did not return a provisioning job');
    const terminal = new Set(['complete', 'expired', 'failed']);
    const jobId = String(provisioning.id);
    let cancelling = false;
    const cancel = (signal: NodeJS.Signals) => {
      if (cancelling || terminal.has(String(provisioning?.status))) return;
      cancelling = true;
      const deadline = new Promise<void>((resolve) => setTimeout(resolve, 2_000));
      void Promise.race([runBotSetting({ operation: 'cancel', jobId }).then(() => undefined), deadline])
        .catch(() => undefined)
        .finally(() => process.exit(signal === 'SIGINT' ? 130 : 143));
    };
    const onSigint = () => cancel('SIGINT');
    const onSigterm = () => cancel('SIGTERM');
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
    try {
      if (opts.json) console.log(JSON.stringify(result));
      else if (provisioning.qrValue) console.log(`请用飞书扫描二维码链接：\n${String(provisioning.qrValue)}`);
      while (!terminal.has(String(provisioning.status))) {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        result = await runBotSetting({ operation: 'poll', jobId });
        provisioning = result.provisioning as Record<string, unknown>;
        if (opts.json) console.log(JSON.stringify(result));
        else console.log(`[${String(provisioning.status)}] ${String(provisioning.message ?? '')}`);
      }
    } catch (error) {
      await runBotSetting({ operation: 'cancel', jobId }).catch(() => undefined);
      throw error;
    } finally {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
    }
    if (provisioning.status !== 'complete') throw new Error(String(provisioning.message || '机器人创建失败'));
    if (!opts.json) console.log(`机器人创建完成：${String((provisioning.bot as Record<string, unknown> | undefined)?.appId ?? provisioning.appId ?? '')}`);
  });

async function runScheduleRequest(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path = '', body?: Record<string, unknown>) {
  const localUrl = process.env.WEACON_AGENT_LOCAL_URL;
  const token = process.env.WEACON_TASK_CONTEXT_TOKEN;
  if (!localUrl || !token) throw new Error('schedule commands must run inside a Weacon Task chat');
  const response = await fetch(`${localUrl}/internal/scheduled-tasks${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const result = await response.json().catch(() => ({})) as { ok?: boolean; error?: string } & Record<string, unknown>;
  if (!response.ok || result.ok !== true) {
    const message = response.status === 404 && path.endsWith('/trigger') && result.error === 'not found'
      ? 'Installed weacon-agent does not support schedule trigger; upgrade weacon-agent'
      : result.error || `weacon-agent returned HTTP ${response.status}`;
    throw new Error(`${message}${typeof result.runId === 'string' ? `; existing run ${result.runId}` : ''}`);
  }
  return result;
}

function printScheduleResult(result: Record<string, unknown>, json: boolean | undefined, verb: string): void {
  if (json) {
    console.log(JSON.stringify(result));
    return;
  }
  const schedule = result.schedule as Record<string, unknown> | undefined;
  const nextRun = schedule?.next_run_at ? `; next run ${String(schedule.next_run_at)}` : '';
  console.log(`Scheduled task ${verb}: ${String(schedule?.name ?? '')} (${String(schedule?.schedule_id ?? 'unknown')})${nextRun}`);
}

const scheduleCommand = program
  .command('schedule')
  .description('create schedules for the current Task and manage all schedules owned by the current user');

interface ScheduleTimingOptions {
  at?: string;
  once?: string;
  daily?: boolean;
  weekly?: string;
  interval?: string;
  startAt?: string;
  endAt?: string;
}

function intervalScheduleOptions(opts: ScheduleTimingOptions) {
  const hasIntervalFields = opts.interval !== undefined || opts.startAt !== undefined || opts.endAt !== undefined;
  if (hasIntervalFields && (opts.once !== undefined || opts.daily || opts.weekly !== undefined || opts.at !== undefined)) {
    throw new Error('--interval, --start-at and --end-at cannot be combined with --once, --daily, --weekly or --at');
  }
  if (opts.interval !== undefined && !/^\d+$/.test(opts.interval)) throw new Error('--interval must be a positive integer in minutes');
  return {
    ...(opts.interval !== undefined ? { frequency: 'interval', intervalMinutes: Number(opts.interval) } : {}),
    ...(opts.startAt !== undefined ? { intervalStartAt: opts.startAt } : {}),
    ...(opts.endAt !== undefined ? { intervalEndAt: opts.endAt === 'permanent' ? null : opts.endAt } : {}),
  };
}

scheduleCommand
  .command('trigger')
  .description('run a saved schedule once now without changing its automatic schedule')
  .argument('<schedule-id>', 'scheduled task ID')
  .option('--request-id <uuid>', 'idempotency key; reuse the same ID when retrying')
  .option('--json', 'print the accepted run as JSON')
  .action(async (scheduleId: string, opts: { requestId?: string; json?: boolean }) => {
    const input = validateScheduledTaskTriggerInput({ requestId: opts.requestId ?? crypto.randomUUID() });
    try {
      const result = await runScheduleRequest('POST', `/${encodeURIComponent(scheduleId)}/trigger`, input);
      if (opts.json) console.log(JSON.stringify(result));
      else console.log(`Scheduled task run accepted: ${String(result.runId)} (${String(result.status)}); request ID ${input.requestId}`);
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}; retry with --request-id ${input.requestId}`);
    }
  });

scheduleCommand
  .command('create')
  .requiredOption('--name <name>', 'scheduled task name')
  .requiredOption('--prompt <prompt>', 'prompt to run')
  .option('--at <HH:mm>', 'Asia/Shanghai trigger time for daily or weekly schedules')
  .option('--once <date-time>', 'run once at YYYY-MM-DD HH:mm in Asia/Shanghai')
  .option('--daily', 'run every day')
  .option('--weekly <weekday>', 'run weekly (monday through sunday)')
  .option('--interval <minutes>', 'run every N minutes')
  .option('--start-at <date-time>', 'interval start in Asia/Shanghai (YYYY-MM-DD HH:mm or now)')
  .option('--end-at <date-time>', 'interval end in Asia/Shanghai (YYYY-MM-DD HH:mm or permanent)')
  .option('--request-id <uuid>', 'idempotency key; reuse the same value when retrying', crypto.randomUUID())
  .option('--polltask-id <id>', 'trusted poll task identity to attach to scheduled monitor runs')
  .option('--json', 'print machine-readable output')
  .action(async (opts: ScheduleTimingOptions & { name: string; prompt: string; requestId: string; polltaskId?: string; json?: boolean }) => {
    if ([opts.once, opts.daily, opts.weekly, opts.interval].filter(Boolean).length !== 1) {
      throw new Error('choose exactly one of --once, --daily, --weekly, or --interval');
    }
    const interval = intervalScheduleOptions(opts);
    if (opts.once && opts.at) throw new Error('--at cannot be combined with --once');
    if ((opts.daily || opts.weekly) && !opts.at) throw new Error('--at is required for daily or weekly schedules');
    if (opts.interval && !opts.startAt) throw new Error('--start-at is required with --interval');
    const weekday = opts.weekly ? WEEKDAYS[opts.weekly.toLowerCase()] : null;
    if (opts.weekly && !weekday) throw new Error('--weekly must be monday through sunday');
    const input = validateScheduledTaskInput({
      requestId: opts.requestId,
      polltaskId: opts.polltaskId,
      name: opts.name,
      prompt: opts.prompt,
      timeOfDay: opts.at ?? '',
      runOnceAt: opts.once ?? null,
      frequency: opts.once ? 'once' : opts.daily ? 'daily' : 'weekly',
      weekday,
      ...interval,
    });
    printScheduleResult(await runScheduleRequest('POST', '', input as unknown as Record<string, unknown>), opts.json, 'created');
  });

scheduleCommand
  .command('list')
  .description('list all scheduled tasks owned by the current user')
  .option('--json', 'print machine-readable output')
  .action(async (opts: { json?: boolean }) => {
    const result = await runScheduleRequest('GET');
    if (opts.json) {
      console.log(JSON.stringify(result));
      return;
    }
    const schedules = Array.isArray(result.schedules) ? result.schedules as Array<Record<string, unknown>> : [];
    if (!schedules.length) {
      console.log('No scheduled tasks found for the current user.');
      return;
    }
    for (const schedule of schedules) {
      const state = Boolean(schedule.enabled) ? 'enabled' : 'disabled';
      const nextRun = schedule.next_run_at ? `; next run ${String(schedule.next_run_at)}` : '';
      const timing = schedule.frequency === 'interval' ? `every ${String(schedule.interval_minutes)} min` : String(schedule.frequency);
      console.log(`${String(schedule.schedule_id)}\t${String(schedule.name)}\t${state}\t${timing}${nextRun}`);
    }
  });

scheduleCommand
  .command('update')
  .description('update a scheduled task owned by the current user')
  .argument('<schedule-id>', 'scheduled task ID')
  .option('--name <name>', 'new scheduled task name')
  .option('--prompt <prompt>', 'new prompt to run')
  .option('--at <HH:mm>', 'new Asia/Shanghai trigger time for a daily or weekly schedule')
  .option('--once <date-time>', 'change to run once at YYYY-MM-DD HH:mm in Asia/Shanghai')
  .option('--daily', 'change to run every day')
  .option('--weekly <weekday>', 'change to run weekly (monday through sunday)')
  .option('--interval <minutes>', 'set the interval in minutes')
  .option('--start-at <date-time>', 'set the interval start in Asia/Shanghai (YYYY-MM-DD HH:mm or now)')
  .option('--end-at <date-time>', 'set the interval end in Asia/Shanghai (YYYY-MM-DD HH:mm or permanent)')
  .option('--json', 'print machine-readable output')
  .action(async (scheduleId: string, opts: ScheduleTimingOptions & { name?: string; prompt?: string; json?: boolean }) => {
    if ([opts.once, opts.daily, opts.weekly, opts.interval].filter(Boolean).length > 1) {
      throw new Error('choose at most one of --once, --daily, --weekly, or --interval');
    }
    const interval = intervalScheduleOptions(opts);
    if (opts.once && opts.at) throw new Error('--at cannot be combined with --once');
    if ((opts.daily || opts.weekly) && !opts.at) throw new Error('--at is required when changing to daily or weekly');
    const weekday = opts.weekly ? WEEKDAYS[opts.weekly.toLowerCase()] : undefined;
    if (opts.weekly && !weekday) throw new Error('--weekly must be monday through sunday');
    const input = validateScheduledTaskUpdateInput({
      ...(opts.name !== undefined ? { name: opts.name } : {}),
      ...(opts.prompt !== undefined ? { prompt: opts.prompt } : {}),
      ...(opts.at !== undefined ? { timeOfDay: opts.at } : {}),
      ...(opts.once !== undefined ? { frequency: 'once', runOnceAt: opts.once } : {}),
      ...(opts.daily ? { frequency: 'daily' } : {}),
      ...(opts.weekly ? { frequency: 'weekly', weekday } : {}),
      ...interval,
    });
    printScheduleResult(await runScheduleRequest('PUT', `/${encodeURIComponent(scheduleId)}`, input as Record<string, unknown>), opts.json, 'updated');
  });

for (const [command, enabled] of [['enable', true], ['disable', false]] as const) {
  scheduleCommand
    .command(command)
    .description(`${command} a scheduled task owned by the current user`)
    .argument('<schedule-id>', 'scheduled task ID')
    .option('--json', 'print machine-readable output')
    .action(async (scheduleId: string, opts: { json?: boolean }) => {
      printScheduleResult(await runScheduleRequest('PATCH', `/${encodeURIComponent(scheduleId)}`, { enabled }), opts.json, command === 'enable' ? 'enabled' : 'disabled');
    });
}

scheduleCommand
  .command('delete')
  .description('soft-delete a scheduled task owned by the current user')
  .argument('<schedule-id>', 'scheduled task ID')
  .option('--json', 'print machine-readable output')
  .action(async (scheduleId: string, opts: { json?: boolean }) => {
    const result = await runScheduleRequest('DELETE', `/${encodeURIComponent(scheduleId)}`);
    if (opts.json) console.log(JSON.stringify(result));
    else console.log(`Scheduled task deleted: ${scheduleId}`);
  });

type NotifyChannel = 'all' | 'platform' | 'bot';
type NotifyLevel = 'info' | 'success' | 'warning' | 'error';

program
  .command('notify')
  .description('notify the developer who owns this Weacon agent')
  .argument('<message>', 'notification body')
  .option('-t, --title <title>', 'notification title', 'Weacon notification')
  .option('-c, --channel <channel>', 'delivery channel: all (default), platform, or bot; targeted notifications default to bot')
  .option('-l, --level <level>', 'severity: info, success, warning, or error', 'info')
  .option('--header-color <color>', 'card header theme color (defaults to the level color)')
  .option('--subtitle <text>', 'card header subtitle (plain text)')
  .option('--body-format <format>', 'notification body format: markdown or plain (default: markdown)')
  .option('--ui-json <json>', 'card header/body styles; explicit flags override matching fields')
  .option('--targetUsersEmail <emails...>', 'main Bot recipient emails, separated by spaces or commas (sender whitelist required)')
  .option('--botid <appid>', 'use the owner-bound User Bot with this app ID')
  .option('--groupid <chat-id>', 'send the User Bot card to this group chat ID')
  .option('--chatid <chat-id>', 'Weacon chat used for resume or new-chat task context when the form is submitted')
  .option('--form-json <json>', 'structured interactive form JSON')
  .option('-b, --weacon-url <url>', 'Weacon platform base URL', process.env.WEACON_URL ?? DEFAULT_WEACON_URL)
  .option('--json', 'print a machine-readable result')
  .action(async (
    message: string,
    opts: NotifyUiOptions & {
      title: string;
      channel?: string;
      targetUsersEmail?: string[];
      level: string;
      botid?: string;
      groupid?: string;
      chatid?: string;
      formJson?: string;
      weaconUrl: string;
      json?: boolean;
    },
    command: Command,
  ) => {
    if (opts.targetUsersEmail !== undefined) {
      if (command.getOptionValueSource('weaconUrl') === 'cli') throw new Error('指定收件人通知使用常驻 Agent 的平台连接，不支持覆盖 --weacon-url');
      const ui = resolveNotifyUiOptions(opts, 'bot');
      await executeTargetNotify({ title: opts.title, message, level: opts.level,
        targetUsersEmail: opts.targetUsersEmail, ...(opts.channel ? { channel: opts.channel } : {}),
        ...(opts.botid !== undefined ? { botId: opts.botid } : {}),
        ...(opts.groupid !== undefined ? { groupId: opts.groupid } : {}),
        ...(opts.chatid !== undefined ? { chatId: opts.chatid } : {}),
        ...(opts.formJson !== undefined ? { formJson: opts.formJson } : {}), ...(ui ? { ui } : {}) }, opts.json);
      return;
    }
    const channel = (opts.channel ?? 'all') as NotifyChannel;
    const level = opts.level as NotifyLevel;
    if (!(['all', 'platform', 'bot'] as string[]).includes(channel)) {
      throw new Error('--channel must be one of: all, platform, bot');
    }
    if (!(['info', 'success', 'warning', 'error'] as string[]).includes(level)) {
      throw new Error('--level must be one of: info, success, warning, error');
    }
    const ui = resolveNotifyUiOptions(opts, channel);
    const title = opts.title.trim();
    const content = message.trim();
    const botId = opts.botid?.trim();
    const groupId = opts.groupid?.trim();
    const chatId = opts.chatid?.trim();
    if (!title || title.length > 120) throw new Error('--title must contain 1-120 characters');
    if (!content || content.length > 4_000) throw new Error('message must contain 1-4000 characters');
    if (opts.botid !== undefined && (!botId || botId.length > 128)) {
      throw new Error('--botid must contain 1-128 characters');
    }
    if (opts.groupid !== undefined && (!groupId || groupId.length > 128)) {
      throw new Error('--groupid must contain 1-128 characters');
    }
    if (groupId && !botId) throw new Error('--groupid requires --botid');
    if (botId && channel === 'platform') {
      throw new Error('--botid cannot be used with --channel platform');
    }
    let form: import('./notify-form.js').NotifyFormSchema | undefined;
    if (opts.formJson !== undefined) {
      const { parseNotifyFormJson } = await import('./notify-form.js');
      form = parseNotifyFormJson(opts.formJson);
      if (channel !== 'bot' || !botId || !groupId || !chatId) {
        throw new Error('--form-json requires --channel bot, --botid, --groupid, and --chatid');
      }
    }
    if (opts.chatid !== undefined && (!chatId || chatId.length > 128)) throw new Error('--chatid must contain 1-128 characters');
    if (chatId && !form) throw new Error('--chatid requires --form-json');

    ensureWeaconHome();
    const eventId = crypto.randomUUID();
    const { configureWsCliCallbacks } = await import('./ws-cli-callback.js');
    configureWsCliCallbacks(opts.weaconUrl);
    const delivered = await sendCallback(opts.weaconUrl, {
      eventId,
      actionType: 'agent-notify',
      stage: 'notify',
      notify: true,
      payload: {
        title,
        message: content,
        level,
        channel,
        ...(ui ? { ui } : {}),
        ...(botId ? { botId } : {}),
        ...(groupId ? { groupId } : {}),
        ...(chatId ? { chatId } : {}),
        ...(form ? { interaction: { type: 'form', schema: form } } : {}),
      },
    });
    const result = {
      ok: true,
      eventId,
      status: delivered ? 'delivered' : 'queued',
      channel,
      recipient: groupId ? 'user-bot-group' : 'agent-owner',
      ...(botId ? { botId } : {}),
      ...(groupId ? { groupId } : {}),
    };
    if (opts.json) console.log(JSON.stringify(result));
    else {
      console.log(
        `[weacon-agent] notification ${result.status} for this agent's owner ` +
        `(channel=${channel}, eventId=${eventId})`,
      );
    }
  });

registerTargetNotifyStatus(program);
registerChatStatusCommand(program);
registerChatOperationsCommands(program);
registerOrchestratorCommands(program);
registerWorkspaceCommands(program);
registerBotContextCommands(program);
registerAgentConfigCommands(program);
registerLocalChatCommands(program);
registerDownloadSession(program);
registerPluginCommand(program);

program.parseAsync(process.argv).catch((err) => {
  console.error('[weacon-agent] fatal:', err instanceof Error ? err.message : err);
  process.exit(1);
});
