import 'server-only';
import { resolveResponseImageResources } from '../tasks/response-resources';
import { uploadResponseImage } from '../lark/response-images';
import { uploadLarkImage } from '../lark/images';
import type { ResponseCardImage } from '../lark/response-image-content';

interface PreparedImages {
	images: ResponseCardImage[];
	imageError: string | null;
}

const preparations = new Map<string, { expiresAt: number; result: Promise<PreparedImages> }>();

/** Share image keys across recipients and callback retries, scoped to this platform Bot. */
export function prepareChatResponseImages(input: {
	actionId: string;
	ownerSsoId: string;
	chatId: string;
	response: string;
}): Promise<PreparedImages> {
	const now = Date.now();
	for (const [key, entry] of preparations) {
		if (entry.expiresAt <= now) preparations.delete(key);
	}
	const key = JSON.stringify([input.actionId, input.ownerSsoId, input.chatId]);
	const existing = preparations.get(key);
	if (existing) return existing.result;
	const result = prepareImages(input).catch((error) => {
		preparations.delete(key);
		throw error;
	});
	const oldest = preparations.keys().next().value;
	if (preparations.size >= 512 && oldest) preparations.delete(oldest);
	preparations.set(key, { expiresAt: now + 60 * 60 * 1000, result });
	return result;
}

async function prepareImages(input: { ownerSsoId: string; chatId: string; response: string }): Promise<PreparedImages> {
	const resolved = await resolveResponseImageResources(input);
	const images: ResponseCardImage[] = [];
	let failedCount = resolved.failedCount;
	for (const resource of resolved.resources) {
		try {
			const imageKey = await uploadResponseImage({
				ownerSsoId: input.ownerSsoId, chatId: input.chatId, resourceId: resource.resourceId,
				upload: ({ row, bytes }) => uploadLarkImage(bytes, row.original_name, row.media_type),
			});
			images.push({ imageKey, alt: resource.fileName });
		} catch {
			failedCount += 1;
		}
	}
	return { images, imageError: failedCount ? `${failedCount} 张 Agent 输出图片处理失败，已保留文字回答，请进入平台查看。` : null };
}
