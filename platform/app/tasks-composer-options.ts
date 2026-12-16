export const CODEX_COMPOSER_COMMANDS = [
  { name: 'model', description: '切换模型与推理强度', kind: 'local' },
  { name: 'plan', description: '切换计划模式', kind: 'local' },
  { name: 'goal', description: '设置或查看长任务目标', kind: 'agent' },
  { name: 'compact', description: '压缩当前对话上下文', kind: 'agent' },
  { name: 'review', description: '审查当前未提交变更', kind: 'agent' },
  { name: 'stop', description: '停止当前运行中的 turn', kind: 'agent' },
  { name: 'skills', description: '浏览可用 Skills', kind: 'local' },
  { name: 'new', description: '创建新的 Codex 对话', kind: 'local' },
] as const;

export const TRAEX_COMPOSER_COMMANDS = [
  { name: 'model', description: '切换模型与推理强度', kind: 'local' },
  { name: 'plan', description: '切换计划模式', kind: 'local' },
  { name: 'compact', description: '压缩当前对话上下文', kind: 'agent' },
  { name: 'stop', description: '停止当前运行中的 turn', kind: 'agent' },
  { name: 'skills', description: '浏览可用 Skills', kind: 'local' },
  { name: 'new', description: '创建新的 TraeX 对话', kind: 'local' },
] as const;

export const PI_COMPOSER_COMMANDS = [
  { name: 'compact', description: '压缩当前对话上下文', kind: 'agent' },
  { name: 'stop', description: '停止当前运行中的 turn', kind: 'agent' },
  { name: 'skills', description: '浏览可用 Skills', kind: 'local' },
  { name: 'new', description: '创建新的 Pi 对话', kind: 'local' },
] as const;

export const DSH_COMPOSER_COMMANDS = [
  { name: 'model', description: '切换模型与推理强度', kind: 'local' },
  { name: 'plan', description: '切换计划模式', kind: 'local' },
  { name: 'compact', description: '压缩当前对话上下文', kind: 'agent' },
  { name: 'stop', description: '停止当前运行', kind: 'agent' },
  { name: 'skills', description: '浏览可用 Skills', kind: 'local' },
  { name: 'new', description: '创建新的 DeepSeek Harness 对话', kind: 'local' },
] as const;

export const ANTIGRAVITY_COMPOSER_COMMANDS = [
  { name: 'model', description: '切换模型与推理强度', kind: 'local' },
  { name: 'stop', description: '停止当前运行', kind: 'agent' },
  { name: 'skills', description: '浏览可用 Skills', kind: 'local' },
  { name: 'new', description: '创建新的 Antigravity 对话', kind: 'local' },
] as const;
