import 'server-only';
import { plugins } from './plugins.mjs';

// Each integration starts only the workers it uses. The platform's internal
// notification bell and task scheduler operate without a messaging account.
export async function startIntegrations() {
  const enabled = plugins();
  if (enabled.lark) {
    const subagent = await import('../bot/subagent-notification-runtime');
    const target = await import('../bot/target-notify-runtime');
    subagent.startSubagentNotificationRuntime();
    target.startTargetNotifyRuntime();
  }
  if (enabled.bots || enabled.lark) {
    const groups = await import('../bot/group-completion-runtime');
    groups.startGroupCompletionRuntime();
  }
  if (enabled.cards) {
    const cards = await import('../lark/card-interaction-runtime');
    cards.startLarkCardInteractionRuntime();
  }
  if (enabled.bots) {
    const gateway = await import('../user-bot-gateway/runtime');
    gateway.startUserBotGatewayRuntime();
  }
}
