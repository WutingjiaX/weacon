import 'server-only';
import { larkRequest } from './client';

interface BatchGetIdResponse {
	code: number;
	msg?: string;
	data?: {
		user_list?: Array<{ user_id?: string; email?: string }>;
	};
}

interface GetUserResponse {
	code: number;
	msg?: string;
	data?: { user?: { email?: string } };
}

export async function resolveOpenIdByEmail(email: string): Promise<string> {
	const normalized = email.trim().toLowerCase();
	if (!normalized) throw new Error('Cannot resolve Lark user without an email');
	const response = await larkRequest<BatchGetIdResponse>(
		'/contact/v3/users/batch_get_id?user_id_type=open_id',
		{ method: 'POST', body: JSON.stringify({ emails: [normalized] }) },
	);
	const users = response.data?.user_list ?? [];
	const match = users.find((user) => user.email?.toLowerCase() === normalized) ?? users[0];
	if (!match?.user_id) throw new Error('The current Weacon user is not visible to the Lark app');
	return match.user_id;
}

export class UnresolvedLarkRecipientsError extends Error {
	readonly emails: string[];
	constructor(emails: string[]) {
		super(`The following members are not visible to the Lark app: ${emails.join(', ')}`);
		this.emails = emails;
	}
}

export async function resolveOpenIdsByEmails(emails: string[]): Promise<string[]> {
	const normalized = [...new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean))];
	if (normalized.length === 0) return [];
	const batches = Array.from({ length: Math.ceil(normalized.length / 50) }, (_, index) =>
		normalized.slice(index * 50, (index + 1) * 50));
	const responses = await Promise.all(batches.map((batch) => larkRequest<BatchGetIdResponse>(
		'/contact/v3/users/batch_get_id?user_id_type=open_id',
		{ method: 'POST', body: JSON.stringify({ emails: batch }) },
	)));
	const usersByEmail = new Map(
		responses.flatMap((response) => response.data?.user_list ?? []).flatMap((user) => {
			const email = user.email?.trim().toLowerCase();
			return email && user.user_id ? [[email, user.user_id] as const] : [];
		}),
	);
	const unresolved = normalized.filter((email) => !usersByEmail.has(email));
	if (unresolved.length > 0) {
		throw new UnresolvedLarkRecipientsError(unresolved);
	}
	return normalized.map((email) => usersByEmail.get(email)!);
}

export async function resolveEmailByUserId(userId: string): Promise<string> {
	const normalized = userId.trim();
	if (!normalized) throw new Error('Cannot resolve Lark user without a tenant user_id');
	const response = await larkRequest<GetUserResponse>(
		`/contact/v3/users/${encodeURIComponent(normalized)}?user_id_type=user_id`,
		{ method: 'GET' },
	);
	const email = response.data?.user?.email?.trim().toLowerCase() || '';
	if (!email) throw new Error('The Lark user has no email visible to the Platform Bot');
	return email;
}

/** Resolve an email to the tenant user_id with the Platform Bot, never a User Bot open_id. */
export async function resolveLarkUserByEmail(email: string): Promise<{ userId: string } | null> {
	const response = await larkRequest<BatchGetIdResponse>(
		'/contact/v3/users/batch_get_id?user_id_type=user_id',
		{ method: 'POST', body: JSON.stringify({ emails: [email] }) },
	);
	const match = response.data?.user_list?.find((user) => user.email?.trim().toLowerCase() === email);
	if (!match?.user_id) return null;
	// Verify the reverse mapping too: invalid or hidden emails never create grants.
	if (await resolveEmailByUserId(match.user_id) !== email) return null;
	return { userId: match.user_id };
}
