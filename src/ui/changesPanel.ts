import { type Component, setIcon } from 'obsidian';
import * as path from 'path';
import type { ChangedFile, RepositoryContext } from '../git/index.ts';
import type { WorkspaceSession } from '../workspace/index.ts';
import type { PluginContext } from './PluginContext.ts';
import { buildSection } from './sidebarSection.ts';
import { addVerticalSplitter } from './verticalSplitter.ts';

interface Selection { path: string; isDirectory: boolean }
interface PanelEvents {
	closed(): boolean;
	refreshTree(): void;
	contextChanged(): void;
	openDiff(filePath: string): void;
	deleted: (filePath: string, root: string) => Promise<void>;
}

/** Keeps the last good rows visible while a new selection resolves. */
export class ChangesPanel {
	private section!: HTMLElement;
	private splitter!: HTMLElement;
	private toggle!: HTMLButtonElement;
	private filter!: HTMLInputElement;
	private rows!: HTMLElement;
	private counts!: HTMLElement;
	private errorLabel!: HTMLElement;
	private error: string | null = null;
	private snapshot: readonly ChangedFile[] = [];
	private selection: Selection | null = null;
	private request = 0;
	private repository: RepositoryContext | null = null;

	constructor(
		private readonly plugin: Pick<PluginContext, 'repositories' | 'settings' | 'saveSettings' | 'showFileMenu'>,
		private readonly session: WorkspaceSession,
		private readonly events: PanelEvents,
	) {}

	get query() { return this.filter.value; }
	get context() { return this.repository; }
	get root() { return this.repository?.root ?? ''; }

	mount(owner: Component, sections: HTMLElement) {
		this.splitter = addVerticalSplitter(owner, sections, { label: 'Resize Git changes', sizeProperty: '--so-git-size',
			fromBottom: true, initial: 0, minLast: 80, minRatio: 0, maxRatio: 100 });
		const { section, body, searchInput, headerRight } = buildSection(owner, sections, 'Changes');
		section.addClass('so-git-section');
		this.filter = searchInput;

		const refreshBtn = headerRight.createEl('button', {
			cls: 'so-search-icon-btn',
			attr: { 'aria-label': 'Refresh changes' },
		});
		setIcon(refreshBtn, 'refresh-cw');
		owner.registerDomEvent(refreshBtn, 'click', (e) => {
			e.stopPropagation();
			this.plugin.repositories.invalidate();
			void this.refresh();
		});

		this.section = section;
		this.toggle = headerRight.createEl('button', { cls: 'so-search-icon-btn', attr: { 'aria-label': 'Hide Git changes' } });
		owner.registerDomEvent(this.toggle, 'click', () => {
			this.plugin.settings.gitPanelHidden = !this.plugin.settings.gitPanelHidden;
			void this.plugin.saveSettings();
		});
		this.updateVisibility();

		this.counts = headerRight.createDiv({ cls: 'so-section-counts' });
		this.errorLabel = body.createDiv({ cls: 'so-changes-empty' });
		this.errorLabel.hidden = true;
		this.rows = body.createDiv({ cls: 'so-changes' });
		owner.registerDomEvent(searchInput, 'input', () => this.renderChanges(this.query));
	}

	reset(query = '') {
		this.request++;
		this.selection = null;
		this.filter.value = query;
		this.filter.toggleClass('so-search-input-hidden', !query);
		this.present(null, [], null);
	}

	select(selection: Selection) {
		if (this.selection?.path === selection.path && this.selection.isDirectory === selection.isDirectory) return;
		this.selection = selection;
		void this.refresh();
	}

	async refresh() {
		const { activeFolder, folderGeneration } = this.session;
		if (!activeFolder) return;
		this.events.refreshTree();
		const request = ++this.request;
		const current = () => !this.events.closed() && request === this.request &&
			folderGeneration === this.session.folderGeneration && activeFolder === this.session.activeFolder;
		const selected = this.selection ?? { path: activeFolder, isDirectory: true };
		const discovery = await this.plugin.repositories.resolve(selected.path, selected.isDirectory);
		if (!current()) return;
		if (discovery.state === 'error') return this.present(this.context, this.snapshot, discovery.error);
		if (discovery.state !== 'ready') return this.present(null, [], null);

		const { context } = discovery;
		const snapshot = await this.plugin.repositories.read(context);
		if (!current()) return;
		if (snapshot.state === 'ready') return this.present(context, snapshot.changes, null);
		const previous = snapshot.lastGood?.changes ?? (context.root === this.root ? this.snapshot : []);
		this.present(context, previous, snapshot.state === 'error' ? snapshot.error : null);
	}

	private present(context: RepositoryContext | null, changes: readonly ChangedFile[], error: string | null) {
		const redraw = this.root !== (context?.root ?? '') || (!changes.length && !!this.error !== !!error) ||
			changes.length !== this.snapshot.length || changes.some(({ file, code }, i) =>
				file !== this.snapshot[i]?.file || code !== this.snapshot[i]?.code);
		this.repository = context;
		this.events.contextChanged();
		this.error = error;
		this.errorLabel.hidden = !error;
		this.errorLabel.setText(error ? 'Git status unavailable' : '');
		this.errorLabel.title = error ?? '';
		this.updateVisibility();
		if (!redraw) return;
		this.snapshot = changes;
		this.updateChangeCounts();
		this.renderChanges(this.query);
	}

	updateVisibility() {
		const hidden = this.plugin.settings.gitPanelHidden;
		this.section.hidden = !this.context && !this.error;
		this.splitter.hidden = this.section.hidden || hidden;
		this.section.toggleClass('so-git-collapsed', hidden);
		this.toggle.setAttribute('aria-label', hidden ? 'Restore Git changes' : 'Hide Git changes');
		this.toggle.title = hidden ? 'Restore Git changes' : 'Hide Git changes';
		setIcon(this.toggle, hidden ? 'panel-bottom-open' : 'panel-bottom-close');
	}

	private updateChangeCounts() {
		this.counts.empty();
		for (const [kind, pattern] of [['new', /[A?]/], ['modified', /M/], ['deleted', /D/]] as const) {
			const count = this.snapshot.filter(change => pattern.test(change.code)).length;
			if (count) this.counts.createSpan({ cls: 'so-count-badge so-count-' + kind, text: String(count) });
		}
	}

	private renderChanges(query: string) {
		this.rows.empty();
		const needle = query.toLowerCase();
		const filtered = needle.trim() ? this.snapshot.filter(cf => cf.file.toLowerCase().includes(needle)) : this.snapshot;
		if (!filtered.length) {
			if (this.error) return;
			const text = query ? 'No results' : this.context ? 'No changes' : 'Not a git repository';
			this.rows.createEl('span', { cls: 'so-changes-empty', text });
			return;
		}
		for (const cf of filtered) this.renderChangeRow(cf);
	}

	private renderChangeRow(cf: ChangedFile) {
		const root = this.root;
		const row = this.rows.createDiv({ cls: 'so-change-row' });

		const badge = row.createSpan({ cls: 'so-change-badge' });
		badge.setText(cf.code.trim());
		if (cf.code.includes('M')) badge.addClass('so-badge-modified');
		else if (cf.code.includes('A') || cf.code.includes('?')) badge.addClass('so-badge-added');
		else if (cf.code.includes('D')) badge.addClass('so-badge-deleted');

		const label = row.createSpan({ cls: 'so-change-file', text: path.basename(cf.file) });
		// Basenames collide across directories — show the relative dir as context.
		const dir = path.dirname(cf.file);
		if (dir && dir !== '.') label.createSpan({ cls: 'so-change-dir', text: ` ${dir}/` });
		row.title = cf.file;
		const filePath = path.isAbsolute(cf.file) ? cf.file : path.join(root, cf.file);
		row.addEventListener('contextmenu', (event) => {
			if (this.events.closed() || root !== this.root) return;
			event.preventDefault();
			event.stopPropagation();
			this.plugin.showFileMenu({ path: filePath, isDirectory: false }, event, row, root, {
				onDeleted: this.events.deleted,
			});
		});

		row.addEventListener('click', () => {
			if (this.events.closed() || root !== this.root) return;
			this.events.openDiff(filePath);
		});
	}
}
