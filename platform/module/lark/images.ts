import 'server-only';
import { larkRequest } from './client';

export async function uploadLarkImage(bytes: Buffer, fileName: string, mimeType: string): Promise<string> {
	const body = new FormData();
	body.set('image_type', 'message');
	body.set('image', new Blob([new Uint8Array(bytes)], { type: mimeType }), fileName);
	const response = await larkRequest<{ code: number; data?: { image_key?: string } }>('/im/v1/images', {
		method: 'POST', body,
	});
	if (!response.data?.image_key) throw new Error('飞书图片上传接口未返回 image_key');
	return response.data.image_key;
}
