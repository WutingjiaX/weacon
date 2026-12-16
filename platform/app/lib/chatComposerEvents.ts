'use client';

export const ADD_PATH_TO_CHAT_EVENT = 'weacon:add-path-to-chat';

export interface AddPathToChatRequest {
	taskId: string;
	path: string;
}

export function addPathToCurrentChat(taskId: string, path: string): void {
	window.dispatchEvent(new CustomEvent<AddPathToChatRequest>(ADD_PATH_TO_CHAT_EVENT, {
		detail: { taskId, path },
	}));
}
