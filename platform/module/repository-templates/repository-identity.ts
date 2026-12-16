/**
 * Return the repository path used to compare Git remotes across transports.
 *
 * Examples below all identify the same repository:
 * - git@github.com:example-org/web-project.git
 * - ssh://git@github.com/example-org/web-project.git
 * - https://github.com/example-org/web-project
 */
export function repositoryPathIdentity(gitUrl: string): string | null {
	const value = gitUrl.trim();
	if (!value) return null;

	let repositoryPath: string;
	if (/^[a-z][a-z\d+.-]*:\/\//i.test(value)) {
		try {
			const parsed = new URL(value);
			if (parsed.protocol === 'file:') return null;
			repositoryPath = parsed.pathname;
		} catch {
			return null;
		}
	} else {
		const scpLike = value.match(/^(?:[^@/\s]+@)?[^:/\s]+:(.+)$/);
		if (!scpLike) return null;
		repositoryPath = scpLike[1];
	}

	const normalized = repositoryPath
		.replace(/^\/+|\/+$/g, '')
		.replace(/\.git$/i, '');
	return normalized || null;
}

/** Return the default task-relative checkout path for a Git remote. */
export function repositoryDefaultTargetPath(gitUrl: string): string | null {
	const identity = repositoryPathIdentity(gitUrl);
	if (!identity) return null;
	const name = identity.split('/').pop();
	return name ? `./${name}` : null;
}
