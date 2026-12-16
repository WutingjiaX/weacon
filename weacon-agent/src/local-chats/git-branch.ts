import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export function reportableBranch(name: string): string {
  if (name.length <= 255) return name;
  const suffix = createHash('sha256').update(name).digest('hex').slice(0, 16);
  return `${name.slice(0, 220).replace(/[\uD800-\uDBFF]$/u, '')}…${suffix}`;
}

export async function gitBranch(cwd: string): Promise<{ branchKind: string; branchName: string; branchKey?: string; repoRoot?: string }> {
  const git = async (...args: string[]) => (await exec('git', ['-C', cwd, ...args], {
    timeout: 2000, maxBuffer: 64 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  })).stdout.trim();
  try {
    const repoRoot = await git('rev-parse', '--show-toplevel');
    try { return { branchKind: 'branch', branchName: reportableBranch(await git('symbolic-ref', '--quiet', '--short', 'HEAD')), repoRoot }; }
    catch {
      const commit = await git('rev-parse', '--verify', 'HEAD');
      return { branchKind: 'detached', branchName: `detached@${commit.slice(0, 12)}`, branchKey: commit, repoRoot };
    }
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? '';
    return { branchKind: /not a git repository/i.test(stderr) ? 'non_git' : 'unknown', branchName: 'default' };
  }
}
