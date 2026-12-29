import { realpathSync, statSync } from 'fs';
import * as path from 'path';
import { containsFile, FileScope } from '../files/index.ts';
import { normalizeFolderWorkspace } from '../workspace/index.ts';
import type { CodeDockSettings } from './Settings.ts';

export interface SourceTarget {
	rootPath: string;
	filePath: string;
	line: number;
	column: number;
}

function coordinate(value: string | undefined) {
	if (value === undefined) return 1;
	if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) return null;
	const number = Number(value);
	return Number.isSafeInteger(number) ? number : null;
}

// Folder tabs are canonicalized when opened. Refuse redirected tabs and symlink aliases.
export function verifySourceTarget({ rootPath, filePath }: Pick<SourceTarget, 'rootPath' | 'filePath'>): boolean {
	try {
		return path.isAbsolute(rootPath) && containsFile(rootPath, filePath)
			&& realpathSync.native(rootPath).normalize() === rootPath.normalize()
			&& realpathSync.native(filePath).normalize() === filePath.normalize()
			&& statSync(filePath).isFile();
	} catch { return false; }
}

/** The second action keeps links written before the plugin was renamed working. */
export const SOURCE_LINK_ACTIONS = ['code-dock', 'source-observer'];

/** Obsidian already decoded the URI. Never reinterpret percent escapes as path separators. */
export function resolveSourceLink(params: Readonly<Record<string, string>>, vault: string,
	settings: CodeDockSettings): SourceTarget | null {
	// Desktop may consume the vault parameter when routing the URI to this window.
	if (!SOURCE_LINK_ACTIONS.includes(params.action ?? '') || !vault || (params.vault !== undefined && params.vault !== vault)
		|| Object.keys(params).some(key => !['action', 'vault', 'file', 'line', 'column'].includes(key))) return null;
	const { file } = params;
	const line = coordinate(params.line), column = coordinate(params.column);
	if (!line || !column || typeof file !== 'string' || /[\\:]/.test(file)
		|| Array.from(file).some(char => char.charCodeAt(0) < 32)) return null;
	const parts = file.split('/');
	if (parts.length < 2 || parts.some(part => !part || part === '.' || part === '..')) return null;

	const roots = settings.openedFolderPaths ?? [settings.lastOpenedPath];
	if (!Array.isArray(roots)) return null;
	const { paths } = normalizeFolderWorkspace(roots.filter(root => typeof root === 'string' && path.isAbsolute(root)), '');
	const named = paths.filter(root => path.basename(root).normalize() === parts[0]!.normalize());
	if (named.length > 1) return null;
	// A named folder takes precedence over the same project inside a larger workspace.
	const relative = named.length ? parts.slice(1).join('/') : file;
	let match: SourceTarget | null = null;
	for (const rootPath of named.length ? named : paths) {
		const scope = new FileScope(rootPath, {
			showHidden: settings.showHidden, includeWorktrees: settings.includeWorktrees,
			excludedFiles: settings.excludedFiles, worktreeRoots: [],
		});
		if (!scope.allows('filename', relative)) continue;
		const filePath = path.join(rootPath, relative);
		if (!verifySourceTarget({ rootPath, filePath })) continue;
		if (match) return null;
		match = { rootPath, filePath, line, column };
	}
	return match;
}
