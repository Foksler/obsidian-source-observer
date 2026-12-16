import { FileScope, containsFile, type FileObservation, type NewEntryKind } from '../files/index.ts';
import { clearWorktreeCaches, getFileDiff, type RepositoryContext } from '../git/index.ts';
import { WorkspaceController, WorkspaceTransitions, normalizeShortcuts, verifySourceTarget, type SourceTarget } from '../app/index.ts';
import { WorkspaceSession, normalizeFolderWorkspace } from '../workspace/index.ts';
import { ItemView, WorkspaceLeaf, Notice, Scope, Platform, setIcon } from 'obsidian';
import * as fs from 'fs';
import * as path from 'path';
import type { PluginContext } from './PluginContext.ts';
import { FileTree } from './fileTree.ts';
import { confirmAction, chooseDocumentConflict } from './confirmModal.ts';
import { promptForName } from './nameModal.ts';
import { CodePane } from './codePane.ts';
import { EditorTabs, type SourceTab } from './editorTabs.ts';
import { FolderTabs } from './folderTabs.ts';
import { SymbolPicker } from './symbolPicker.ts';
import { SearchEverywhereModal, type EverywhereState } from './searchEverywhereModal.ts';
import { FindInFilesModal } from './findInFilesModal.ts';
import { buildSection } from './sidebarSection.ts';
import { ChangesPanel } from './changesPanel.ts';
import { bindShortcuts } from './searchShortcuts.ts';
import { registerDoubleShiftSearch } from './doubleShiftSearch.ts';
import type { SearchTab, SearchAction, EverywhereResult, FindInFilesState } from '../search/index.ts';

import { LspNavigation, navigationAdapters } from './lspNavigation.ts';
import { renderDiff } from './renderDiff.ts';
import { MarkdownPreview, isMarkdownFile } from '../obsidian/index.ts';

export const VIEW_TYPE = 'source-observer';

/** Debounce delay for the file-tree search input, in ms. */
const SEARCH_DEBOUNCE_MS = 0;

interface ElectronRemote {
	dialog: {
		showOpenDialog(opts: Record<string, unknown>): Promise<{ canceled: boolean; filePaths: string[] }>;
	};
}

interface ViewCommand {
	id: string;
	name: string;
	icon?: string;
	toolbarLabel?: string;
	palette?: boolean;
	actionOrder?: number;
	run: (view: SourceObserverView) => void;
}

export class SourceObserverView extends ItemView {
	/** Toolbar order follows this list. Palette IDs are persisted by Obsidian. */
	static readonly commands: readonly ViewCommand[] = [
		{ id: 'open-folders', name: 'Open folders', icon: 'folder-plus', toolbarLabel: 'Open folders…', palette: true, run: v => void v.openFolderDialog() },
		{ id: 'back', name: 'Go back', icon: 'arrow-left', actionOrder: 7, run: v => void v.codePane.goBack() },
		{ id: 'forward', name: 'Go forward', icon: 'arrow-right', actionOrder: 8, run: v => void v.codePane.goForward() },
		{ id: 'search-in-files', name: 'Search in files', icon: 'search', palette: true, actionOrder: 3, run: v => v.openFindInFiles() },
		{ id: 'search-everywhere', name: 'Search everywhere', icon: 'search-code', palette: true, run: v => v.openSearchEverywhere() },
		{ id: 'quick-open', name: 'Quick open file', icon: 'file-search', palette: true, actionOrder: 1, run: v => v.openFiles() },
		{ id: 'locate-current-file', name: 'Locate current file in tree', icon: 'locate-fixed', actionOrder: 2, run: v => void v.locateCurrentFile() },
		{ id: 'document-symbols', name: 'Go to symbol in file', icon: 'list-tree', palette: true, actionOrder: 4, run: v => v.showSymbols(true) },
		{ id: 'workspace-symbols', name: 'Go to symbol in workspace', toolbarLabel: 'Go to symbol',
			icon: 'shapes', palette: true, actionOrder: 5, run: v => v.showSymbols(false) },
		{ id: 'definition', name: 'Go to definition (F12)', icon: 'corner-down-right', run: v => v.navigateEditor('jumpToDefinition') },
		{ id: 'references', name: 'Find references (Shift+F12)', icon: 'list', run: v => v.navigateEditor('findReferences') },
		{ id: 'restart-php-navigation', name: 'Restart language navigation', palette: true, actionOrder: 6, run: v => v.restartNavigation() },
	];

	plugin: PluginContext;
	private readonly workspaceSession = new WorkspaceSession();
	private readonly transitions = new WorkspaceTransitions(this.workspaceSession, () => this.closed);
	private readonly changes: ChangesPanel;
	private readonly workspaceController = this.createWorkspaceController();

	private createChangesPanel() {
		return new ChangesPanel(this.plugin, this.workspaceSession, {
			closed: () => this.closed,
			refreshTree: () => { void this.fileTree.refreshGitStatus(); },
			contextChanged: () => this.observeRepositories(),
			openDiff: filePath => { void this.openTab({ filePath, kind: 'diff' }); },
			deleted: (file, root) => this.onPathDeleted(file, root),
		});
	}

	private createWorkspaceController() {
		const state = this.workspaceSession;
		return new WorkspaceController(state, {
			closed: () => this.closed,
			prepareDocument: () => this.codePane.prepareToLeave(),
			captureFolder: () => ({
				editor: this.codePane.captureSession(), tabs: this.editorTabs.captureState(),
				treeQuery: this.treeSearchInput.value, changesQuery: this.changes.query,
			}),
			restoreEditor: session => this.codePane.restorePreparedSession(session),
			beforeChange: () => {
				state.contentGeneration++;
				this.everywhere?.close();
				this.findInFiles?.close();
				this.stopWatching();
				if (this.treeSearchTimer !== null) window.clearTimeout(this.treeSearchTimer);
				this.treeSearchTimer = null;
				this.indexedWorktrees = [];
			},
			presentFolder: (dir, session) => {
				this.markdownPreview.clear();
				this.editorTabs.restoreState(session?.tabs ?? null);
				this.pathLabel.setText('');
				this.updatePreviewToggle();
				this.treeSearchInput.value = session?.treeQuery ?? '';
				this.treeSearchInput.toggleClass('so-search-input-hidden', !this.treeSearchInput.value);
				this.changes.reset(session?.changesQuery);
				this.folderTabs.setFolders(state.folders, dir);
				this.warmSearchIndex();
				this.syncNavigation();
			},
			presentFolders: () => this.folderTabs.setFolders(state.folders, state.activeFolder),
			persistFolders: () => this.persistFolders(),
			loadTree: dir => this.fileTree.loadPath(dir),
			worktrees: dir => this.plugin.worktrees.roots(dir),
			applyWorktrees: roots => { this.indexedWorktrees = roots; },
			treeQuery: () => this.treeSearchInput.value,
			filterTree: query => this.fileTree.search(query),
			refreshGit: () => this.changes.refresh(),
			watch: () => this.startWatching(),
			showActive: async () => {
				const active = this.editorTabs.getActive();
				if (!active) return;
				if (active.kind === 'diff') await this.openTab(active);
				else if (state.previews.has(active.filePath)) await this.showPreview(active.filePath);
				else await this.codePane.open(active.filePath);
			},
			poll: enabled => enabled ? this.observation?.enablePolling() : this.observation?.stopPolling(),
		});
	}

	private fileTree!: FileTree;
	private codePane!: CodePane;
	private editorRepository: RepositoryContext | null = null;
	private markdownPreview!: MarkdownPreview;
	private previewToggle!: HTMLButtonElement;
	private languageNavigation: LspNavigation | null = null;
	private lspKey = '';
	private rightPane!: HTMLElement;
	private pathLabel!: HTMLElement;
	private observation?: FileObservation;
	private treeSearchTimer: number | null = null;
	private indexedWorktrees: string[] = [];
	/** Folder and worktree option of the last filename-index warm-up. */
	private warmedSearchKey?: string;
	private editorTabs!: EditorTabs;
	private everywhere: SearchEverywhereModal | null = null;
	private everywhereState?: EverywhereState;
	private findInFiles: FindInFilesModal | null = null;
	private findStates = new Map<string, FindInFilesState>();
	private clearShortcuts?: () => void;
	private searchLsps = new Map<string, LspNavigation>();
	private closed = false;
	private folderTabs!: FolderTabs;
	private treeSearchInput!: HTMLInputElement;

	constructor(leaf: WorkspaceLeaf, plugin: PluginContext) {
		super(leaf);
		this.plugin = plugin;
		this.changes = this.createChangesPanel();
		// View scopes run before Obsidian's global command palette shortcuts.
		this.scope = new Scope(this.app.scope);
		this.syncShortcuts();
	}

	private syncShortcuts() {
		this.clearShortcuts?.();
		this.clearShortcuts = bindShortcuts(this.scope!, normalizeShortcuts(this.plugin.settings.shortcuts), {
			findInFiles: () => this.openFindInFiles(), everywhere: () => this.openSearchEverywhere(),
			quickOpen: () => this.openFiles(), quickOpenAlternate: () => this.openFiles(),
			documentSymbols: () => this.showSymbols(true), workspaceSymbols: () => this.showSymbols(false),
			findInFile: () => this.codePane.findInFile(), back: () => { void this.codePane.goBack(); }, forward: () => { void this.codePane.goForward(); },
		}, Platform.isMacOS);
	}

	getViewType() { return VIEW_TYPE; }
	getDisplayText() { return 'Source observer'; }
	getIcon() { return 'code-2'; }

	async onOpen() {
		const root = this.containerEl.children[1] as HTMLElement;
		root.empty();
		root.addClass('so-root');
		this.closed = false;
		root.toggleClass('so-cursor-theme', this.plugin.settings.syntaxTheme === 'cursor-monokai');

		// ── Left sidebar ──────────────────────────────────────────────
		const sidebar = root.createDiv({ cls: 'so-sidebar' });
		// The sidebar moves into Obsidian's Files panel when docked, so its size travels with it.
		const applySidebarFontSize = () => sidebar.setCssProps({ '--so-sidebar-font-size': `${this.plugin.settings.sidebarFontSize}px` });
		applySidebarFontSize();
		registerDoubleShiftSearch(this, root,
			() => !this.closed && this.plugin.settings.doubleShiftSearch !== false,
			() => this.app.workspace.getActiveViewOfType(SourceObserverView) === this || this.plugin.explorerDock.isActive(this),
			() => this.openSearchEverywhere(), (target) => root.contains(target) || sidebar.contains(target));
		this.folderTabs = new FolderTabs(sidebar.createDiv(),
			(dir) => { void this.activateFolder(dir).catch(() => new Notice('Could not open this folder.')); },
			(dir) => { void this.closeFolder(dir).catch(() => new Notice('Could not close this folder.')); });

		const sections = sidebar.createDiv({ cls: 'so-sidebar-sections' });
		const { section: filesSection, body: treeBody, searchInput: treeSearch, titleId: filesTitleId } = buildSection(this, sections, 'Files');
		filesSection.addClass('so-files-section');
		this.treeSearchInput = treeSearch;
		// Named by the section title: an aria-label would show Obsidian's tooltip over the whole tree.
		const treeContainer = treeBody.createDiv({ cls: 'so-tree', attr: { 'aria-labelledby': filesTitleId } });

		this.changes.mount(this, sections);

		// ── Right pane ────────────────────────────────────────────────
		const main = root.createDiv({ cls: 'so-main' });
		const toolbar = main.createDiv({ cls: 'so-toolbar' });
		for (const { icon, name, toolbarLabel, run } of SourceObserverView.commands) {
			if (icon) this.addToolbarButton(toolbar, icon, toolbarLabel ?? name, () => run(this));
		}
		this.markdownPreview = this.addChild(new MarkdownPreview(this.app));
		this.editorTabs = new EditorTabs(main.createDiv(), (tab) => { void this.openTab(tab); }, () => {
			void this.closeContentIfEmpty();
		}, (tab, event, element) => this.plugin.showFileMenu({ path: tab.filePath, isDirectory: false }, event, element, this.workspaceSession.activeFolder, {
			onDeleted: (filePath, rootPath) => this.onPathDeleted(filePath, rootPath),
			addLeadingItems: (menu) => {
				for (const [title, icon, scope] of [['Close others', 'x', 'others'], ['Close tabs to the left', 'arrow-left-to-line', 'left'],
					['Close tabs to the right', 'arrow-right-to-line', 'right']] as const) {
					menu.addItem((item) => item.setTitle(title).setIcon(icon).setDisabled(!this.editorTabs.canCloseRelative(tab, scope))
						.onClick(() => this.editorTabs.closeRelative(tab, scope)));
				}
			},
		}));
		const pathBar = main.createDiv({ cls: 'so-path-bar' });
		this.pathLabel = pathBar.createDiv({ cls: 'so-path-label' });
		this.previewToggle = pathBar.createEl('button', { cls: 'so-search-icon-btn so-preview-toggle' });
		this.registerDomEvent(this.previewToggle, 'click', () => { void this.toggleMarkdownPreview(); });
		this.rightPane = main.createDiv({ cls: 'so-pane' });

		this.codePane = new CodePane(
			this.rightPane,
			this.plugin.settings.fontSize,
			this.plugin.settings.syntaxTheme,
			(filePath) => {
				// Source replaces any diff or preview that is still loading.
				++this.workspaceSession.contentGeneration;
				this.workspaceSession.previews.delete(filePath);
				this.markdownPreview.clear();
				this.fileShown(filePath);
			},
			this.plugin.settings.editorFontFamily,
			this.plugin.settings.editorFontLigatures,
			{
				documents: this.plugin.documents, navigation: this.workspaceSession.navigation,
				repositories: this.plugin.repositories,
				onRepositoryChange: context => {
					if (this.editorRepository === context) return;
					this.editorRepository = context;
					this.observeRepositories();
				},
			},
		);
		this.editorTabs.setSession(this.workspaceSession.tabs);
		this.editorTabs.setCloseGuard(() => this.codePane.prepareToLeave());
		this.codePane.setSaveHandlers({
			saved: () => { this.scheduleChangesRefresh(); this.plugin.persistDocumentRecovery(); },
			conflict: (filePath, missing) => chooseDocumentConflict(this.app, filePath, missing),
			failed: (filePath, error) => {
				this.plugin.persistDocumentRecovery();
				new Notice(`Could not save ${path.basename(filePath)}: ${error instanceof Error ? error.message : String(error)}`);
			},
		});
		this.syncNavigation();
		this.codePane.setShortcuts(this.plugin.settings.shortcuts);

		this.fileTree = new FileTree(
			treeContainer,
			this.plugin.settings.showHidden,
			(filePath) => { void this.openTab({ filePath, kind: 'code' }); },
			(selection) => this.changes.select(selection),
			(selection, event, row, root) => this.plugin.showFileMenu(selection, event, row, root, {
				onDeleted: (deletedPath, rootPath) => this.onPathDeleted(deletedPath, rootPath),
				confirmFolderDelete: (folderPath) => confirmAction(this.app, 'Delete folder',
					`Are you sure you want to delete "${path.basename(folderPath)}" and everything in it? It will be moved to the system trash.`, 'Delete'),
				confirmExternalLinkDelete: (linkPath) => confirmAction(this.app, 'Delete symbolic link',
					`Move the symbolic link "${linkPath}" outside the project to the system trash?`, 'Move to trash'),
				promptNewName: (kind, parentDir, submit) => promptForName(this.app, kind === 'file' ? 'New file' : 'New folder',
					`In ${path.join(path.basename(root), path.relative(root, parentDir))}`, 'Create', submit),
				onCreated: (createdPath, kind, rootPath) => this.onPathCreated(createdPath, kind, rootPath),
			}),
		);

		this.fileTree.setSearchRuntime(this.plugin.search);
		this.fileTree.setRepositories(this.plugin.repositories, () => this.observeRepositories(), dir => this.plugin.worktrees.roots(dir));
		this.fileTree.setIncludeWorktrees(this.plugin.settings.includeWorktrees);
		void this.fileTree.setExcludedFiles(this.plugin.settings.excludedFiles);

		this.registerDomEvent(treeSearch, 'input', () => {
			if (this.treeSearchTimer) window.clearTimeout(this.treeSearchTimer);
			this.treeSearchTimer = window.setTimeout(
				() => { void this.fileTree.search(treeSearch.value); },
				SEARCH_DEBOUNCE_MS,
			);
		});

		// Re-render when font size or hidden-file settings change.
		const settingsRef = this.plugin.settingsEvents.on('changed', () => {
			this.syncShortcuts();
			this.codePane.setShortcuts(this.plugin.settings.shortcuts);
			this.findInFiles?.close();
			this.everywhere?.close();
			this.clearSearchLsps();
			root.toggleClass('so-cursor-theme', this.plugin.settings.syntaxTheme === 'cursor-monokai');
			this.codePane.setFontOptions(this.plugin.settings.editorFontFamily, this.plugin.settings.editorFontLigatures);
			this.codePane.setFontSize(this.plugin.settings.fontSize);
			applySidebarFontSize();
			this.codePane.setTheme(this.plugin.settings.syntaxTheme);
			this.fileTree.setShowHidden(this.plugin.settings.showHidden);
			this.fileTree.setIncludeWorktrees(this.plugin.settings.includeWorktrees);
			void this.fileTree.setExcludedFiles(this.plugin.settings.excludedFiles);
			this.warmSearchIndex();
			this.changes.updateVisibility();
			this.observation?.updateScope(this.fileScope());
			this.syncNavigation();
		});
		this.register(() => this.plugin.settingsEvents.offref(settingsRef));

		const workspace = normalizeFolderWorkspace(this.plugin.settings.openedFolderPaths, this.plugin.settings.lastOpenedPath);
		this.workspaceSession.folders = workspace.paths;
		this.folderTabs.setFolders(this.workspaceSession.folders, workspace.activePath);
		if (workspace.activePath) await this.activateFolder(workspace.activePath);
		await this.plugin.explorerDock.attach({ view: this, sidebar, home: root, isClosed: () => this.closed });
	}

	/** Starts, restarts or stops language servers to match the settings. */
	private syncNavigation() {
		const s = this.plugin.settings;
		const key = (s.phpLsp || s.goLsp) && this.workspaceSession.activeFolder
			? [this.workspaceSession.activeFolder, s.phpLsp, s.goLsp, s.nodePath, s.intelephensePath, s.intelephenseLicence, s.goPath, s.goplsPath, s.includeWorktrees].join('\0') : '';
		if (key === this.lspKey) return;
		this.lspKey = key;
		this.codePane.setLsp(null);
		this.clearSearchLsps();
		this.languageNavigation?.dispose();
		const folderRequest = this.workspaceSession.folderEpoch;
		this.languageNavigation = key
			? new LspNavigation({
				app: this.app, runtime: this.plugin.languages,
				includeWorktrees: s.includeWorktrees,
				display: (filePath) => {
					if (this.closed || folderRequest !== this.workspaceSession.folderEpoch) return Promise.resolve(null);
					++this.workspaceSession.contentGeneration; this.codePane.rememberPosition(); return this.codePane.open(filePath);
				},
				beforeJump: () => this.codePane.rememberPosition(),
			}, navigationAdapters(s))
			: null;
		this.languageNavigation?.setWorkspaceRoot(this.workspaceSession.activeFolder);
		this.codePane.setLsp(this.languageNavigation);
	}

	async openFolderDialog() {
		try {
			const { remote } = window.require('electron') as { remote: ElectronRemote };
			const result = await remote.dialog.showOpenDialog({ properties: ['openDirectory', 'multiSelections'] });
			if (!result.canceled && !this.closed) await this.openFolders(result.filePaths);
		} catch { new Notice('Could not open the folder picker.'); }
	}

	/** Adds folders without replacing the existing workspace. */
	async openFolders(dirs: string[]) {
		const valid: string[] = [];
		for (const dir of dirs) {
			try {
				const real = await fs.promises.realpath(dir);
				if ((await fs.promises.stat(real)).isDirectory()) valid.push(real);
			} catch { new Notice(`Folder is unavailable: ${dir}`); }
		}
		if (this.closed || !valid.length) return;
		await this.workspaceController.open(valid);
	}

	private async persistFolders() {
		const { folders, activeFolder } = this.workspaceSession;
		const { openedFolderPaths, lastOpenedPath } = this.plugin.settings;
		if (activeFolder === lastOpenedPath && openedFolderPaths?.length === folders.length
			&& folders.every((folder, i) => folder === openedFolderPaths[i])) return;
		this.plugin.settings.openedFolderPaths = [...folders];
		this.plugin.settings.lastOpenedPath = activeFolder;
		await this.plugin.saveSettings();
	}

	private async closeFolder(dir: string) { await this.workspaceController.close(dir); }
	private activateFolder(dir: string) { return this.workspaceController.activate(dir); }

	private fileScope() {
		const { showHidden, includeWorktrees, excludedFiles } = this.plugin.settings;
		return new FileScope(this.workspaceSession.activeFolder, {
			showHidden, includeWorktrees, excludedFiles, worktreeRoots: this.indexedWorktrees,
		});
	}

	private async refreshObservedGit() {
		const root = this.workspaceSession.activeFolder;
		const owner = this.observation;
		if (!root || !owner) return;
		void this.codePane.refreshGitMarkers();
		// Refresh before expiry while keystrokes can still use the current topology.
		const worktrees = await this.plugin.worktrees.roots(root, false, 6_000);
		if (this.closed || root !== this.workspaceSession.activeFolder || this.observation !== owner) return;
		const changed = worktrees.length !== this.indexedWorktrees.length || worktrees.some((tree, i) => tree !== this.indexedWorktrees[i]);
		this.indexedWorktrees = worktrees;
		owner.updateScope(this.fileScope());
		if (changed) {
			this.plugin.search.invalidate(root);
			await this.fileTree.setWorktreeRoots(worktrees);
		}
		if (this.observation === owner && !this.closed) await this.changes.refresh();
	}

	private observeRepositories() {
		const contexts = [...this.fileTree.getRepositoryContexts()];
		if (this.changes.context) contexts.push(this.changes.context);
		if (this.editorRepository) contexts.push(this.editorRepository);
		this.observation?.setRepositories(contexts);
	}

	private startWatching() {
		this.stopWatching();
		const root = this.workspaceSession.activeFolder;
		if (!root || this.closed) return;
		const { repositories, worktrees, search } = this.plugin;
		const refresh = () => { void this.fileTree.refresh().catch(() => {}); };
		const reload = () => { void this.codePane.reloadIfChanged(); };
		this.observation = this.plugin.observations.open(this.fileScope(), {
			currentFile: () => this.codePane.getCurrentFile(),
			contentChanged: reload,
			pathsChanged: () => {
				search.invalidate(root);
				void search.warm(root, this.plugin.settings.includeWorktrees).catch(() => {});
				refresh();
			},
			gitChanged: () => { void this.refreshObservedGit(); },
			invalidateGit: (target, topology) => {
				if (target) repositories.invalidatePath(target);
				else repositories.invalidate();
				if (topology) {
					repositories.invalidateDiscovery();
					worktrees.clear();
					clearWorktreeCaches();
				}
			},
			poll: () => { void this.refreshObservedGit(); refresh(); reload(); },
		});
		this.observeRepositories();
	}

	private scheduleChangesRefresh() {
		this.plugin.repositories.invalidate();
		this.observation?.scheduleGit();
	}

	private stopWatching() {
		if (this.observation) this.plugin.observations.close(this.observation);
		this.observation = undefined;
	}

	private async locateCurrentFile() {
		const filePath = this.editorTabs.getActive()?.filePath ?? this.codePane.getCurrentFile();
		if (!filePath) { new Notice('Open a file first.'); return; }
		await this.revealInTree(filePath, 'Could not locate this file. Check hidden-file and worktree visibility.');
	}

	/** Clears the tree filter and reveals `target`, or shows `failure` when the tree hides it. */
	private async revealInTree(target: string, failure: string) {
		if (this.treeSearchTimer) window.clearTimeout(this.treeSearchTimer);
		this.treeSearchTimer = null;
		this.treeSearchInput.value = '';
		const section = this.treeSearchInput.closest('.so-section');
		section?.querySelector('.so-section-body')?.removeClass('so-section-body-hidden');
		section?.querySelector('.so-section-toggle')?.setAttribute('aria-expanded', 'true');
		section?.querySelector('.so-section-chevron')?.setText('▾');
		const request = this.workspaceSession.folderGeneration;
		if (!await this.fileTree.reveal(target) && !this.closed && request === this.workspaceSession.folderGeneration) {
			await this.fileTree.search('');
			new Notice(failure);
		}
	}

	/** Opens a new file and selects the new entry in the tree. */
	private async onPathCreated(createdPath: string, kind: NewEntryKind, rootPath: string): Promise<void> {
		this.plugin.search.invalidate(rootPath);
		if (this.closed || this.workspaceSession.activeFolder !== rootPath) return;
		// Refresh first: revealing alone re-reads the parent and would collapse its open subfolders.
		await this.fileTree.refresh();
		if (this.closed || this.workspaceSession.activeFolder !== rootPath) return;
		if (kind === 'file') await this.openTab({ filePath: createdPath, kind: 'code' });
		if (this.closed || this.workspaceSession.activeFolder !== rootPath) return;
		await this.revealInTree(createdPath, `${kind === 'file' ? 'File' : 'Folder'} created, but the tree hides it. Check hidden-file, excluded-file and worktree settings.`);
	}

	/** Forgets a trashed file, or every file inside a trashed folder, across tabs, history and folder sessions. */
	private async onPathDeleted(deletedPath: string, rootPath: string): Promise<void> {
		const removed = (filePath: string) => containsFile(deletedPath, filePath);
		this.plugin.search.invalidate(rootPath);
		this.workspaceSession.forget(removed);
		if (this.closed) return;
		this.codePane.forgetFile(deletedPath);
		this.plugin.persistDocumentRecovery();
		const activeTab = this.editorTabs.getActive();
		if (activeTab && removed(activeTab.filePath)) ++this.workspaceSession.contentGeneration;
		this.editorTabs.closeFile(deletedPath);
		// Folder tabs opened from inside a trashed folder no longer exist.
		for (const folder of this.workspaceSession.folders.filter((dir) => dir !== this.workspaceSession.activeFolder && removed(dir))) await this.closeFolder(folder);
		if (this.closed) return;
		const activeRoot = this.workspaceSession.activeFolder;
		await this.fileTree.refresh();
		if (this.closed || this.workspaceSession.activeFolder !== activeRoot) return;
		const active = this.editorTabs.getActive();
		this.changes.select(active ? { path: active.filePath, isDirectory: false }
			: this.fileTree.getSelectedPath() ?? { path: activeRoot, isDirectory: true });
	}

	private async closeContentIfEmpty() {
		if (this.editorTabs.getActive()) return;
		const transition = this.transitions.content();
		if (await this.codePane.suspend() === false) {
			const filePath = this.codePane.getCurrentFile();
			if (filePath) this.editorTabs.show({ filePath, kind: 'code' });
			return;
		}
		if (!transition.current() || this.editorTabs.getActive()) return;
		this.markdownPreview.clear(); this.pathLabel.setText('');
		this.updatePreviewToggle();
		this.changes.select(this.fileTree.getSelectedPath() ?? { path: this.workspaceSession.activeFolder, isDirectory: true });
	}

	private async openTab(tab: SourceTab) {
		if (this.plugin.explorerDock?.isDocked(this)) await this.app.workspace.revealLeaf(this.leaf);
		const target = this.workspaceSession.target(tab);
		if (target.kind === 'source' && target.mode === 'preview') {
			await this.showPreview(tab.filePath);
			return;
		}
		const transition = this.transitions.content();
		if (tab.kind === 'code') {
			this.codePane.rememberPosition();
			await this.codePane.open(tab.filePath);
			return;
		}
		if (await this.codePane.suspend() === false || !transition.current()) return;
		this.markdownPreview.clear();
		this.editorTabs.show(tab);
		this.updatePreviewToggle();
		this.changes.select({ path: tab.filePath, isDirectory: false });
		this.pathLabel.setText(path.relative(this.workspaceSession.activeFolder, tab.filePath) + ' (diff)');
		const diff = await getFileDiff(path.dirname(tab.filePath), tab.filePath);
		if (!transition.current()) return;
		renderDiff(this.rightPane, diff);
	}

	/** Records a file shown in the main pane, either as source or as a preview. */
	private fileShown(filePath: string) {
		this.workspaceSession.shown(filePath);
		this.pathLabel.setText(path.relative(this.workspaceSession.activeFolder, filePath) || filePath);
		this.editorTabs.show({ filePath, kind: 'code' });
		this.changes.select({ path: filePath, isDirectory: false });
		this.updatePreviewToggle();
	}

	private async showPreview(filePath: string) {
		const transition = this.transitions.content();
		if (await this.codePane.suspend() === false || !transition.current()) return false;
		this.fileShown(filePath);
		await this.markdownPreview.show(this.rightPane, filePath, () => transition.current());
		return transition.current();
	}

	private async toggleMarkdownPreview() {
		const active = this.editorTabs.getActive();
		if (this.closed || active?.kind !== 'code' || !isMarkdownFile(active.filePath)) return;
		const { previews } = this.workspaceSession;
		const preview = previews.has(active.filePath);
		if (!await this.codePane.prepareToLeave() || this.closed || this.editorTabs.getActive()?.filePath !== active.filePath) return;
		if (preview) previews.delete(active.filePath);
		else previews.add(active.filePath);
		await this.openTab(active);
	}

	private updatePreviewToggle() {
		const active = this.editorTabs.getActive();
		this.previewToggle.hidden = active?.kind !== 'code' || !isMarkdownFile(active.filePath);
		if (!active || this.previewToggle.hidden) return;
		const preview = this.workspaceSession.previews.has(active.filePath);
		this.previewToggle.setAttribute('aria-label', preview ? 'Show source' : 'Show preview');
		setIcon(this.previewToggle, preview ? 'file-code' : 'book-open');
	}

	private addToolbarButton(parent: HTMLElement, icon: string, label: string, callback: () => void) {
		const button = parent.createEl('button', { cls: 'so-search-icon-btn', attr: { 'aria-label': label } });
		setIcon(button, icon); this.registerDomEvent(button, 'click', callback);
	}

	/** Builds the filename index ahead of the first query for the active folder and worktree option. */
	private warmSearchIndex() {
		const root = this.workspaceSession.activeFolder;
		const include = this.plugin.settings.includeWorktrees;
		const key = root ? `${root}\0${include}` : '';
		if (this.closed || key === (this.warmedSearchKey ?? '')) return;
		this.warmedSearchKey = key;
		if (!root) return;
		void this.plugin.search.warm(root, include).catch(() => {
			// A query reports errors; speculative warming does not notify users.
		});
	}

	openFindInFiles() {
		if (this.closed) return;
		if (!this.workspaceSession.activeFolder) { new Notice('Open a folder first.'); return; }
		if (this.findInFiles) { this.findInFiles.focus(); return; }
		const root = this.workspaceSession.activeFolder;
		const context = { root, search: this.plugin.search, selectedPath: this.fileTree.getSelectedPath(), treeFocused: this.fileTree.hasFocus(),
			currentFile: this.codePane.getCurrentFile(), openFiles: this.editorTabs.captureState().tabs.filter((tab) => tab.kind === 'code').map((tab) => tab.filePath),
			showHidden: this.plugin.settings.showHidden, includeWorktrees: this.plugin.settings.includeWorktrees };
		this.everywhere?.close();
		this.findInFiles = new FindInFilesModal(this.app, context, this.plugin.settings, (match) => {
			void this.openSearchResult({ ...match, category: 'text', rootPath: root, id: 'find-result', name: match.text, detail: match.filePath })
				.catch(() => new Notice('Could not open this search result.'));
		}, (state) => { this.findStates.set(root, state); this.findInFiles = null; }, this.findStates.get(root));
		this.findInFiles.open();
	}

	openSearchEverywhere(tab: SearchTab = 'all') {
		if (this.closed) return;
		if (!this.workspaceSession.activeFolder) { new Notice('Open a folder first.'); return; }
		if (this.everywhere) { this.everywhere.setTab(tab); return; }
		this.findInFiles?.close();
		const actions: SearchAction[] = SourceObserverView.commands
			.filter(command => command.actionOrder !== undefined)
			.sort((a, b) => a.actionOrder! - b.actionOrder!)
			.map(({ id, name, run }) => ({ id, name, run: () => run(this) }));
		this.everywhere = new SearchEverywhereModal(this.app, {
			root: this.workspaceSession.activeFolder, search: this.plugin.search, roots: [...this.workspaceSession.folders], includeWorktrees: this.plugin.settings.includeWorktrees,
			showHidden: this.plugin.settings.showHidden, recentFiles: [...this.workspaceSession.recents], actions,
			symbols: (this.plugin.settings.phpLsp || this.plugin.settings.goLsp) ? (query, root) => this.searchSymbols(query, root) : undefined,
		}, tab, (result) => {
			void this.openSearchResult(result).catch(() => new Notice('Could not open this search result.'));
		}, (state) => { this.everywhereState = state; this.everywhere = null; }, this.plugin.settings, this.everywhereState);
		this.everywhere.open();
	}

	async openSourceLink(target: SourceTarget): Promise<boolean> {
		if (!target.line || !this.workspaceSession.folders.includes(target.rootPath)) return false;
		return this.openFileResult(target, () => this.workspaceSession.folders.includes(target.rootPath) && verifySourceTarget(target));
	}

	private async openSearchResult(result: EverywhereResult) {
		if (this.closed) return;
		if (result.action) { result.action.run(); return; }
		await this.openFileResult(result);
	}

	private async openFileResult(
		{ rootPath, filePath, line, column }: Partial<SourceTarget>,
		verify?: () => boolean,
	): Promise<boolean> {
		const state = this.workspaceSession;
		if (this.closed || !filePath) return false;
		if (rootPath && rootPath !== state.activeFolder && !await this.activateFolder(rootPath)) return false;
		const generation = state.folderGeneration;
		const current = () => !this.closed && generation === state.folderGeneration && (!rootPath || state.activeFolder === rootPath);
		if (!current()) return false;
		if (!line) await this.openTab({ filePath, kind: 'code' });
		else {
			if (this.plugin.explorerDock?.isDocked(this)) await this.app.workspace.revealLeaf(this.leaf);
			const canOpen = verify ? () => current() && verify() : current;
			if (!canOpen()) return false;
			++state.contentGeneration;
			if (!await this.codePane.openAt(filePath, line, column ?? 1, undefined, canOpen)) return false;
		}
		if (!current()) return false;
		this.codePane.focus();
		return true;
	}

	private clearSearchLsps() {
		for (const lsp of this.searchLsps.values()) lsp.dispose();
		this.searchLsps.clear();
	}

	private searchSymbols(query: string, root: string) {
		if (this.closed) return Promise.resolve([]);
		if (root === this.workspaceSession.activeFolder && this.languageNavigation) return this.languageNavigation.workspaceSymbols(query);
		let lsp = this.searchLsps.get(root);
		if (!lsp) {
			const s = this.plugin.settings;
			lsp = new LspNavigation({ app: this.app, runtime: this.plugin.languages, includeWorktrees: s.includeWorktrees,
				display: () => Promise.resolve(null), beforeJump: () => {} }, navigationAdapters(s));
			lsp.setWorkspaceRoot(root);
			this.searchLsps.set(root, lsp);
		}
		return lsp.workspaceSymbols(query);
	}

	openFiles() { this.openSearchEverywhere('files'); }

	private navigateEditor(action: 'jumpToDefinition' | 'findReferences') {
		const editor = this.codePane.getEditor();
		if (editor) this.languageNavigation?.[action](editor);
	}

	restartNavigation() { this.plugin.languages.restart(); this.lspKey = ''; this.syncNavigation(); }

	private showSymbols(document: boolean) {
		if (!document) { this.openSearchEverywhere('symbols'); return; }
		if (!this.languageNavigation) { new Notice('Enable language navigation in settings.'); return; }
		const file = this.codePane.getCurrentFile();
		if (!file || !this.languageNavigation.supports(file)) { new Notice('Open a source file first.'); return; }
		const folderRequest = this.workspaceSession.folderGeneration;
		new SymbolPicker(this.app, this.languageNavigation, file, (filePath, line, column) => {
			if (this.closed || folderRequest !== this.workspaceSession.folderGeneration) return;
			++this.workspaceSession.contentGeneration; void this.codePane.openAt(filePath, line, column).then(() => this.codePane.focus());
		}).open();
	}

	async onClose() {
		if (this.codePane && !await this.codePane.prepareToLeave()) this.plugin.persistDocumentRecovery();
		this.closed = true;
		await this.plugin.explorerDock?.detach(this);
		this.clearShortcuts?.();
		this.findInFiles?.close();
		++this.workspaceSession.folderGeneration;
		this.folderTabs?.dispose();
		this.fileTree?.dispose();
		this.workspaceSession.sessions.clear();
		this.everywhere?.close();
		this.clearSearchLsps();
		++this.workspaceSession.contentGeneration;
		this.stopWatching();
		if (this.treeSearchTimer) { window.clearTimeout(this.treeSearchTimer); this.treeSearchTimer = null; }
		this.codePane?.disposeView();
		this.languageNavigation?.dispose();
		this.languageNavigation = null;
	}
}
