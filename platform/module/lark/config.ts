import 'server-only';

export interface LarkConfig {
	appId: string;
	appSecret: string;
	apiBase: string;
	verificationToken: string;
	encryptKey: string;
}

export function getLarkConfig(): LarkConfig {
	const config = {
		appId: process.env.LARK_APP_ID?.trim() ?? '',
		appSecret: process.env.LARK_APP_SECRET?.trim() ?? '',
		apiBase: (process.env.LARK_API_BASE?.trim() || 'https://open.feishu.cn/open-apis').replace(/\/+$/, ''),
		verificationToken: process.env.LARK_VERIFICATION_TOKEN?.trim() ?? '',
		encryptKey: process.env.LARK_ENCRYPT_KEY?.trim() ?? '',
	};
	if (!config.appId || !config.appSecret) {
		throw new Error('LARK_APP_ID and LARK_APP_SECRET are required');
	}
	return config;
}

export function requireLarkCallbackConfig(): LarkConfig {
	const config = getLarkConfig();
	if (!config.verificationToken) {
		throw new Error('Lark card callback requires LARK_VERIFICATION_TOKEN');
	}
	return config;
}
