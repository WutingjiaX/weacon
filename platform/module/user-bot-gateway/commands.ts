export type BotCommandScope = 'p2p' | 'group';

export interface ParsedBotCommand {
  name: string;
  args: string;
  scope: BotCommandScope;
}

export interface BotCommandResult {
  message: string;
  platformUrl: string;
  tasksCard?: import('./group-tasks-card').GroupTasksCard;
  execution?: { actionId: string; taskId: string; chatId: string; provider: string };
}

export type TasksCommand = { kind: 'list'; page: number } | { kind: 'resume'; number: string; prompt: string };

export function parseTasksCommand(args: string): TasksCommand {
  const value = args.trim();
  if (!value) return { kind: 'list', page: 1 };
  const page = /^page\s+([1-9]\d*)$/i.exec(value);
  if (page && Number.isSafeInteger(Number(page[1])) && Number(page[1]) <= 1_000_000) return { kind: 'list', page: Number(page[1]) };
  const resume = /^#([1-9]\d*)(?:\s+([\s\S]*))?$/.exec(value);
  if (!resume || resume[1].length > 19 || BigInt(resume[1]) > 9223372036854775807n) throw new Error('用法：/tasks 或 /tasks #编号 你的指令（翻页：/tasks page 2）');
  return { kind: 'resume', number: resume[1], prompt: resume[2]?.trim() || '继续当前任务。' };
}

export interface BotCommandServices {
  helpText: string;
  createNewConversation(): Promise<BotCommandResult>;
  connectMeego(url: string): Promise<BotCommandResult>;
  prepareArchive(): Promise<BotCommandResult>;
  tasks?(command: TasksCommand): Promise<BotCommandResult>;
}

interface BotCommandDefinition {
  name: string;
  scopes: readonly BotCommandScope[];
  usage: string;
  description: string;
  requiresGroupTarget?: boolean;
  acceptsAttachments?: boolean;
  allowsGroupCollaborators?: boolean;
  execute(args: string, services: BotCommandServices, scope: BotCommandScope): Promise<BotCommandResult>;
}

const COMMANDS: readonly BotCommandDefinition[] = [
  {
    name: 'tasks',
    scopes: ['group'],
    usage: '/tasks [#编号 你的指令]',
    description: '按状态查看当前群需求的对话清单；使用 #编号 续聊指定对话。翻页：/tasks page 2。',
    requiresGroupTarget: false,
    acceptsAttachments: true,
    allowsGroupCollaborators: true,
    async execute(args, services) {
      if (!services.tasks) throw new Error('任务清单服务不可用');
      return services.tasks(parseTasksCommand(args));
    },
  },
  {
    name: 'new',
    scopes: ['p2p'],
    usage: '/new',
    description: '创建一个新的 AI Agent 对话，后续私聊消息进入该对话。',
    async execute(args, services) {
      if (args) throw new Error('/new 不接受额外参数');
      return services.createNewConversation();
    },
  },
  {
    name: 'connect-meego',
    scopes: ['group'],
    usage: '/connect-meego <Meego 需求链接>',
    description: '把当前群对应的平台需求关联到指定 Meego 需求。',
    async execute(args, services) {
      if (!args || /\s/.test(args)) {
        throw new Error('用法：/connect-meego <Meego 需求链接>');
      }
      return services.connectMeego(args);
    },
  },
  {
    name: 'archive',
    scopes: ['group'],
    usage: '/archive',
    description: '汇总当前群需求下的 DevBox Task，并在确认后全部归档。',
    async execute(args, services) {
      if (args) throw new Error('/archive 不接受额外参数');
      return services.prepareArchive();
    },
  },
  {
    name: 'help',
    allowsGroupCollaborators: true,
    requiresGroupTarget: false,
    scopes: ['p2p', 'group'],
    usage: '/help',
    description: '查看当前会话支持的命令和使用方式。',
    async execute(args, services, scope) {
      if (args) throw new Error('/help 不接受额外参数');
      return { message: renderCommandHelp(scope, services.helpText), platformUrl: '' };
    },
  },
];

const COMMAND_BY_NAME = new Map(COMMANDS.map((definition) => [definition.name, definition]));

export function botCommandAllowsGroupCollaborators(name: string): boolean {
  return COMMAND_BY_NAME.get(name)?.allowsGroupCollaborators === true;
}

export function botCommandNeedsGroupTarget(name: string | null | undefined): boolean {
  return !name || COMMAND_BY_NAME.get(name)?.requiresGroupTarget !== false;
}

export function parseBotMessageCommand(content: string, scope: BotCommandScope, hasAttachments = false): ParsedBotCommand | null {
  const command = parseBotCommand(content, scope);
  return command && (!hasAttachments || COMMAND_BY_NAME.get(command.name)?.acceptsAttachments) ? command : null;
}

export function parseBotCommand(content: string, scope: BotCommandScope): ParsedBotCommand | null {
  const value = content.trim();
  if (!value.startsWith('/')) return null;
  const separator = value.search(/\s/);
  const name = value.slice(1, separator < 0 ? undefined : separator).toLowerCase();
  const definition = COMMAND_BY_NAME.get(name);
  if (!definition || !definition.scopes.includes(scope)) return null;
  return { name, args: separator < 0 ? '' : value.slice(separator).trim(), scope };
}

export function renderCommandHelp(scope: BotCommandScope, helpText = ''): string {
  const scene = scope === 'p2p' ? '私聊' : '群聊 @ Bot';
  const commands = COMMANDS.filter((definition) => definition.scopes.includes(scope));
  return [
    ...(helpText.trim() ? [helpText.trim(), ''] : []),
    `### ${scene}支持的命令`,
    '',
    ...commands.flatMap((definition) => [
      `**${definition.usage}**`,
      definition.description,
      '',
    ]),
    scope === 'group' ? '群聊命令需要 @ Bot 后发送；/tasks 与普通群聊 @ 共用协同权限配置，/help 可供允许协同的成员使用，其他管理命令仅限 Bot 所有者执行。' : '直接向 Bot 发送命令即可。',
  ].join('\n');
}

export async function executeBotCommand(
  command: ParsedBotCommand,
  services: BotCommandServices,
): Promise<BotCommandResult> {
  const definition = COMMAND_BY_NAME.get(command.name);
  if (!definition) throw new Error(`不支持的 Bot 命令：/${command.name}`);
  return definition.execute(command.args, services, command.scope);
}
