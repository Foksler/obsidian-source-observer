import * as path from 'path';
import { promises as fs } from 'fs';
import { FileScope } from './FileScope.ts';
import { streamRipgrep } from './rgRunner.ts';
import { activeExclusionPolicy, type ExclusionPolicy } from './fileExclusions.ts';

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function inventoryScope(root: string, includeWorktrees: boolean, worktreeRoots: string[], policy: ExclusionPolicy) {
	const scope = new FileScope(root, { showHidden: true, includeWorktrees, worktreeRoots, excludedFiles: policy });
	root = scope.root.display;
	const { worktrees } = scope;
	const registered = worktrees.length
		? new RegExp(`^(?:${worktrees.map(escapeRegExp).join('|')})(?:/|$)`)
		: null;
	const args = ['--threads', '4', '--files', '--hidden', '--no-ignore', '--null', ...scope.rgExclusions('filename')];
	const prefix = `${root.endsWith(path.sep) ? root.slice(0, -1) : root}${path.sep}`;
	const relativePath = (file: string): string | null => {
		let relative = path.isAbsolute(file)
			? file.startsWith(prefix) ? file.slice(prefix.length) : path.relative(root, file)
			: file.startsWith(`.${path.sep}`) ? file.slice(2) : file;
		if (path.sep !== '/') relative = relative.split(path.sep).join('/');
		if (relative.startsWith('../')) relative = path.relative(scope.root.canonical, file).split(path.sep).join('/');
		// ripgrep enforces the metadata/conventional globs; registered names may contain glob metacharacters.
		return !relative || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)
			|| (!includeWorktrees && registered?.test(relative) === true) ? null : relative;
	};
	return { root, args: [...args, '--', '.'], scope, relativePath };
}

async function walkInventory(scope: FileScope, signal: AbortSignal, visit: (relative: string) => boolean): Promise<boolean> {
	let directories = [''];
	while (directories.length) {
		const next: string[] = [];
		for (let offset = 0; offset < directories.length; offset += 32) {
			if (signal.aborted) throw new Error('Search cancelled');
			const batch = directories.slice(offset, offset + 32);
			const children = await Promise.all(batch.map(async (dir) => {
				try { return await fs.readdir(path.join(scope.root.display, dir), { withFileTypes: true }); }
				catch { return []; }
			}));
			for (let index = 0; index < batch.length; index++) {
				for (const child of children[index] ?? []) {
					if (signal.aborted) throw new Error('Search cancelled');
					const relative = batch[index] ? `${batch[index]}/${child.name}` : child.name;
					if (!scope.allows('filename', relative, child.isSymbolicLink())) continue;
					if (child.isDirectory()) next.push(relative);
					else if (child.isFile() && !visit(relative)) return true;
				}
			}
		}
		directories = next;
	}
	return false;
}

async function enumerate(inventory: ReturnType<typeof inventoryScope>, signal: AbortSignal, visit: (relative: string) => boolean) {
	let truncated = false;
	try {
		await streamRipgrep(inventory.args, signal, file => {
			const relative = inventory.relativePath(file);
			if (relative !== null && !visit(relative)) truncated = true;
			return !truncated;
		}, '\0', inventory.root);
		return truncated;
	} catch (error) {
		if (signal.aborted || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		return walkInventory(inventory.scope, signal, visit);
	}
}

export async function collectFilePaths(root: string, includeWorktrees: boolean, worktreeRoots: string[],
	signal: AbortSignal, limit: number, policy = activeExclusionPolicy()): Promise<{ paths: string[]; truncated: boolean }> {
	const inventory = inventoryScope(root, includeWorktrees, worktreeRoots, policy);
	const paths: string[] = [];
	const truncated = await enumerate(inventory, signal, relative => {
		if (paths.length >= limit) return false;
		paths.push(relative);
		return true;
	});
	return { paths, truncated };
}

/** Enumerate without an output-size cap or following symlinks; ignored source files are searchable. */
export async function inventoryFilePaths(root: string, includeWorktrees: boolean, worktreeRoots: string[], signal: AbortSignal,
	visit: (filePath: string, relativePath: string) => void, policy = activeExclusionPolicy()): Promise<void> {
	const inventory = inventoryScope(root, includeWorktrees, worktreeRoots, policy);
	await enumerate(inventory, signal, relative => {
		visit(path.join(inventory.root, relative), relative);
		return true;
	});
}
