import 'server-only';

import { meegoRequest } from './client';
import { MeegoError } from './errors';
import { parseMeegoLinkResult } from './link';
import type { MeegoLink, MeegoWorkItem } from './types';

export function parseMeegoLink(raw: string): MeegoLink {
	const result = parseMeegoLinkResult(raw);
	if (!result.ok) throw new MeegoError(result.message, 400, 'MEEGO_LINK_INVALID');
	return result.link;
}

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function descriptionOf(item: Record<string, unknown>): string | null {
	const direct = item.description;
	if (typeof direct === 'string' && direct.trim()) return direct.trim();
	const fields = Array.isArray(item.fields) ? item.fields : [];
	for (const fieldValue of fields) {
		const field = record(fieldValue);
		if (!['description', 'desc'].includes(String(field.field_alias ?? field.field_key))) continue;
		if (typeof field.field_value === 'string' && field.field_value.trim()) return field.field_value.trim();
	}
	return null;
}

export async function getMeegoWorkItem(link: MeegoLink, userKey: string): Promise<MeegoWorkItem> {
	const payload = await meegoRequest(
		`/open_api/${encodeURIComponent(link.projectKey)}/work_item/${encodeURIComponent(link.workItemTypeKey)}/query`,
		{ work_item_ids: [Number(link.workItemId)], expand: { need_workflow: true, relation_fields_detail: true, need_multi_text: true, need_user_detail: true } },
		userKey,
	);
	const data = record(payload.data);
	const rows = Array.isArray(payload.data) ? payload.data : Array.isArray(data.data) ? data.data : [];
	const item = record(rows[0]);
	if (!item.id) throw new MeegoError('Meego 需求不存在或当前用户无权访问', 404, 'MEEGO_WORK_ITEM_NOT_FOUND');
	const name = String(item.name ?? '').trim();
	if (!name) throw new MeegoError('Meego 需求缺少标题', 422, 'MEEGO_WORK_ITEM_INVALID');
	const status = record(item.work_item_status);
	return {
		id: String(item.id), name, description: descriptionOf(item),
		projectKey: String(item.project_key ?? link.projectKey),
		projectSimpleName: String(item.simple_name ?? link.projectKey),
		workItemTypeKey: String(item.work_item_type_key ?? link.workItemTypeKey),
		stateKey: status.state_key ? String(status.state_key) : null,
		createdAt: Number.isFinite(Number(item.created_at)) ? Number(item.created_at) : null,
		updatedAt: Number.isFinite(Number(item.updated_at)) ? Number(item.updated_at) : null,
	};
}
