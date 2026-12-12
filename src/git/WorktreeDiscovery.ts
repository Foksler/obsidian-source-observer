import { execFile } from 'child_process';
import { promisify } from 'util';
import { promises as fsp } from 'fs';
import * as path from 'path';
import { FILE_POLICY_PROFILES, pathIdentity } from '../files/index.ts';
const execFileAsync = promisify(execFile);
const canonicalPath = (target: string) => pathIdentity(target).canonical;
function isWithin(parent: string, candidate: string) { const relative = path.relative(parent, candidate); return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)); }

/** Tree expansion only needs to check immediate children. Never follow a .git symlink. */
export async function isLinkedWorktree(directory: string, knownFile = false): Promise<boolean> {
	const marker = path.join(directory, '.git');
	try {
		if (!knownFile && !(await fsp.lstat(marker)).isFile()) return false;
		const contents = await fsp.readFile(marker, 'utf8');
		return /^gitdir:\s*(?:.*[\\/])?\.git[\\/]worktrees[\\/][^\\/\r\n]+\s*$/i.test(contents);
	} catch { return false; }
}

const skipDirs = new Set(FILE_POLICY_PROFILES.filename.excludedDirectories);
async function findNestedWorktrees(root: string, includeConventional: boolean, stale: () => boolean) {
	const found: string[] = [];
	let level = [root];
	while (level.length) {
		const next: string[] = [];
		for (let i = 0; i < level.length; i += 32) {
			if (stale()) return [];
			await Promise.all(level.slice(i, i + 32).map(async dir => {
				let entries;
				try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
				if (dir !== root && entries.some(e => e.name === '.git' && e.isFile()) && await isLinkedWorktree(dir, true)) {
					found.push(dir);
					return;
				}
				for (const entry of entries) {
					if (!entry.isDirectory() || skipDirs.has(entry.name)) continue;
					if (!includeConventional && (entry.name === 'worktrees' || entry.name === '.worktrees')) continue;
					next.push(path.join(dir, entry.name));
				}
			}));
		}
		level = next;
	}
	return found;
}

/** One in-flight walk per canonical folder and scope, shared by warm-up, watchers and queries. */
export class WorktreeDiscovery {
	private cache = new Map<string, { expiresAt: number; roots: string[] }>();
	private pending = new Map<string, Promise<string[]>>();
	private generation = 0;
	private scans = 0;
	private stopped = false;

	clear() { this.generation++; this.cache.clear(); this.pending.clear(); }
	async roots(root: string, includeConventional = false, refreshAheadMs = 0): Promise<string[]> {
		if (this.stopped) return [];
		const canonical = canonicalPath(root);
		const key = JSON.stringify([canonical, includeConventional]);
		const cached = this.cache.get(key);
		if (cached && cached.expiresAt > Date.now() + refreshAheadMs) return cached.roots;
		const current = this.pending.get(key);
		if (current) return current;

		const generation = this.generation;
		const stale = () => generation !== this.generation;
		this.scans++;
		const scan = Promise.all([
			registeredRoots(canonical, includeConventional),
			findNestedWorktrees(canonical, includeConventional, stale),
		]).then(([registered, nested]) => {
			if (stale()) return this.roots(root, includeConventional);
			const roots = [...new Set([...registered, ...nested])].sort();
			this.cache.set(key, { expiresAt: Date.now() + 15_000, roots });
			while (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value!);
			return roots;
		}).finally(() => {
			this.scans--;
			if (!stale()) this.pending.delete(key);
		});
		this.pending.set(key, scan);
		return scan;
	}
	diagnostics() { return { roots: this.cache.size, activeScans: this.scans, disposed: this.stopped }; }
	dispose() { this.stopped = true; this.clear(); }
}

async function registeredRoots(root: string, includeConventional: boolean): Promise<string[]> {
	try {
		const { stdout } = await execFileAsync('git', ['--no-optional-locks', '-C', root, 'worktree', 'list', '--porcelain', '-z'], {
			encoding: 'utf8', timeout: 1500, maxBuffer: 1024 * 1024,
		});
		const roots: string[] = [];
		for (const line of stdout.split('\0')) {
			if (!line.startsWith('worktree ')) continue;
			const tree = line.slice('worktree '.length);
			if (tree === root || !isWithin(root, tree)) continue;
			if (!includeConventional && path.relative(root, tree).split(path.sep).some(name => name === 'worktrees' || name === '.worktrees')) continue;
			roots.push(tree);
		}
		return roots;
	} catch { return []; } // The selected folder may be a non-Git container.
}

const defaultDiscovery = new WorktreeDiscovery();
export const getRegisteredWorktrees = (root: string, includeConventional = false) => defaultDiscovery.roots(root, includeConventional);
export const clearWorktreeCaches = () => defaultDiscovery.clear();

// Language-root discovery intentionally has different coverage and limits from filename/tree topology.
const EXCLUDED_DIRECTORY_NAMES = new Set<string>(FILE_POLICY_PROFILES.languageRoots.excludedDirectories);
const MAX_DIRECTORIES = 5000, MAX_DEPTH = 8;
export async function findLanguageWorktrees(root: string): Promise<string[]> {
	const found = new Set(await registeredRoots(canonicalPath(root), false));

	// A vault/project parent may not itself be a Git repository. Walk only
	// repository metadata markers to find nested linked worktrees in that case.
	let visited = 0;
	const inspect = async (directory: string, depth: number): Promise<void> => {
		if (visited >= MAX_DIRECTORIES || depth > MAX_DEPTH) return;
		visited++;
		let entries;
		try { entries = await fsp.readdir(directory, { withFileTypes: true }); } catch { return; }
		if (depth && entries.some(e => e.name === '.git' && e.isFile()) && await isLinkedWorktree(directory, true)) {
			found.add(canonicalPath(directory));
			return;
		}
		for (const entry of entries) {
			if (entry.name === 'worktrees' || entry.name === '.worktrees') continue;
			const entryPath = path.join(directory, entry.name);
			if (!entry.isDirectory() || entry.isSymbolicLink() || EXCLUDED_DIRECTORY_NAMES.has(entry.name)) continue;
			await inspect(entryPath, depth + 1);
			if (visited >= MAX_DIRECTORIES) break;
		}
	};
	await inspect(path.resolve(root), 0);
	return [...found];
}
