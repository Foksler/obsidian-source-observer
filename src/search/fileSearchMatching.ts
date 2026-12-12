const BASENAME_STEM_EXACT = 10_000;
const MAX_MATCHED_PATH_LENGTH = 8_192;

function normalizePath(path: string): string[] {
	return path.slice(0, MAX_MATCHED_PATH_LENGTH).split(/[\\/]+/).filter(Boolean);
}

function queryTerms(query: string): string[] {
	return query
		.toLowerCase()
		.split(/[\s\\/]+/)
		.filter(Boolean);
}

function extensionless(name: string): string {
	const dot = name.lastIndexOf('.');
	return dot > 0 ? name.slice(0, dot) : name;
}

function isBoundary(source: string, index: number): boolean {
	if (index === 0) return true;
	const current = source.charCodeAt(index);
	const previous = source.charCodeAt(index - 1);
	const lower = previous >= 97 && previous <= 122;
	return !(lower || (previous >= 65 && previous <= 90) || (previous >= 48 && previous <= 57))
		|| (lower && current >= 65 && current <= 90);
}

function containsSubsequence(source: string, term: string): boolean {
	if (source.includes(term)) return true;
	let position = -1;
	for (let index = 0; index < term.length; index++) {
		position = source.indexOf(term[index]!, position + 1);
		if (position < 0) return false;
	}
	return true;
}

/** Returns a field match score; exact/substring filename matches outrank directory matches. */
function scoreField(source: string, foldedSource: string, term: string, field: 'stem' | 'name' | 'directory'): number {
	if (!source) return 0;
	const base = field === 'stem' ? 520 : field === 'name' ? 500 : 190;
	if (foldedSource === term) return base + 160;

	const index = foldedSource.indexOf(term);
	if (index >= 0) {
		const boundary = isBoundary(source, index) ? 100 : 0;
		const prefix = index === 0 ? 90 : 0;
		return base + 40 + boundary + prefix - Math.min(index, 80);
	}

	// Greedy subsequence matching handles terse camel-case searches such as DshbrdCtrlr.
	let first = -1;
	let previous = -1;
	let gaps = 0;
	let boundaryHits = 0;
	for (let termIndex = 0; termIndex < term.length; termIndex++) {
		const index = foldedSource.indexOf(term[termIndex]!, previous + 1);
		if (index < 0) return 0;
		if (first < 0) first = index;
		if (previous >= 0) gaps += index - previous - 1;
		if (isBoundary(source, index)) boundaryHits++;
		previous = index;
	}
	const density = Math.max(0, term.length * 3 - gaps);
	// Keep any meaningful filename subsequence above an exact directory-only hit.
	return (field === 'stem' ? 405 : field === 'name' ? 390 : 35)
		+ density + boundaryHits * 7 - Math.min(first, 30);
}

/** Precompiles a case-insensitive fuzzy matcher for indexed relative file paths. */
export function createFileMatcher(query: string): (relativePath: string, foldedPath?: string) => number | null {
	const terms = queryTerms(query);
	if (terms.length === 0) return () => null;
	const joinedQuery = terms.join('');

	return (relativePath: string, folded?: string): number | null => {
		const foldedPath = relativePath.length > MAX_MATCHED_PATH_LENGTH
			? relativePath.slice(0, MAX_MATCHED_PATH_LENGTH).toLowerCase()
			: folded ?? relativePath.toLowerCase();
		// Most indexed paths fail here. This scan is cheaper than splitting paths and
		// scoring each basename/directory field, and cannot reject a field match.
		for (const term of terms) {
			if (!containsSubsequence(foldedPath, term)) return null;
		}

		const segments = normalizePath(relativePath);
		const basename = segments[segments.length - 1];
		if (!basename) return null;
		const stem = extensionless(basename);
		const foldedName = basename.toLowerCase();
		const foldedStem = stem.toLowerCase();
		const directories = segments.slice(0, -1);

		let score = 0;
		for (const term of terms) {
			const basenameMatch = Math.max(
				scoreField(stem, foldedStem, term, 'stem'),
				scoreField(basename, foldedName, term, 'name'),
			);
			let directoryMatch = 0;
			// Directory scores cannot exceed 420; avoid rescoring them after a stronger filename hit.
			if (basenameMatch < 420) for (const directory of directories) {
				directoryMatch = Math.max(directoryMatch, scoreField(directory, directory.toLowerCase(), term, 'directory'));
			}
			const best = Math.max(basenameMatch, directoryMatch);
			if (best === 0) return null;
			score += best;
		}

		if (foldedStem === joinedQuery) score += BASENAME_STEM_EXACT;
		return score;
	};
}

/** Intern repeated names once. Each query scores a directory component only once,
 * even when a short term matches every file beneath it. */
export function indexFileNames(paths: string[]) {
	const names: string[] = [''];
	const ids = new Map<string, number>();
	const intern = (name: string) => {
		let id = ids.get(name);
		if (id === undefined) {
			id = names.length;
			ids.set(name, id);
			names.push(name);
		}
		return id;
	};
	const files = new Uint32Array(paths.length);
	const parents = new Uint32Array(paths.length);
	const directories: number[][] = [[]];
	let previous = '', parent = 0;
	for (let i = 0; i < paths.length; i++) {
		const relative = paths[i]!;
		// Unusual paths use the reference matcher, including its length and Unicode folding rules.
		if (relative.length > MAX_MATCHED_PATH_LENGTH || relative.includes('\\') || relative.includes('Σ')) continue;
		const slash = relative.lastIndexOf('/');
		files[i] = intern(relative.slice(slash + 1));
		const directory = relative.slice(0, slash + 1);
		if (directory !== previous) {
			previous = directory;
			parent = directories.length;
			directories.push(directory.split('/').filter(Boolean).map(intern));
		}
		parents[i] = parent;
	}
	const folded = names.map(name => name.toLowerCase());
	const stems = names.map(extensionless);
	const foldedStems = stems.map(name => name.toLowerCase());
	return { files, parents, names, folded, stems, foldedStems, directories };
}

export function indexedMatcher(index: ReturnType<typeof indexFileNames>, query: string) {
	const terms = queryTerms(query);
	const fallback = createFileMatcher(query);
	// Bound scratch space for pasted queries. Context-sensitive case folding and
	// paths outside the compact index keep the reference matcher's exact semantics.
	if (!terms.length || terms.length > 4) return (_i: number, path: string, folded: string) => fallback(path, folded);
	const scorers = terms.map(term => fieldScores(index, term));
	const joined = terms.join('');
	return (i: number, path: string, foldedPath: string): number | null => {
		const id = index.files[i]!;
		if (!id) return fallback(path, foldedPath);
		let total = 0;
		for (const score of scorers) {
			const best = score(i, id);
			if (!best) return null;
			total += best;
		}
		return total + (index.foldedStems[id] === joined ? BASENAME_STEM_EXACT : 0);
	};
}

function fieldScores(index: ReturnType<typeof indexFileNames>, term: string) {
	const { parents, names, folded, stems, foldedStems, directories } = index;
	const fileScores = new Int32Array(names.length);
	const componentScores = new Int32Array(names.length);
	const directoryScores = new Int32Array(directories.length);
	// Store score + 1 so zero means unvisited.
	return (i: number, id: number): number => {
		let score = fileScores[id]! - 1;
		if (score < 0) {
			score = Math.max(scoreField(stems[id]!, foldedStems[id]!, term, 'stem'),
				scoreField(names[id]!, folded[id]!, term, 'name'));
			fileScores[id] = score + 1;
		}
		if (score >= 420) return score;
		const parent = parents[i]!;
		let best = directoryScores[parent]! - 1;
		if (best < 0) {
			best = 0;
			for (const part of directories[parent]!) {
				if (!componentScores[part]) componentScores[part] = scoreField(names[part]!, folded[part]!, term, 'directory') + 1;
				best = Math.max(best, componentScores[part] - 1);
			}
			directoryScores[parent] = best + 1;
		}
		return Math.max(score, best);
	};
}
