import { GitQueryService } from './git-query-service.js';

const queries = new GitQueryService();

export function taskGit(payload: Record<string, unknown>) {
  return queries.run(payload);
}

export function shutdownGitQueries(): void {
  queries.close();
}
