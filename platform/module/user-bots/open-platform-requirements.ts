/**
 * Weacon user Bot 在飞书开放平台上的唯一能力清单。
 *
 * 所有创建、配置、运行和所有者绑定逻辑都应引用这里，避免页面创建成功后才因
 * 遗漏权限而失败。tenantScopes 使用应用身份（tenant_access_token）调用。
 */
export const USER_BOT_OPEN_PLATFORM_REQUIREMENTS = {
	requiredTenantScopes: [
		'im:message',
		'im:message:send_as_bot',
		'im:chat.members:bot_access',
		// 将结论卡中的 @姓名 转成飞书原生提及，需要读取群成员并解析 open_id。
		'im:chat.members:read',
		// 识别话题群，决定自动回复及初始化卡片投递目标。
		'im:chat:read',
		'im:message.group_at_msg:readonly',
		// message.list 读取群聊最近 30 条上下文需要这一应用权限；仅有 group_at_msg 不足。
		'im:message.group_msg',
		// 获取消息内图片并转成 Agent 可消费的 Chat Resource。
		'im:resource',
		'contact:user.id:readonly',
		'contact:user.employee_id:readonly',
	],
	optionalTenantScopes: [],
	requiredUserScopes: [],
	optionalUserScopes: [],
	requiredAppEvents: [
		'im.message.receive_v1',
		'im.chat.member.bot.added_v1',
	],
	optionalAppEvents: [],
	requiredCallbacks: ['card.action.trigger'],
	optionalCallbacks: [],
	eventMode: 4,
	callbackMode: 4,
} as const;
