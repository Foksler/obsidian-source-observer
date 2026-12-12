import { activeExclusionPolicy } from '../files/index.ts';
import * as path from 'path';
import { promises as fs } from 'fs';
import { streamRipgrep } from '../files/index.ts';
import { getRegisteredWorktrees, makeRgArgs, searchContentFallback, type SearchMatch, type SearchOptions, type SearchEnvironment } from './searchEngine.ts';
import { createRgParser } from './rgParser.ts';
import { searchPreview } from './searchPreview.ts';

export interface ContentSearchPage {
 totalKind: 'exact';
	matches: SearchMatch[];
	totalMatches: number;
	totalFiles: number;
}

/** A single rg traversal emits each file once, with its lines in order. Keep
 * only the first page by component-wise path order as workers finish. */
async function parallelPage(root: string, args: string[], signal: AbortSignal, limit: number,
	includeFile?: (filePath: string) => boolean, preview?: (matches: SearchMatch[]) => void): Promise<ContentSearchPage> {
	const parse = createRgParser(root);
	const groups: { key: Buffer; matches: SearchMatch[] }[] = [];
	let current: typeof groups[number] | undefined;
	let file = '', allowed = false, totalFiles = 0, totalMatches = 0, retained = 0;
	const quota = (filePath: string, count: number) => {
		if (file !== filePath) {
			file = filePath;
			allowed = !includeFile || includeFile(filePath);
			current = undefined;
			if (!allowed) return 0;
			totalFiles++;
			// A directory named "a" precedes the sibling "a.txt" in rg --sort path.
			const key = Buffer.from(filePath.split(path.sep).join('\0'));
			if (retained < limit || (groups.length && key.compare(groups[groups.length - 1]!.key) < 0)) {
				current = { key, matches: [] };
				let at = groups.length;
				while (at && key.compare(groups[at - 1]!.key) < 0) at--;
				groups.splice(at, 0, current);
			}
		}
		if (allowed) totalMatches += count;
		return current ? limit - current.matches.length : 0;
	};
	await streamRipgrep(['--threads', '4', ...args], signal, line => {
		const group = parse(line, quota);
		if (!group?.matches.length || !current) return;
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
	}, '\n', root);
	return { totalKind: 'exact', matches: groups.flatMap(group => group.matches), totalMatches, totalFiles };
}

/** Count every occurrence, keeping only the requested page of bounded previews. */
export async function searchContentPage(root: string, options: SearchOptions, signal: AbortSignal,
	limit = 1000, offset = 0, includeFile?: (filePath: string) => boolean, environment: SearchEnvironment = {},
	preview?: (matches: SearchMatch[]) => void): Promise<ContentSearchPage> {
	options = { ...options };
 const policy = environment.policy ?? activeExclusionPolicy();
	const page: ContentSearchPage = { matches: [], totalMatches: 0, totalFiles: 0, totalKind: 'exact' };
	if (!options.query) return page;
	await fs.access(root);
	const worktrees = environment.worktreeRoots ? [...environment.worktreeRoots] : await getRegisteredWorktrees(root, options.includeWorktrees);
	const seen = new Set<string>();
	const files = new Set<string>();
	const accept = (match: SearchMatch) => {
		if (includeFile && !includeFile(match.filePath)) return;
		if (!options.includeWorktrees && worktrees.some((tree) => match.filePath === tree || match.filePath.startsWith(`${tree}${path.sep}`))) return;
		// Both scans resolve into the selected root and never follow nested symlinks.
		const file = match.filePath;
		const key = `${file}:${match.line}:${match.column}`;
		if (seen.has(key)) return;
		seen.add(key);
		files.add(file);
		const index = page.totalMatches++;
		if (index >= offset && page.matches.length < limit) page.matches.push({ ...match, text: searchPreview(match.text, match.column) });
	};
	const parse = createRgParser(root);
	const consume = (line: string) => {
		const group = parse(line);
		if (group) for (const match of group.matches) accept(match);
	};
	try {
		const args = makeRgArgs(root, options, worktrees, false, [root], policy);
		// Explicit worktrees need two overlapping scans and deduplication. Deep offsets
		// retain the serial path so memory always scales with page size.
		if (!options.includeWorktrees && !offset && path.sep === '/') {
			return await parallelPage(root, args, signal, limit, includeFile, preview);
		}
		await streamRipgrep(['--sort', 'path', ...args], signal, consume, '\n', root);
		if (options.includeWorktrees) {
			const visible = options.showHidden === false
				? worktrees.filter((tree) => !path.relative(root, tree).split(path.sep).some((part) => part.startsWith('.')))
				: worktrees;
			if (visible.length) await streamRipgrep(['--sort', 'path', ...makeRgArgs(root, options, [], true, visible, policy)], signal, consume, '\n', root);
		}
	} catch (error) {
		if (signal.aborted || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		const groups = await searchContentFallback(root, { ...options, limit: Number.MAX_SAFE_INTEGER }, signal, { worktreeRoots: worktrees, policy });
		for (const group of groups) for (const match of group.matches) accept(match);
	}
	page.totalFiles = files.size;
	return page;
}
