import type { RepositoryReader, RepositoryContext } from '../git/index.ts';
import { promises as fsp } from 'fs';
import * as path from 'path';
import { setIcon, setTooltip } from 'obsidian';
import { setFolderIcon } from './folderIcons.ts';
import { getRegisteredWorktrees, isLinkedWorktree } from '../git/index.ts';
import type { SearchRuntime } from '../search/index.ts';
import { FILE_SEARCH_RESULTS_CAP } from '../search/index.ts';
import { refreshTree, type TreeNode } from './fileTreeRefresh.ts';
import { FileScope } from '../files/index.ts';
import { getTreeGitStatuses, type TreeGitStatus } from '../git/index.ts';

/** Maximum number of search results before showing a "more results" hint. */
export const SEARCH_RESULTS_CAP = FILE_SEARCH_RESULTS_CAP;

// [lucide icon name, css colour class]
const EXT_ICON: Record<string, [string, string]> = {
	ts:    ['file-code-2', 'so-icon-ts'],
	tsx:   ['file-code-2', 'so-icon-ts'],
	js:    ['file-code-2', 'so-icon-js'],
	jsx:   ['file-code-2', 'so-icon-js'],
	mjs:   ['file-code-2', 'so-icon-js'],
	cjs:   ['file-code-2', 'so-icon-js'],
	py:    ['file-code-2', 'so-icon-py'],
	rs:    ['file-code-2', 'so-icon-rs'],
	go:    ['file-code-2', 'so-icon-go'],
	rb:    ['file-code-2', 'so-icon-rb'],
	java:  ['file-code-2', 'so-icon-java'],
	c:     ['file-code-2', 'so-icon-c'],
	cpp:   ['file-code-2', 'so-icon-c'],
	cs:    ['file-code-2', 'so-icon-c'],
	css:   ['paintbrush',  'so-icon-css'],
	scss:  ['paintbrush',  'so-icon-css'],
	less:  ['paintbrush',  'so-icon-css'],
	html:  ['code',        'so-icon-html'],
	htm:   ['code',        'so-icon-html'],
	xml:   ['code',        'so-icon-html'],
	vue:   ['code',        'so-icon-vue'],
	svelte:['code',        'so-icon-svelte'],
	json:  ['braces',      'so-icon-json'],
	jsonc: ['braces',      'so-icon-json'],
	yaml:  ['braces',      'so-icon-json'],
	yml:   ['braces',      'so-icon-json'],
	toml:  ['braces',      'so-icon-json'],
	md:    ['file-text',   'so-icon-md'],
	mdx:   ['file-text',   'so-icon-md'],
	txt:   ['file-text',   'so-icon-txt'],
	sh:    ['terminal',    'so-icon-sh'],
	bash:  ['terminal',    'so-icon-sh'],
	zsh:   ['terminal',    'so-icon-sh'],
	fish:  ['terminal',    'so-icon-sh'],
	env:   ['lock',        'so-icon-env'],
	png:   ['image',       'so-icon-img'],
	jpg:   ['image',       'so-icon-img'],
	jpeg:  ['image',       'so-icon-img'],
	gif:   ['image',       'so-icon-img'],
	svg:   ['image',       'so-icon-img'],
	webp:  ['image',       'so-icon-img'],
	ico:   ['image',       'so-icon-img'],
	php:   ['file-code-2', 'so-icon-php'],
};

function fileIcon(name: string): [string, string] {
	const ext = name.split('.').pop()?.toLowerCase() ?? '';
	return EXT_ICON[ext] ?? ['file', 'so-icon-default'];
}

/** Renders a lazy-expanding directory tree and notifies the caller when a file is selected. */
export class FileTree {
	private container: HTMLElement;
	private showHidden: boolean;
	private onSelect: (filePath: string) => void;
	private rootPath = '';
	private treeRoot: TreeNode | null = null;
	private searchSeq = 0;
	private loadSeq = 0;
	private refreshSeq = 0;
	private searchQuery = '';
	private searchController?: AbortController;
	private rendered?: { files: string[]; truncated: boolean };
	private scope?: FileScope;
	private disposed = false;
	private includeWorktrees = false;
	private searchRuntime!: SearchRuntime;
 setSearchRuntime(runtime: SearchRuntime) { this.searchRuntime = runtime; }
	private worktreeRoots: string[] | null = null;
	private excludedFilePatterns: readonly string[] = [];
	private excludedFilesKey = '';
	private selectedPath: { path: string; isDirectory: boolean } | null = null;
	private gitStatuses = new Map<string, TreeGitStatus>();
	private gitBadges = new WeakMap<HTMLElement, HTMLElement>();
 private gitRepositories?: RepositoryReader;
 private repositoryContexts: RepositoryContext[]=[];
 private discoverWorktrees=getRegisteredWorktrees;
 private onRepositoryContexts?: (contexts: RepositoryContext[])=>void;
 setRepositories(repositories: RepositoryReader, changed: (contexts: RepositoryContext[])=>void,worktrees=getRegisteredWorktrees) {this.gitRepositories=repositories;this.onRepositoryContexts=changed;this.discoverWorktrees=worktrees;}
 getRepositoryContexts(): readonly RepositoryContext[] {return this.repositoryContexts;}
	private gitRefresh: { generation: number; promise: Promise<void> } | null = null;

	constructor(
		container: HTMLElement,
		showHidden: boolean,
		onSelect: (filePath: string) => void,
		private onPathSelect?: (selection: { path: string; isDirectory: boolean }) => void,
		private onContextMenu?: (selection: { path: string; isDirectory: boolean; isSymlink?: boolean; linkTarget?: string }, event: MouseEvent | KeyboardEvent, row: HTMLElement, rootPath: string) => void,
	) {
		this.container = container;
		container.setAttribute('role', 'tree');
		this.showHidden = showHidden;
		this.onSelect = onSelect;
	}

	async setWorktreeRoots(roots: string[]) {
		if (this.disposed || JSON.stringify(roots) === JSON.stringify(this.worktreeRoots)) return;
		this.worktreeRoots = roots;
		this.scope = undefined;
		await this.refresh();
	}

	/** Updates hidden-file visibility and re-renders if the value changed. */
	setShowHidden(showHidden: boolean) {
		if (this.showHidden === showHidden) return;
		this.showHidden = showHidden;
		this.treeRoot = null;
		if (this.rootPath) void this.loadPath(this.rootPath);
	}

	/** Hides matching paths, keeping expanded folders open. */
	async setExcludedFiles(globs: readonly string[]): Promise<void> {
		const key = globs.join('\n');
		if (this.excludedFilesKey === key) return;
		this.excludedFilesKey = key;
		this.excludedFilePatterns = [...globs];
		this.scope = undefined;
		await this.refresh().catch(() => {});
	}

	/** Includes conventional and Git-registered nested worktrees in tree operations. */
	setIncludeWorktrees(includeWorktrees: boolean) {
		if (this.includeWorktrees === includeWorktrees) return;
		this.includeWorktrees = includeWorktrees;
		this.treeRoot = null;
		if (this.rootPath) void this.loadPath(this.rootPath);
	}

	/** Loads `dirPath` as the new root and re-renders the tree. */
	async loadPath(dirPath: string) {
		const seq = ++this.loadSeq;
		this.searchSeq++;
		this.searchController?.abort();
		this.rendered = undefined;
		this.searchQuery = '';
		if (dirPath !== this.rootPath) this.selectedPath = null;
		this.rootPath = dirPath;
		this.gitStatuses.clear();
  this.repositoryContexts=[];this.onRepositoryContexts?.([]);
		this.treeRoot = null;
		this.scope = undefined;
		this.worktreeRoots = null;
		this.container.empty();
		if (!dirPath || this.disposed) return;
		// Check visible folders directly so the first paint never waits for a project-wide walk.
		const discovery = this.discoverWorktrees(dirPath);
		const treeRoot = await this.buildNode(dirPath, true, seq);
		if (!treeRoot || seq !== this.loadSeq || this.disposed) return;
		this.treeRoot = treeRoot;
		if (!this.searchQuery) this.renderTree();
		const [roots] = await Promise.all([discovery, this.refreshGitStatus()]);
		if (seq !== this.loadSeq || this.disposed) return;
		this.worktreeRoots = roots;
		this.scope = undefined;
	}

	/** Refresh decorations in place: keep focus, scroll, disclosure and row identities. */
	async refreshGitStatus(): Promise<void> {
		if (!this.treeRoot || this.disposed) return;
		const generation = this.loadSeq;
		if (this.gitRefresh?.generation === generation) return this.gitRefresh.promise;
		const directories: string[] = [];
		const collect = (node: TreeNode) => {
			if (node.isDir && !node.link) directories.push(node.fullPath);
			for (const child of node.children ?? []) collect(child);
		};
		collect(this.treeRoot);
		  let errors: string[]=[];
  const options=this.gitRepositories?{repositories:this.gitRepositories,report:(contexts:RepositoryContext[],failures:string[])=>{
   if(this.disposed || generation!==this.loadSeq)return;
   this.repositoryContexts=contexts;errors=failures;this.onRepositoryContexts?.(contexts);
   this.container.setAttribute('data-git-state',failures.length?'error':'ready');
   this.container.setAttribute('aria-description',failures.length?'Git status unavailable; last known decorations are retained':'');
  }}:undefined;
  const promise = getTreeGitStatuses(this.rootPath, directories,options).then((statuses) => {
			if (this.disposed || generation !== this.loadSeq) return;
			if(!errors.length || statuses.size || !this.gitStatuses.size) this.gitStatuses = statuses;
			for (const row of Array.from(this.container.querySelectorAll<HTMLElement>('.so-tree-row'))) this.decorateGitRow(row);
		}).finally(() => {
			if (this.gitRefresh?.generation === generation) this.gitRefresh = null;
		});
		this.gitRefresh = { generation, promise };
		return promise;
	}

	private decorateGitRow(row: HTMLElement) {
		let badge = this.gitBadges.get(row);
		if (!badge) {
			badge = row.createSpan({ cls: 'so-tree-git-badge' });
			this.gitBadges.set(row, badge);
		}
		const status = this.gitStatuses.get(row.dataset.path ?? '');
		if (row.dataset.gitStatus === (status?.kind ?? '')) return;
		const directory = row.dataset.directory === 'true';
		row.dataset.gitStatus = status?.kind ?? '';
		badge.hidden = !status;
		badge.setText(status ? (directory ? '●' : status.badge) : '');
		badge.setAttribute('aria-label', status ? (directory ? 'Contains Git changes' : status.label) : '');
		badge.title = status ? (directory ? 'Contains Git changes' : `Git: ${status.label}`) : '';
	}

	/** Update paths on disk while retaining disclosure, selection, focus and scroll. */
	async refresh() {
		const root = this.treeRoot;
		if (!root || this.disposed) return;
		const generation = this.loadSeq, request = ++this.refreshSeq;
		const refreshed = await refreshTree(root, (dir) => this.readDir(dir, generation));
		if (this.disposed || generation !== this.loadSeq || request !== this.refreshSeq || root !== this.treeRoot) return;
		if (!refreshed.changed && !this.searchQuery) return this.refreshGitStatus();
		const selection = this.selectedPath;
		let selectionExists = true;
		if (selection) {
			try { await fsp.access(selection.path); }
			catch { selectionExists = false; }
		}
		if (this.disposed || generation !== this.loadSeq || request !== this.refreshSeq || root !== this.treeRoot) return;
		this.treeRoot = refreshed.node;
		void this.refreshGitStatus();
		if (!selectionExists && this.selectedPath === selection) this.selectedPath = null;
		const active = this.container.ownerDocument.activeElement;
		const focusedPath = this.container.contains(active) ? (active as HTMLElement | null)?.dataset?.path : undefined;
		const scrollTop = this.container.scrollTop;
		if (this.searchQuery) await this.search(this.searchQuery);
		else this.renderTree();
		if (this.disposed || generation !== this.loadSeq || request !== this.refreshSeq) return;
		if (focusedPath) {
			const rows = Array.from(this.container.querySelectorAll<HTMLElement>('.so-tree-row'));
			const focused = rows.find((row) => row.dataset.path === focusedPath);
			(focused ?? rows.find((row) => row.tabIndex === 0))?.focus({ preventScroll: true });
		}
		this.container.scrollTop = scrollTop;
	}

	getSelectedPath() { return this.selectedPath ? { ...this.selectedPath } : null; }
	hasFocus() { return this.container.contains(this.container.ownerDocument.activeElement); }

	/** Reveal a file or folder without opening it or changing the editor; a folder stays collapsed. */
	async reveal(filePath: string): Promise<boolean> {
		this.refreshSeq++;
		let node = this.treeRoot;
		if (!node || this.disposed) return false;
		const target = path.resolve(filePath), relative = path.relative(this.rootPath, target);
		if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false;
		const generation = this.loadSeq, request = ++this.searchSeq;
		const current = () => !this.disposed && generation === this.loadSeq && request === this.searchSeq;
		const ancestors: TreeNode[] = [];
		for (const part of relative.split(path.sep)) {
			if (!node.isDir) return false;
			ancestors.push(node);
			if (!node.children?.some((child) => child.name === part)) {
				const children = await this.readDir(node.fullPath, generation);
				if (!current()) return false;
				node.children = children;
			}
			const child: TreeNode | undefined = node.children?.find((entry) => entry.name === part);
			if (!child) return false;
			node = child;
		}
		if (!current()) return false;
		for (const ancestor of ancestors) ancestor.expanded = true;
		this.selectedPath = { path: target, isDirectory: node.isDir };
		this.renderTree();
		const row = Array.from(this.container.querySelectorAll<HTMLElement>('.so-tree-row')).find((item) => item.dataset.path === target);
		row?.focus({ preventScroll: true });
		row?.scrollIntoView({ block: 'nearest' });
		return !!row;
	}

	private prepareRow(row: HTMLElement, filePath: string, isDirectory: boolean, linkTarget?: string) {
		row.dataset.path = filePath; row.dataset.directory = String(isDirectory);
		row.setAttribute('role', 'treeitem');
		row.setAttribute('aria-selected', String(this.selectedPath?.path === filePath));
		row.tabIndex = this.selectedPath?.path === filePath || (!this.selectedPath && filePath === this.rootPath) ? 0 : -1;
		row.toggleClass('so-tree-row-active', this.selectedPath?.path === filePath);
		const select = () => {
			const changed = this.selectedPath?.path !== filePath;
			this.selectedPath = { path: filePath, isDirectory };
			for (const item of Array.from(this.container.querySelectorAll<HTMLElement>('.so-tree-row'))) {
				item.toggleClass('so-tree-row-active', item === row); item.tabIndex = item === row ? 0 : -1;
				item.setAttribute('aria-selected', String(item === row));
			}
			if (changed) this.onPathSelect?.({ ...this.selectedPath });
		};
		row.addEventListener('focus', select);
		row.addEventListener('click', () => { select(); row.focus(); });
		const showContextMenu = (event: MouseEvent | KeyboardEvent) => {
			if (!this.onContextMenu || this.disposed) return;
			event.preventDefault();
			event.stopPropagation();
			select();
			row.focus();
			this.onContextMenu(linkTarget ? { path: filePath, isDirectory, isSymlink: true, linkTarget } : { path: filePath, isDirectory }, event, row, this.rootPath);
		};
		row.addEventListener('contextmenu', showContextMenu);
		row.addEventListener('keydown', (event) => {
			if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
				showContextMenu(event);
				return;
			}
			if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
			const rows = Array.from(this.container.querySelectorAll<HTMLElement>('.so-tree-row')).filter((item) => !item.closest('.so-tree-children-hidden'));
			const index = rows.indexOf(row);
			if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
				event.preventDefault(); rows[Math.max(0, Math.min(rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus();
			} else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); row.click(); }
			else if (event.key === 'ArrowRight' && isDirectory) {
				event.preventDefault(); if (row.getAttribute('aria-expanded') !== 'true') row.click(); else rows[index + 1]?.focus();
			} else if (event.key === 'ArrowLeft') {
				event.preventDefault(); if (isDirectory && row.getAttribute('aria-expanded') === 'true') row.click();
				else rows.find((item) => item.dataset.path === path.dirname(filePath))?.focus();
			}
		});
	}

	dispose() {
		this.disposed = true;
		this.loadSeq++;
		this.searchSeq++;
		this.searchController?.abort();
		this.rendered = undefined;
		this.container.empty();
	}

	/** Filters the tree to files whose name contains `query`; clears filter when query is empty. */
	async search(query: string) {
		const seq = ++this.searchSeq;
		this.searchController?.abort();
		this.searchQuery = query;
		if (this.disposed) return;
		if (!this.rootPath) {
			this.container.empty();
			this.container.createEl('span', { cls: 'so-search-empty', text: 'Open a folder first.' });
			return;
		}
		if (query.length === 0) {
			this.renderTree();
			return;
		}
		const controller = this.searchController = new AbortController();
		const result = await this.searchRuntime.files(this.rootPath, query, {
			signal: controller.signal,
			matchMode: 'fuzzy',
			includeWorktrees: this.includeWorktrees,
			showHidden: this.showHidden,
			limit: SEARCH_RESULTS_CAP,
		}).catch((error: unknown) => {
			if (!controller.signal.aborted) throw error;
			return null;
		});
		if (!result || seq !== this.searchSeq || this.disposed) return;
		const { files: matches, truncated } = result;
		const old = this.rendered;
		if (old && old.truncated === truncated && matches.length === old.files.length
			&& matches.every((file, i) => file === old.files[i])) return;
		this.rendered = undefined;
		this.container.empty();
		if (matches.length === 0) {
			this.container.createEl('span', { cls: 'so-search-empty', text: 'No results' });
			return;
		}
		for (let i = 0; i < matches.length; i++) {
			// Give input and paint a turn before constructing off-screen rows.
			if (i && i % 40 === 0 && this.container.ownerDocument.defaultView) {
				await new Promise<void>(resolve => window.setTimeout(resolve, 0));
				if (seq !== this.searchSeq || this.disposed) return;
			}
			const fullPath = matches[i]!;
			const rel = path.relative(this.rootPath, fullPath);
			const row = this.container.createDiv({ cls: 'so-tree-row so-tree-file' });
			this.prepareRow(row, fullPath, false);
			row.setCssProps({ '--so-indent': '6px' });
			row.createSpan({ cls: 'so-tree-chevron', attr: { 'aria-hidden': 'true' } });
			const iconEl = row.createSpan({ cls: 'so-tree-icon' });
			const [icon, cls] = fileIcon(path.basename(fullPath));
			setIcon(iconEl, icon);
			iconEl.addClass(cls);
			row.createSpan({ cls: 'so-tree-label', text: rel });
			row.title = fullPath;
			this.decorateGitRow(row);
			row.addEventListener('click', () => {
				this.container.querySelectorAll('.so-tree-row-active').forEach((el) =>
					el.removeClass('so-tree-row-active'),
				);
				row.addClass('so-tree-row-active');
				this.onSelect(fullPath);
			});
		}
		this.rendered = { files: matches, truncated };
		if (truncated) {
			this.container.createEl('span', {
				cls: 'so-search-more',
				text: `More than ${SEARCH_RESULTS_CAP} results — refine your search…`,
			});
		}
	}

	private renderTree() {
		this.rendered = undefined;
		this.container.empty();
		if (this.treeRoot) this.renderNode(this.treeRoot, this.container, 0);
	}

	private async buildNode(fullPath: string, expanded = false, generation = this.loadSeq): Promise<TreeNode | null> {
		if (generation !== this.loadSeq || this.disposed) return null;
		const name = path.basename(fullPath) || fullPath;
		let isDir = false, link: TreeNode['link'];
		try {
			const stat = await fsp.lstat(fullPath);
			if (generation !== this.loadSeq || this.disposed) return null;
			if (stat.isSymbolicLink()) {
				// A link opens like its target. Children load per click, so a link cycle never recurses on its own.
				const [target, targetStat, real] = await Promise.all([
					fsp.readlink(fullPath), fsp.stat(fullPath).catch(() => null), fsp.realpath(fullPath).catch(() => null)]);
				if (generation !== this.loadSeq || this.disposed) return null;
				// A broken link has no real path; show where it points instead.
				link = { target, resolved: real ?? path.resolve(path.dirname(fullPath), target), broken: !targetStat };
				isDir = !!targetStat?.isDirectory();
			} else isDir = stat.isDirectory();
		} catch {
			if (generation !== this.loadSeq || this.disposed) return null;
			return { name, fullPath, isDir: false };
		}
		const node: TreeNode = { name, fullPath, isDir, expanded };
		if (link) node.link = link;
		if (isDir && expanded) node.children = await this.readDir(fullPath, generation);
		return node;
	}

	private async readDir(dirPath: string, generation = this.loadSeq): Promise<TreeNode[]> {
		if (generation !== this.loadSeq || this.disposed) return [];
		const scope = this.scope ??= new FileScope(this.rootPath, {
			showHidden: this.showHidden, includeWorktrees: this.includeWorktrees,
			excludedFiles: this.excludedFilePatterns, worktreeRoots: this.worktreeRoots ?? [],
		});
		const relative = path.relative(this.rootPath, dirPath).split(path.sep).join('/');
		if (!scope.allows('tree', relative)) return [];
		let entries;
		try { entries = await fsp.readdir(dirPath, { withFileTypes: true }); } catch { return []; }
		if (generation !== this.loadSeq || this.disposed) return [];
		const visible = entries.filter(e => scope.allows('tree', relative ? `${relative}/${e.name}` : e.name));
		const checkMarkers = !this.includeWorktrees && !this.worktreeRoots;
		const loaded = await Promise.all(visible.map(async (entry): Promise<TreeNode | null> => {
			const fullPath = path.join(dirPath, entry.name);
			if (entry.isSymbolicLink()) return this.buildNode(fullPath, false, generation);
			const isDir = entry.isDirectory();
			if (isDir && checkMarkers && await isLinkedWorktree(fullPath)) return null;
			return { name: entry.name, fullPath, isDir, expanded: false };
		}));
		const nodes = loaded.filter((node): node is TreeNode => node !== null);
		if (generation !== this.loadSeq || this.disposed) return [];
		return nodes.sort((a, b) => {
			if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
			return a.name.localeCompare(b.name);
		});
	}

	private renderNode(node: TreeNode, parent: HTMLElement, depth: number) {
		const row = parent.createDiv({ cls: 'so-tree-row' });
		this.prepareRow(row, node.fullPath, node.isDir, node.link?.resolved);
		row.setCssProps({ '--so-indent': `${depth * 14 + 6}px` });

		const chevron = row.createSpan({ cls: 'so-tree-chevron', attr: { 'aria-hidden': 'true' } });
		const iconEl = row.createSpan({ cls: 'so-tree-icon', attr: { 'aria-hidden': 'true' } });

		if (node.isDir) {
			row.setAttribute('aria-expanded', String(!!node.expanded));
			row.addClass('so-tree-dir');
			setIcon(chevron, node.expanded ? 'chevron-down' : 'chevron-right');
			setFolderIcon(iconEl, node.name, !!node.expanded);
			row.createSpan({ cls: 'so-tree-label', text: node.name });

			const childContainer = parent.createDiv({ cls: 'so-tree-children' });
			if (!node.expanded) childContainer.addClass('so-tree-children-hidden');
			if (node.expanded && node.children) {
				for (const child of node.children) this.renderNode(child, childContainer, depth + 1);
			}

			row.addEventListener('click', () => {
				this.refreshSeq++;
				node.expanded = !node.expanded;
				row.setAttribute('aria-expanded', String(node.expanded));
				setIcon(chevron, node.expanded ? 'chevron-down' : 'chevron-right');
				setFolderIcon(iconEl, node.name, node.expanded);
				if (node.expanded) {
					childContainer.removeClass('so-tree-children-hidden');
					if (!node.children) {
						const generation = this.loadSeq;
						void this.readDir(node.fullPath, generation).then((children) => {
							if (generation !== this.loadSeq || this.disposed) return;
							node.children = children;
							childContainer.empty();
							for (const child of children) this.renderNode(child, childContainer, depth + 1);
							void this.refreshGitStatus();
						});
						return;
					}
					childContainer.empty();
					for (const child of node.children) this.renderNode(child, childContainer, depth + 1);
				} else {
					childContainer.addClass('so-tree-children-hidden');
				}
			});
		} else {
			row.addClass('so-tree-file');
			const [icon, cls] = fileIcon(node.name);
			setIcon(iconEl, icon);
			iconEl.addClass(cls);
			row.createSpan({ cls: 'so-tree-label', text: node.name });
			row.addEventListener('click', () => {
				this.container.querySelectorAll('.so-tree-row-active').forEach((el) =>
					el.removeClass('so-tree-row-active'),
				);
				row.addClass('so-tree-row-active');
				this.onSelect(node.fullPath);
			});
		}
		if (node.link) {
			row.addClass('so-tree-symlink');
			row.toggleClass('so-tree-symlink-broken', node.link.broken);
			const badge = row.createSpan({ cls: 'so-tree-link-badge' });
			setIcon(badge, 'arrow-up-right');
			// Obsidian's default hover delay is long for a badge whose only purpose is this path.
			setTooltip(badge, `${node.link.broken ? 'Broken link' : 'Link'} → ${node.link.resolved}`,
				{ placement: 'right', delay: 100, classes: ['so-link-tooltip'] });
		}
		this.decorateGitRow(row);
	}
}
