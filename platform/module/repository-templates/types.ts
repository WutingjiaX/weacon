export const REPOSITORY_TEMPLATE_REPO_LIMIT = 50;

export interface RepositoryTemplateRepo {
  gitUrl: string;
  branch: string;
  targetPath: string;
}

export interface ResolvedRepositoryTemplateRepo extends RepositoryTemplateRepo {
  name: string;
}

export interface RepositoryTemplate {
  id: number;
  team_id: number;
  created_by: string;
  name: string;
  description: string | null;
  repo_config: RepositoryTemplateRepo[];
  created_at: string;
  updated_at: string;
}

export interface RepositoryTemplateInput {
  name: string;
  description?: string;
}

export interface RepositoryTemplateRepoInput {
  repos: RepositoryTemplateRepo[];
}
