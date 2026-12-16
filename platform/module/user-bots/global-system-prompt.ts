import 'server-only';

import { executeWeacon as execute, queryOneWeaconRow as queryOne } from '../rds';
import { ensureUserBotGlobalPromptSchema } from '../rds/schema';

const SETTING_KEY = 'user_bot_global_system_prompt';
export const USER_BOT_GLOBAL_SYSTEM_PROMPT_MAX_LENGTH = 16_000;
export const DEFAULT_USER_BOT_GLOBAL_SYSTEM_PROMPT = `当任务涉及生成、分析或展示图片时，请在最终回答中直接输出图片文件的绝对路径。平台会识别 PNG、JPG、JPEG、GIF、WebP 图片路径，并将图片展示在 User Bot 消息卡片末尾。请确保图片已保存到当前 Task 工作区内，并在文字结论中清楚说明图片内容。`;

export async function getUserBotGlobalSystemPrompt(): Promise<string> {
  await ensureUserBotGlobalPromptSchema();
  const row = await queryOne<{ setting_value: string }>(
    'SELECT setting_value FROM weacon_platform_settings WHERE setting_key = ?',
    [SETTING_KEY],
  );
  return row?.setting_value?.trim() || DEFAULT_USER_BOT_GLOBAL_SYSTEM_PROMPT;
}

export async function updateUserBotGlobalSystemPrompt(value: string, actorSsoId: string): Promise<string> {
  await ensureUserBotGlobalPromptSchema();
  const prompt = value.trim();
  if (!prompt) throw new Error('User Bot System Prompt 不能为空');
  if ([...prompt].length > USER_BOT_GLOBAL_SYSTEM_PROMPT_MAX_LENGTH) {
    throw new Error(`User Bot System Prompt 不能超过 ${USER_BOT_GLOBAL_SYSTEM_PROMPT_MAX_LENGTH} 个字符`);
  }
  await execute(
    `INSERT INTO weacon_platform_settings (setting_key, setting_value, updated_by_sso_id)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value),
       updated_by_sso_id = VALUES(updated_by_sso_id)`,
    [SETTING_KEY, prompt, actorSsoId],
  );
  return prompt;
}
