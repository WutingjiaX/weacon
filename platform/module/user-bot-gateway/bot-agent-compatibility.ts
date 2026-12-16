import { agentAssetFiles, hasExtendedAssets, validateAssetBundle } from '../../app/lib/agentAssets';
import type { AgentConfig } from '../agent-configs/types';
import { providerLabel, type ChatProvider } from '../tasks/providers';

export type BotAgentMode = 'native' | 'legacy-files' | 'legacy-skills';

type AgentAssets = Pick<AgentConfig, 'skills' | 'files'>;
type CapabilityReply = { ok: boolean; body: unknown };

export class BotAgentCapabilityError extends Error {
  constructor(message: string, readonly retryable = false) {
    super(message);
  }
}

export function legacyBotAgentSkills(config: AgentAssets): Array<{ path: string; content: string }> {
  const files = agentAssetFiles(config);
  const unsupported = () => new BotAgentCapabilityError('绑定的个人 Agent 含有旧协议无法完整加载的文件资产，请更新当前 DevBox 的 weacon-agent');
  if (hasExtendedAssets(files)) throw unsupported();
  let skills: ReturnType<typeof validateAssetBundle>['skills'];
  try {
    // The historical Skills runtime used these same file, count, and total-byte limits.
    skills = validateAssetBundle('', files).skills;
  } catch {
    throw unsupported();
  }
  // The old runtime limits the path after stripping `skills/` and trims whitespace.
  if (skills.some(({ path }) => path.length > 512 || path.trim() !== path)) throw unsupported();
  return skills;
}

export function classifyBotAgentCapabilities(response: CapabilityReply, provider: ChatProvider,
  config: AgentAssets & Pick<AgentConfig, 'scope'>): BotAgentMode {
  const body = response.body as { ok?: boolean; result?: {
    agentChat?: number; agentAssets?: number; agentChatPreservesTaskOverlay?: number;
    providers?: Partial<Record<ChatProvider, { available?: boolean }>>;
  } } | null;
  const capabilities = body?.result;
  const providers = capabilities?.providers;
  const unavailable = () => new BotAgentCapabilityError('暂时无法确认开发机对话能力，请检查 DevBox 连接后重试', true);
  if (!response.ok || body?.ok === false || !providers || typeof providers !== 'object' || Array.isArray(providers)) {
    throw unavailable();
  }
  const availability = providers[provider]?.available;
  if (!Object.hasOwn(providers, provider) || availability === false) {
    throw new BotAgentCapabilityError(`当前 DevBox 无法使用 ${providerLabel(provider)}`);
  }
  if (availability !== true) throw unavailable();

  if (capabilities.agentChat === 1 && capabilities.agentAssets === 1 && capabilities.agentChatPreservesTaskOverlay === 1) {
    return 'native';
  }
  if (config.scope === 'team') {
    throw new BotAgentCapabilityError('团队 Agent 群聊需要支持会话资产隔离的 weacon-agent，请更新当前 DevBox');
  }
  if (capabilities.agentAssets === 1) return 'legacy-files';
  legacyBotAgentSkills(config);
  return 'legacy-skills';
}
