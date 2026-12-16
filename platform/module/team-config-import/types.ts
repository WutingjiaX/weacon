export type TeamConfigImportModule = 'scripts' | 'repositories' | 'repositoryTemplates';

export interface TeamConfigImportConflict {
	module: TeamConfigImportModule;
	key: string;
	reason: string;
}

export interface TeamConfigImportCounts {
	scripts: number;
	repositories: number;
	repositoryTemplates: number;
}

export interface TeamConfigImportPreview extends TeamConfigImportCounts {
	sourceTeam: { id: number; name: string };
	conflicts: TeamConfigImportConflict[];
}

export type TeamConfigImportResult = TeamConfigImportCounts;

export const TEAM_CONFIG_MODULES: TeamConfigImportModule[] = ['scripts', 'repositories', 'repositoryTemplates'];
export interface TeamConfigImportOptions {
	modules?: TeamConfigImportModule[];
	shareToken?: string;
}
export interface TeamConfigShare {
	sourceTeam: { id: number; name: string };
	modules: TeamConfigImportModule[];
}
