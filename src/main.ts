import { Events, FileSystemAdapter, Notice, Platform, Plugin } from 'obsidian';
import * as path from 'path';
import { DEFAULT_SETTINGS, normalizeShortcuts, resolveSourceLink, SOURCE_LINK_ACTIONS, type CodeDockSettings } from './app/index.ts';
import { DesktopActions, LanguageConnection, type ElectronFileActions } from './desktop/index.ts';
import { DocumentStore } from './documents/index.ts';
import {
	activeExclusionPolicy, configureRipgrep, FileObservationRuntime, normalizeExcludedFiles,
	readDocumentText, setExcludedFiles, sourceDocumentIO,
} from './files/index.ts';
import { GitRepositoryStore, WorktreeDiscovery } from './git/index.ts';
import { LanguageRuntime } from './language/index.ts';
import {
	DocumentRecoveryJournal, EXPLORER_VIEW_TYPE, ExplorerDock, LanguageNotices,
	SourceExplorerView, CodeDockSettingTab, VaultNavigation,
} from './obsidian/index.ts';
import { SearchRuntime } from './search/index.ts';
import { createCodeMirrorEndpoint, showFileContextMenu, CodeDockView, VIEW_TYPE, type FileMenuOptions } from './ui/index.ts';

export default class CodeDockPlugin extends Plugin {
	settings!: CodeDockSettings;
	desktop = new DesktopActions(() => window.require('electron') as ElectronFileActions, Platform.isMacOS);
	settingsEvents = new Events();
	explorerDock!: ExplorerDock;
	observations = new FileObservationRuntime();
	repositories = new GitRepositoryStore();
	worktrees = new WorktreeDiscovery();
	search = new SearchRuntime((root, include) => this.worktrees.roots(root, include));
	documents = new DocumentStore(sourceDocumentIO, {
		saved: () => this.persistDocumentRecovery(),
		failed: () => {
			this.persistDocumentRecovery();
			new Notice('Could not save detached source edits; recovery is retained.');
		},
		conflict: () => Promise.resolve('cancel'),
	}, () => this.persistDocumentRecovery());
	private languageNotices = new LanguageNotices();
	languages = new LanguageRuntime((spec, events) => new LanguageConnection(
		spec.root, spec.adapter, spec.includeWorktrees, events, createCodeMirrorEndpoint(spec, events, readDocumentText),
	), event => this.languageNotices.handle(event));
	private recovery?: DocumentRecoveryJournal;

	showFileMenu(selection: Parameters<typeof showFileContextMenu>[0], event: MouseEvent | KeyboardEvent,
		row: HTMLElement, root: string, options: FileMenuOptions = {}) {
		showFileContextMenu(selection, event, row, root, options, { desktop: this.desktop, vault: new VaultNavigation(this.app) });
	}

	async onload() {
		await this.loadSettings();
		const adapter = this.app.vault.adapter;
		if (adapter instanceof FileSystemAdapter) {
			this.recovery = new DocumentRecoveryJournal(path.join(adapter.getBasePath(), this.app.vault.configDir, 'plugins', this.manifest.id, 'unsaved-documents.json'));
			try {
				const recovered = this.recovery.read();
				this.documents.restore(recovered);
				if (recovered.length) new Notice(`Recovered unsaved edits for ${recovered.length} file(s). Open those source files to review them.`);
			} catch { new Notice('Could not read document recovery. The journal was left intact.'); }
		}
		this.explorerDock = new ExplorerDock(this.app, () => this.settings.replaceFileExplorer);
		this.registerView(EXPLORER_VIEW_TYPE, (leaf) => new SourceExplorerView(leaf, () => { void this.activateView(); }));

		this.registerView(VIEW_TYPE, (leaf) => new CodeDockView(leaf, this));
		this.registerEvent(this.app.workspace.on('active-leaf-change', (leaf) => { void this.explorerDock.setActiveLeaf(leaf); }));

		for (const action of SOURCE_LINK_ACTIONS) {
			// Obsidian throws when another enabled plugin, such as the original Source Observer, owns the action.
			try { this.registerObsidianProtocolHandler(action, params => this.openSourceLink(params)); }
			catch (error) { console.warn(`Code Dock could not register obsidian://${action}`, error); }
		}

		this.addRibbonIcon('code-2', 'Code dock', () => { void this.activateView(); });

		this.addCommand({ id: 'open', name: 'Open', callback: () => { void this.activateView(); } });
		for (const { id, name, palette, run } of CodeDockView.commands) {
			if (palette) this.addCommand({ id, name, callback: () => { void this.withView(run); } });
		}

		this.addSettingTab(new CodeDockSettingTab(this.app, this));
		this.app.workspace.onLayoutReady(() => { void this.explorerDock.update(); });
	}

	persistDocumentRecovery() {
		try { this.recovery?.write(this.documents.recoveries()); }
		catch { new Notice('Could not retain unsaved edits. Keep the source view open and save them before closing.'); }
	}

	onunload() {
		this.persistDocumentRecovery();
		this.documents.stop();
		this.observations.dispose();
		this.search.dispose();
		void this.languages.dispose().catch(error => console.error('Code Dock language shutdown failed', error));
		this.languageNotices.dispose();
		this.repositories.dispose();
		this.worktrees.dispose();
		void this.explorerDock.dispose();
	}

	async activateView() {
		const { workspace } = this.app;
		const [existing] = workspace.getLeavesOfType(VIEW_TYPE);

		const leaf = existing ?? workspace.getLeaf('tab');
		if (!existing) await leaf.setViewState({ type: VIEW_TYPE, active: true });
		await workspace.revealLeaf(leaf);
		await this.explorerDock.activate(leaf.view);
		return leaf.view;
	}

	private async openSourceLink(params: Record<string, string>) {
		try {
			const target = resolveSourceLink(params, this.app.vault.getName(), this.settings);
			if (!target) {
				new Notice('Invalid source link. Check the file, position and open folders.');
				return;
			}
			const view = await this.activateView();
			if (view instanceof CodeDockView && await view.openSourceLink(target)) return;
		} catch { /* Report navigation failures without exposing local paths. */ }
		new Notice('Could not open this source location.');
	}

	private async withView(action: (view: CodeDockView) => void) {
		const view = await this.activateView();
		if (view instanceof CodeDockView) action(view);
	}

	async loadSettings() {
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			(await this.loadData()) as Partial<CodeDockSettings>,
		);
		// Older data.json files carry a search mode key the plugin no longer reads.
		delete (this.settings as { searchMode?: unknown }).searchMode;
		this.settings.shortcuts = normalizeShortcuts(this.settings.shortcuts);
		this.settings.replaceFileExplorer = this.settings.replaceFileExplorer === true;
		this.settings.excludedFiles = normalizeExcludedFiles(this.settings.excludedFiles);
		this.settings.ripgrepPath = typeof this.settings.ripgrepPath === 'string' ? this.settings.ripgrepPath.trim() : '';
		this.applySearchSettings();
	}

	private applySearchSettings() {
		configureRipgrep(this.settings.ripgrepPath);
		setExcludedFiles(this.settings.excludedFiles);
		this.search.setPolicy(activeExclusionPolicy());
	}

	async saveSettings() {
		this.applySearchSettings();
		await this.saveData(this.settings);
		this.settingsEvents.trigger('changed');
		await this.explorerDock.update();
	}
}
