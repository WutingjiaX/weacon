export function resolveClaudeAskUserToolResult(content) {
	if (content?.is_error === true) return { status: 'stale', answers: undefined };
	let answers;
	if (typeof content?.content === 'string') {
		const text = content.content.trim();
		if (/permission request failed|stream closed|aborterror|cancelled|canceled|timed?\s*out/i.test(text)) {
			return { status: 'stale', answers: undefined };
		}
		try {
			const parsed = JSON.parse(text);
			if (parsed?.answers && typeof parsed.answers === 'object' && !Array.isArray(parsed.answers)) {
				const entries = Object.entries(parsed.answers).filter(([, value]) => (
					typeof value === 'string' ? value.trim() : Array.isArray(value) && value.some((item) => typeof item === 'string' && item.trim())
				));
				if (entries.length > 0) answers = Object.fromEntries(entries);
				else return { status: 'stale', answers: undefined };
			}
		} catch {
			// Older Claude versions may persist a successful display string only.
		}
	}
	return { status: 'answered', ...(answers ? { answers } : {}) };
}
