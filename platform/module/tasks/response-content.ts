export const MAX_RESPONSE_IMAGES = 4;

const IMAGE_EXTENSION = /\.(?:png|jpe?g|gif|webp)$/i;
const MARKDOWN_IMAGE = /!\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+["'][^"']*["'])?\)/g;
// A path may follow prose punctuation in any language. Excluding word and path
// characters is safer and more complete than maintaining a punctuation list.
const PATH_LEFT_BOUNDARY = String.raw`(?:^|[^\p{L}\p{N}_/\\])`;
const QUOTED_PATH = new RegExp(
	String.raw`${PATH_LEFT_BOUNDARY}(["'\x60])((?:\/[^"'\x60\r\n]+|[A-Za-z]:\\[^"'\x60\r\n]+))\1`,
	'gmu',
);
const BARE_PATH = new RegExp(
	String.raw`${PATH_LEFT_BOUNDARY}((?:\/(?:[^\s)\]}>，。；：！？、]|\\ )+|[A-Za-z]:\\[^\s)\]}>，。；：！？、]+)\.(?:png|jpe?g|gif|webp))(?=$|[\s)\]}>.,;:!?，。；：！？、])`,
	'gimu',
);
const RELATIVE_IMAGE_PATH = /(?:^|[^\p{L}\p{N}_/\\])((?:\.\/)?(?:[\p{L}\p{N}_.-]+\/)*[\p{L}\p{N}_.-]+\.(?:png|jpe?g|gif|webp))(?=$|[\s)'"`\]}>.,;:!?，。；：！？、])/gimu;

function normalizeCandidate(value: string): string | null {
	const candidate = value.replaceAll('\\ ', ' ').trim();
	if (candidate.startsWith('//')) return null;
	const absolute = candidate.startsWith('/') || /^[A-Za-z]:\\/.test(candidate);
	return absolute && IMAGE_EXTENSION.test(candidate) ? candidate : null;
}

function isUriPathFragment(response: string, value: string, index: number): boolean {
	return value.startsWith('/') && /[A-Za-z][A-Za-z\d+.-]*:$/.test(response.slice(0, index));
}

interface ImagePathMatch {
	path: string;
	index: number;
	end: number;
}

function absoluteImageMatches(response: string): ImagePathMatch[] {
	const matches: ImagePathMatch[] = [];
	const add = (value: string | undefined, index: number) => {
		if (!value) return;
		const normalized = normalizeCandidate(value);
		const valueIndex = response.indexOf(value, index);
		if (normalized && valueIndex >= 0) matches.push({ path: normalized, index: valueIndex, end: valueIndex + value.length });
	};
	for (const match of response.matchAll(MARKDOWN_IMAGE)) add(match[1] ?? match[2], match.index);
	for (const match of response.matchAll(QUOTED_PATH)) add(match[2], match.index);
	for (const match of response.matchAll(BARE_PATH)) {
		const value = match[1];
		const index = match.index + match[0].indexOf(value);
		if (!isUriPathFragment(response, value, index)) add(value, index);
	}
	return matches.sort((left, right) => left.index - right.index);
}

export function extractAbsoluteImagePaths(response: string): string[] {
	const paths: string[] = [];
	for (const match of absoluteImageMatches(response)) {
		if (!paths.includes(match.path)) paths.push(match.path);
		if (paths.length >= MAX_RESPONSE_IMAGES) break;
	}
	return paths;
}

/** Extract local image references, including paths relative to the chat cwd. */
export function extractImagePaths(response: string): string[] {
	const absoluteMatches = absoluteImageMatches(response);
	const matches: ImagePathMatch[] = [...absoluteMatches];
	const addRelative = (value: string | undefined, index: number) => {
		if (!value) return;
		const candidate = value.replaceAll('\\ ', ' ').trim();
		if (!candidate || pathLooksRemote(candidate) || candidate.startsWith('/') || /^[A-Za-z]:\\/.test(candidate)) return;
		const candidateIndex = response.indexOf(value, index);
		const candidateEnd = candidateIndex + value.length;
		if (absoluteMatches.some((match) => candidateIndex >= match.index && candidateEnd <= match.end)) return;
		const linePrefix = response.slice(response.lastIndexOf('\n', candidateIndex) + 1, candidateIndex);
		if (/[A-Za-z][A-Za-z\d+.-]*:\/\/\S*$/.test(linePrefix)) return;
		if (IMAGE_EXTENSION.test(candidate)) matches.push({ path: candidate, index: candidateIndex, end: candidateEnd });
	};
	for (const match of response.matchAll(MARKDOWN_IMAGE)) addRelative(match[1] ?? match[2], match.index);
	for (const match of response.matchAll(RELATIVE_IMAGE_PATH)) addRelative(match[1], match.index);
	const paths: string[] = [];
	for (const match of matches.sort((left, right) => left.index - right.index)) {
		if (!paths.includes(match.path)) paths.push(match.path);
		if (paths.length >= MAX_RESPONSE_IMAGES) break;
	}
	return paths.slice(0, MAX_RESPONSE_IMAGES);
}

function pathLooksRemote(value: string): boolean {
	return value.startsWith('//') || /^[A-Za-z][A-Za-z\d+.-]*:/.test(value);
}
