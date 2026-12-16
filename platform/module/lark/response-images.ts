import 'server-only';
import { readChatResource } from '../tasks/resources';

const RESPONSE_IMAGE_UPLOAD_ATTEMPTS = 3;

/** The upload callback must use the same Bot identity as the outgoing card. */
export async function uploadResponseImage(input: {
	ownerSsoId: string;
	chatId: string;
	resourceId: string;
	upload: (resource: Awaited<ReturnType<typeof readChatResource>>) => Promise<string>;
	describeUploadError?: (error: unknown) => Error;
}): Promise<string> {
	let lastError: unknown;
	let failedStage: 'read' | 'upload' = 'read';
	for (let attempt = 1; attempt <= RESPONSE_IMAGE_UPLOAD_ATTEMPTS; attempt += 1) {
		try {
			failedStage = 'read';
			const resource = await readChatResource(input.ownerSsoId, input.chatId, input.resourceId);
			failedStage = 'upload';
			const imageKey = await input.upload(resource);
			if (!imageKey) throw new Error('飞书图片上传接口未返回 image_key');
			return imageKey;
		} catch (error) {
			lastError = error;
		}
	}
	if (failedStage === 'upload') throw input.describeUploadError?.(lastError) ?? lastError;
	throw new Error(`读取 Agent 输出图片失败：${lastError instanceof Error ? lastError.message : String(lastError)}`);
}
