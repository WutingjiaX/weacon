export interface MeegoLink {
	url: string;
	projectKey: string;
	workItemTypeKey: string;
	workItemId: string;
}

export interface MeegoUser {
	userKey: string;
	email: string;
	status: string;
}

export interface MeegoWorkItem {
	id: string;
	name: string;
	description: string | null;
	projectKey: string;
	projectSimpleName: string;
	workItemTypeKey: string;
	stateKey: string | null;
	createdAt: number | null;
	updatedAt: number | null;
}

export interface MeegoRequirementSource {
	url: string;
	project_key: string;
	project_simple_name: string;
	work_item_type_key: string;
	work_item_id: string;
	state_key: string | null;
	created_at: number | null;
	updated_at: number | null;
}
