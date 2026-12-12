import { promises as fsp } from 'fs';
import * as path from 'path';
import { type FileScope, globToRegExp, splitGlobs } from '../files/index.ts';
import type { SearchMatch, SearchOptions } from './Contracts.ts';

const MAX_FALLBACK_FILE_BYTES = 5 * 1024 * 1024;

interface IgnoreRule { base: string; pattern: RegExp; negated: boolean; }

async function readIgnoreRules(dir: string, root: string, inherited: IgnoreRule[]): Promise<IgnoreRule[]> {
	const base = path.relative(root, dir).split(path.sep).join('/');
	const rules = [...inherited];
	for (const name of ['.gitignore', '.ignore', '.cursorignore']) {
		let lines: string[];
		try { lines = (await fsp.readFile(path.join(dir, name), 'utf8')).split(/\r?\n/); } catch { continue; }
		for (let pattern of lines) {
			pattern = pattern.trim();
			if (!pattern || pattern.startsWith('#')) continue;
			const negated = pattern.startsWith('!');
			if (negated) pattern = pattern.slice(1);
			pattern = pattern.replace(/^\//, '').replace(/\/$/, '');
			const globPattern = globToRegExp(pattern).source.slice(1, -1);
			const source = pattern.includes('/')
				? `^${globPattern}(?:/.*)?$`
				: `(?:^|/)${globPattern}(?:/.*)?$`;
			rules.push({ base, pattern: new RegExp(source), negated });
		}
	}
	return rules;
}

function isIgnoredPath(relative: string, rules: IgnoreRule[]): boolean {
	let ignored = false;
	for (const rule of rules) {
		const local = rule.base
			? relative.startsWith(`${rule.base}/`) ? relative.slice(rule.base.length + 1) : null
			: relative;
		if (local !== null && rule.pattern.test(local)) ignored = !rule.negated;
	}
	return ignored;
}

// JS offsets already use CodeMirror's UTF-16 columns. matchAll advances empty matches.
function linePattern(options: SearchOptions) {
	const pattern = options.regex ? options.query : options.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return new RegExp(pattern, options.caseSensitive ? 'g' : 'gi');
}

export async function scanFiles(root: string, options: SearchOptions, signal: AbortSignal,
	scope: FileScope, accept: (match: SearchMatch) => boolean | void) {
	const query = linePattern(options);
	const word = /[\p{L}\p{N}_]/u;
	let stopped = false;
	const includes = splitGlobs(options.includeGlob).map((glob) => globToRegExp(glob));
	const excludes = splitGlobs(options.excludeGlob).map((glob) => globToRegExp(glob));
	const walk = async (dir: string, inheritedRules: IgnoreRule[] = []): Promise<void> => {
		if (stopped || signal.aborted) return;
		const rules = await readIgnoreRules(dir, root, inheritedRules);
		let entries;
		try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
		for (const entry of entries) {
			if (stopped || signal.aborted) return;
			const fullPath = path.join(dir, entry.name);
			const relative = path.relative(root, fullPath).split(path.sep).join('/');
			if (!scope.allows('content', relative, entry.isSymbolicLink())) continue;
			const directory = entry.isDirectory();
			const leadsToTree = directory && scope.includesWorktrees && scope.worktrees.some(tree => tree === relative || tree.startsWith(relative + '/'));
			if (!leadsToTree && isIgnoredPath(relative, rules)) continue;
			if (directory) {
				await walk(fullPath, scope.worktrees.includes(relative) ? [] : rules);
				continue;
			}
			if (!entry.isFile() || (includes.length && !includes.some((glob) => glob.test(relative))) || excludes.some((glob) => glob.test(relative))) continue;
			let content: string;
			try {
				const stat = await fsp.stat(fullPath);
				if (stat.size > MAX_FALLBACK_FILE_BYTES) continue;
				const buffer = await fsp.readFile(fullPath);
				if (buffer.includes(0)) continue;
				content = buffer.toString('utf8');
			} catch { continue; }
			for (const [index, text] of content.split(/\r?\n/).entries()) {
				for (const match of text.matchAll(query)) {
					const column = match.index;
					if (options.wholeWord && (word.test(text[column - 1] ?? '') || word.test(text[column + match[0].length] ?? ''))) continue;
					if (accept({ filePath: fullPath, line: index + 1, column: column + 1, text }) === false) {
						stopped = true;
						return;
					}
				}
			}
		}
	};
	await walk(root);
	if (signal.aborted) throw new Error('Search cancelled');
}
