import * as path from 'path';
import { scanContent, type SearchEnvironment } from './searchEngine.ts';
import type { SearchMatch, SearchOptions, SearchResultGroup } from './Contracts.ts';
import { searchPreview } from './searchPreview.ts';

export interface ContentSearchPage {
	totalKind: 'exact';
	matches: SearchMatch[];
	totalMatches: number;
	totalFiles: number;
}

/** A single rg traversal emits each file once, with its lines in order. Keep
 * only the first page by component-wise path order as workers finish. */
function firstPage(page: ContentSearchPage, limit: number, includeFile?: (filePath: string) => boolean,
	preview?: (matches: SearchMatch[]) => void) {
	const groups: { key: Buffer; matches: SearchMatch[] }[] = [];
	let current: typeof groups[number] | undefined;
	let file = '', allowed = false, retained = 0;
	const quota = (filePath: string, count: number) => {
		if (file !== filePath) {
			file = filePath;
			allowed = !includeFile || includeFile(filePath);
			current = undefined;
			if (!allowed) return 0;
			page.totalFiles++;
			// A directory named "a" precedes the sibling "a.txt" in rg --sort path.
			const key = Buffer.from(filePath.split(path.sep).join('\0'));
			if (retained < limit || (groups.length && key.compare(groups[groups.length - 1]!.key) < 0)) {
				current = { key, matches: [] };
				let at = groups.length;
				while (at && key.compare(groups[at - 1]!.key) < 0) at--;
				groups.splice(at, 0, current);
			}
		}
		if (allowed) page.totalMatches += count;
		return current ? limit - current.matches.length : 0;
	};
	const append = (group: SearchResultGroup) => {
		if (!current) return;
		for (const match of group.matches) {
			current.matches.push({ ...match, text: searchPreview(match.text, match.column) });
			retained++;
		}
		while (retained > limit) {
			const last = groups[groups.length - 1]!;
			const drop = Math.min(retained - limit, last.matches.length);
			last.matches.length -= drop;
			retained -= drop;
			if (!last.matches.length) {
				if (last === current) current = undefined;
				groups.pop();
			}
		}
		if (preview && retained) {
			preview(groups.flatMap(g => g.matches).slice(0, 20));
			preview = undefined;
		}
	};
	return { quota, append, finish() { page.matches = groups.flatMap(group => group.matches); } };
}

/** Count every occurrence, keeping only the requested page of bounded previews. */
export async function searchContentPage(root: string, options: SearchOptions, signal: AbortSignal,
	limit = 1000, offset = 0, includeFile?: (filePath: string) => boolean, environment: SearchEnvironment = {},
	preview?: (matches: SearchMatch[]) => void): Promise<ContentSearchPage> {
	const page: ContentSearchPage = { matches: [], totalMatches: 0, totalFiles: 0, totalKind: 'exact' };
	const parallel = offset ? undefined : firstPage(page, limit, includeFile, preview);
	const files = new Set<string>();
	await scanContent(root, options, signal, environment, {
		parallel,
		accept(match) {
			if (includeFile && !includeFile(match.filePath)) return;
			files.add(match.filePath);
			if (page.totalMatches++ >= offset && page.matches.length < limit) {
				page.matches.push({ ...match, text: searchPreview(match.text, match.column) });
			}
		},
	});
	if (files.size) page.totalFiles = files.size;
	return page;
}
