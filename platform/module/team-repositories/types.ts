export interface RepositoryScriptAssociation {
  scriptId: number;
  id: string;
  name: string;
  description?: string;
  entry: string;
  cwd: string;
  args: string[];
  env: Record<string, string>;
  restart: 'never';
  stopTimeoutSeconds: number;
}

export interface RepositoryAutomationStep {
  id: string;
  name: string;
  scriptId: number;
  cwd: string;
  blocking: boolean;
  timeoutSeconds: number;
}

export interface RepositoryAutomationAssociation {
  id: string;
  trigger: 'task.after_worktree_created';
  steps: RepositoryAutomationStep[];
}

export interface RepositoryScriptConfig {
  version: 1;
  scripts: RepositoryScriptAssociation[];
}

export interface RepositoryAutomationConfig {
  version: 1;
  automations: RepositoryAutomationAssociation[];
}

export interface TeamRepository {
  id: number;
  team_id: number;
  git_path: string;
  script_config: RepositoryScriptConfig;
  automation_config: RepositoryAutomationConfig;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface TeamRepositoryInput {
  gitPath: string;
}

export interface TeamRepositoryConfigInput {
  scriptConfig: RepositoryScriptConfig;
  automationConfig: RepositoryAutomationConfig;
}
