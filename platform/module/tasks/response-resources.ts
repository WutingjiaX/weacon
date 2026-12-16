import 'server-only';

import { randomUUID } from 'node:crypto';
import { importLocalChatResource, type PublicChatResource } from './resources';
import { extractImagePaths } from './response-content';

const IMPORT_ATTEMPTS = 3;

async function importWithRetry(ownerSsoId: string, chatId: string, imagePath: string): Promise<PublicChatResource> {
	let lastError: unknown;
	const resourceId = randomUUID();
	for (let attempt = 1; attempt <= IMPORT_ATTEMPTS; attempt += 1) {
		try {
			return await importLocalChatResource(ownerSsoId, chatId, imagePath, resourceId);
		} catch (error) {
			lastError = error;
		}
	}
	throw lastError;
}

export async function resolveResponseImageResources(input: {
	ownerSsoId: string;
	chatId: string;
	response: string;
}): Promise<{ resources: PublicChatResource[]; failedCount: number }> {
	const resources: PublicChatResource[] = [];
	let failedCount = 0;
	for (const imagePath of extractImagePaths(input.response)) {
		try {
			resources.push(await importWithRetry(input.ownerSsoId, input.chatId, imagePath));
		} catch {
			failedCount += 1;
		}
	}
	return { resources, failedCount };
}
