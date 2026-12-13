import * as path from 'path';
import { promises as fs } from 'fs';
import {
	activeExclusionPolicy, FileScope, splitGlobs, streamRipgrep, type ExclusionPolicy,
} from '../files/index.ts';
import { getRegisteredWorktrees } from '../git/index.ts';
import type { SearchMatch, SearchOptions, SearchResultGroup, SearchResultSet } from './Contracts.ts';
import { scanFiles } from './fallbackSearch.ts';
import { createRgParser } from './rgParser.ts';

export { getRegisteredWorktrees };
export type { SearchMatch, SearchOptions } from './Contracts.ts';

function makeRgArgs(scope: FileScope, options: SearchOptions, extra?: string[]): string[] {
	const args = ['--json', '--line-number', '--column', '--no-heading', '--color', 'never'];
	if (options.showHidden !== false) args.push('--hidden');
	if (extra) args.push('--no-ignore-parent');
	if (!options.caseSensitive) args.push('--ignore-case');
	if (options.wholeWord) args.push('--word-regexp');
	// Positive globs override ripgrep's hidden-file and exclusion rules unless
	// the mandatory exclusions follow them.
	for (const glob of splitGlobs(options.includeGlob)) args.push('--glob', glob);
	args.push(...scope.rgExclusions('content'));
	for (const glob of splitGlobs(options.excludeGlob)) args.push('--glob', `!${glob}`);
	if (options.regex) args.push('--regexp', options.query);
	else args.push('--fixed-strings', '--regexp', options.query);
	// Run from root so path globs are relative to the selected folder, including
	// the additional worktree scans. The host app's working directory is unrelated.
	args.push('--', ...(extra ?? ['.']));
	return args;
}

export interface SearchEnvironment {
	worktreeRoots?: readonly string[];
	policy?: ExclusionPolicy;
}

interface Collector {
	/** Bound decoding on a single line when no overlapping scan needs deduplication. */
	remaining?: () => number;
	accept: (match: SearchMatch) => boolean | void;
	/** Optional single-traversal fast path. Counts before decoding long UTF-8 lines. */
	parallel?: {
		quota: (file: string, count: number) => number;
		finish(): void;
		append(group: SearchResultGroup): void;
	};
}

/** One owner for root resolution, process lifetime, overlapping traversals and fallback. */
export async function scanContent(root: string, options: SearchOptions, signal: AbortSignal,
	environment: SearchEnvironment, collector: Collector, fallbackOnly = false) {
	if (!options.query) return;
	options = { ...options };
	const policy = environment.policy ?? activeExclusionPolicy();
	await fs.access(root);
	const trees = environment.worktreeRoots ?? await getRegisteredWorktrees(root, options.includeWorktrees);
	const scope = new FileScope(root, {
		showHidden: options.showHidden !== false, includeWorktrees: !!options.includeWorktrees,
		excludedFiles: policy, worktreeRoots: trees,
	});
	const fallback = () => scanFiles(root, options, signal, scope, collector.accept);
	if (fallbackOnly) return fallback();

	const args = makeRgArgs(scope, options);
	const parse = createRgParser(root, scope.root.canonical);
	try {
		const fast = collector.parallel;
		if (fast && !options.includeWorktrees && path.sep === '/') {
			await streamRipgrep(['--threads', '4', ...args], signal, line => {
				const group = parse(line, fast.quota);
				if (group?.matches.length) fast.append(group);
			}, '\n', root);
			return fast.finish();
		}

		// A second scan is only needed for trees hidden by a parent ignore file.
		const extra = scope.includesWorktrees ? scope.worktrees.filter(tree => scope.allows('content', tree)) : [];
		const seen = extra.length ? new Set<string>() : null;
		let stopped = false;
		const consume = (line: string): boolean | void => {
			const group = parse(line, seen ? undefined : collector.remaining?.());
			if (!group) return;
			for (const match of group.matches) {
				if (seen) {
					const key = match.filePath + ':' + match.line + ':' + match.column;
					if (seen.has(key)) continue;
					seen.add(key);
				}
				if (collector.accept(match) === false) { stopped = true; return false; }
			}
		};
		await streamRipgrep(['--sort', 'path', ...args], signal, consume, '\n', root);
		if (!stopped && extra.length) {
			const local = makeRgArgs(scope, options, extra);
			await streamRipgrep(['--sort', 'path', ...local], signal, consume, '\n', root);
		}
	} catch (error) {
		if (signal.aborted || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		await fallback();
	}
}

async function grouped(root: string, options: SearchOptions, signal: AbortSignal, environment: SearchEnvironment, fallback: boolean): Promise<SearchResultSet> {
	const groups = new Map<string, SearchResultGroup>();
	const limit = options.limit ?? 1000;
	let count = 0;
	await scanContent(root, options, signal, environment, {
		remaining: () => limit + 1 - count,
		accept(match): boolean | void {
			if (++count > limit) return false;
			const filePath = match.filePath;
			const group = groups.get(filePath) ?? { filePath, matches: [] };
			group.matches.push(match);
			groups.set(filePath, group);
		},
	}, fallback);
	const truncated = count > limit;
	return Object.assign([...groups.values()], { truncated, totalKind: truncated ? 'unknown' as const : 'exact' as const });
}

export function searchContent(root: string, options: SearchOptions, signal: AbortSignal, environment: SearchEnvironment = {}) {
	return grouped(root, options, signal, environment, false);
}

export function searchContentFallback(root: string, options: SearchOptions, signal: AbortSignal, environment: SearchEnvironment = {}) {
	return grouped(root, options, signal, environment, true);
}
