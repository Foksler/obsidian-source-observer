import { FileObservationRuntime, nodeObservationEnvironment } from '../src/files/FileObservation.ts';
import { GitRepositoryStore } from '../src/git/GitRepositoryStore.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';

const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'so-folder-switching-')));
const bundlePath = path.join(tempDir, 'view.mjs');
await build({
	stdin: {
		contents: `export { SourceObserverView } from './src/ui/view.ts';`,
		resolveDir: process.cwd(),
		sourcefile: 'folder-switching-test-entry.ts',
	},
	bundle: true,
	packages: 'external',
	platform: 'node',
	format: 'esm',
	outfile: bundlePath,
	plugins: [{
		name: 'folder-switch-test-shims',
		setup(buildApi) {
			buildApi.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'obsidian-shim', namespace: 'folder-test' }));
			buildApi.onLoad({ filter: /.*/, namespace: 'folder-test' }, () => ({ contents: `
				export class ItemView { app = {}; }
				export class WorkspaceLeaf {}
				export class Notice { constructor() {} }
				export class Scope {
					handlers = new Map();
					register(modifiers, key, run) {
						const binding = [...modifiers, key].join('+');
						this.handlers.set(binding, run);
						return binding;
					}
					unregister(binding) { this.handlers.delete(binding); }
				}
				export const Platform = { isMacOS: false };
				export class Component { load() {} unload() {} }
				export class Modal {}
				export function setIcon() {}
			`, loader: 'js' }));

			const stubs = {
				'./findInFilesModal':'export class FindInFilesModal {}',
 './renderDiff':'export function renderDiff(){}',
 './fileTree': 'export class FileTree {}',
				'./fileContextMenu': 'export function showFileContextMenu() {}',
				'./confirmModal': 'export function confirmAction() { return Promise.resolve(false); } export function chooseDocumentConflict() { return Promise.resolve("cancel"); }',
				'./nameModal': 'export function promptForName() { return Promise.resolve(false); }',
				'./codePane': 'export class CodePane {}',
				'./editorTabs': 'export class EditorTabs {}',
				'./folderTabs': 'export class FolderTabs {}',
				'./symbolPicker': 'export class SymbolPicker {}',
				'./searchEverywhereModal': 'export class SearchEverywhereModal {}',
				'../obsidian/index': `
					export class MarkdownPreview {} export const EXPLORER_VIEW_TYPE='source-observer-explorer';
					export function isMarkdownFile(filePath) { return filePath.endsWith('.md'); }
				`,
				'./lspNavigation': `
					export class LspNavigation {
						constructor(options, adapters) { this.options = options; this.adapters = adapters; this.disposed = false; }
						setWorkspaceRoot(root) { this.root = root; }
						dispose() { this.disposed = true; }
					}
					export function navigationAdapters(settings) { return ['php', 'go'].filter((id) => settings[id + 'Lsp']); }
				`,
				'../search/index': `
					export function getRegisteredWorktrees(root) { return globalThis.__folderSwitchHarness.worktrees(root); }
					export function invalidateFileIndex(root) { globalThis.__folderSwitchHarness.invalidated = root; }
					export function warmFileIndex() { return Promise.resolve(); }
				`,
				'../git/index': `
					export async function getGitRoot(root) {
						const harness = globalThis.__folderSwitchHarness;
						return await harness.isGitRepo(root) ? harness.gitRoots.get(root) ?? root : null;
					}
					export function getChangedFiles(root) { return globalThis.__folderSwitchHarness.getChangedFiles(root); }
					export function getFileDiff() { return Promise.resolve(''); }
					export function clearWorktreeCaches() {} export function findLanguageWorktrees(){return Promise.resolve([]);}
				`,
			};
			buildApi.onResolve({ filter: /^\.\.?\// }, (args) => stubs[args.path.replace(/\.ts$/, '')]
				? { path: args.path.replace(/\.ts$/, ''), namespace: 'folder-test-stub' }
				: null);
			buildApi.onLoad({ filter: /.*/, namespace: 'folder-test-stub' }, (args) => ({
				contents: stubs[args.path], loader: 'js',
			}));
		},
	}],
});
const { SourceObserverView } = await import(pathToFileURL(bundlePath).href);

test.after(async () => rm(tempDir, { recursive: true, force: true }));

function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

function fakeElement() {
	return {
		value: '',
		children: [], scrollTop: 0, emptyCalls: 0,
		empty() { this.children = []; this.scrollTop = 0; this.emptyCalls++; },
		setText() {}, setAttribute() {},
		toggleClass() {}, addClass() {}, addEventListener() {},
		createEl() { const child = fakeElement(); this.children.push(child); return child; },
		createSpan() { return this.createEl(); },
		createDiv() { return this.createEl(); },
	};
}

function setupView(activePath, paths = [activePath]) {
	const harness = {
		worktreeCalls: [],
		warmed: [],
		treeCalls: [],
		watchRoots: [],
		gitStarted: [],
		worktreeResult: new Map(),
		treeResult: new Map(),
		gitResult: new Map(),
		gitRoots: new Map(),
		changedResult: new Map(),
		worktrees(root) { this.worktreeCalls.push(root); return this.worktreeResult.get(root)?.promise ?? Promise.resolve([]); },
		loadTree(root) { this.treeCalls.push(root); return this.treeResult.get(root)?.promise ?? Promise.resolve(); },
		isGitRepo(root) {
			this.gitStarted.push(root);
			return this.gitResult.get(root)?.promise ?? Promise.resolve(true);
		},
		getChangedFiles(root) { this.changesRoot = root; return this.changedResult.get(root)?.promise ?? Promise.resolve([]); },
	};
	globalThis.__folderSwitchHarness = harness;
	globalThis.window = {
		clearTimeout() {},
		clearInterval() {},
		setInterval() { return 1; },
	};

	const plugin = {
  observations:new FileObservationRuntime(),
  search:{invalidate(root){harness.invalidated=root;},warm(root,include){harness.warmed.push([root,include]);return Promise.resolve();}},
  worktrees:{roots:root=>harness.worktrees(root),clear(){}},
  repositories:{
   async resolve(target){const root=await harness.isGitRepo(target)?harness.gitRoots.get(target)??target:null;return root?{state:'ready',context:{root,gitDir:path.join(root,'.git'),commonDir:path.join(root,'.git')}}:{state:'outside'};},
   async read(context){return {state:'ready',context,revision:1,changes:await harness.getChangedFiles(context.root)};},
   invalidate(){},invalidatePath(){},invalidateDiscovery(){},
  },
		settings: {
			openedFolderPaths: [...paths], lastOpenedPath: activePath,
			includeWorktrees: false, showHidden: false, gitPanelHidden: false, excludedFiles: [],
			phpLsp: false, nodePath: '', intelephensePath: '', intelephenseLicence: '',
		},
		savedSettingsCount: 0,
		persistDocumentRecovery() {},
		async saveSettings() { this.savedSettingsCount++; },
	};
	const codePane = {
		state: { name: activePath, currentPath: null, location: null },
		restored: [], opened: [],
		captureSession() { return structuredClone(this.state); },
		restoreSession(session) {
			this.restored.push(structuredClone(session));
			this.state = session ? structuredClone(session) : { name: 'fresh', currentPath: null, location: null };
		},
		restorePreparedSession(session) {this.restoreSession(session);return true;},
		async open(filePath) { this.opened.push(filePath); this.state.currentPath = filePath; },
		async prepareToLeave() { return true; }, disposeView() {}, suspend() {}, rememberPosition() {}, async openAt() {}, getCurrentFile() { return this.state.currentPath; },
		markerChecks: 0, refreshGitMarkers() { this.markerChecks++; },
		diskChecks: 0, async reloadIfChanged() { this.diskChecks++; },
	};
	const editorTabs = {
		state: { tabs: [], active: null }, restored: [],
		captureState() { return structuredClone(this.state); },
		restoreState(state) {
			this.restored.push(structuredClone(state));
			this.state = state ? structuredClone(state) : { tabs: [], active: null };
		},
		getActive() { return this.state.active ? structuredClone(this.state.active) : null; },
		show(tab) {
			if (!this.state.tabs.some((entry) => entry.kind === tab.kind && entry.filePath === tab.filePath)) this.state.tabs.push(structuredClone(tab));
			this.state.active = structuredClone(tab);
		},
	};
	const view = new SourceObserverView({}, plugin);
	const fileTree = {
		getRepositoryContexts() { return []; },
		async refreshGitStatus() {},
		async loadPath(root) { return harness.loadTree(root); },
		async search() {}, async refresh() {}, setIncludeWorktrees() {}, setShowHidden() {}, dispose() {},
	};
	Object.assign(view.workspaceSession, { activeFolder: activePath, folders: [...paths] });
	Object.assign(view, {
		app: { vault: { configDir: '.obsidian' } },
		closed: false,
		codePane,
		editorTabs,
		fileTree,
		markdownPreview: {
			shown: [], cleared: 0,
			async show(container, filePath, isCurrent) { if (isCurrent()) this.shown.push(filePath); },
			clear() { this.cleared++; },
		},
		previewToggle: fakeElement(),
		folderTabs: { setFolders() {}, dispose() {} },
		pathLabel: fakeElement(),
		treeSearchInput: fakeElement(),
		indexedWorktrees: [],
		treeSearchTimer: null,
		languageNavigation: null,
		lspKey: '',
		stopWatching() {},
		startWatching() { harness.watchRoots.push(this.workspaceSession.activeFolder); },
		syncNavigation() {},
		registerInterval(id) { return id; },
	});
	Object.assign(view.changes, {
		rows: fakeElement(), counts: fakeElement(), section: fakeElement(), toggle: fakeElement(),
		splitter: fakeElement(), filter: fakeElement(), errorLabel: fakeElement(),
	});
	return { view, harness, codePane, editorTabs };
}

test('trash completion cleans active/saved tabs and recent files; delayed refresh does not change a new folder', async () => {
 const { view, harness, codePane, editorTabs } = setupView('/one', ['/one', '/two']);
 const deleted = '/one/delete.ts', kept = '/one/keep.ts';
 view.workspaceSession.recents = [deleted, kept];
 const location = { filePath: deleted, pos: 1, scrollTop: 0 };
 const session = { tabs: { tabs: [{ filePath: deleted, kind: 'code' }, { filePath: kept, kind: 'code' }], active: { filePath: deleted, kind: 'code' } },
  editor: { currentPath: deleted, currentLocation: location, fileLocations: [location], history: [location], forwardHistory: [location] } };
 view.workspaceSession.sessions.set('/one', session);
 codePane.forgetFile = file => { harness.forgotten = file; };
 editorTabs.closeFile = file => { harness.closedFile = file; };
 editorTabs.state.active = { filePath: deleted, kind: 'diff' };
 const refresh = deferred(); let refreshes = 0, gitUpdates = 0;
 view.fileTree.refresh = () => { refreshes++; return refresh.promise; };
 view.changes.select = () => { gitUpdates++; };
 const deletion = view.onPathDeleted(deleted, '/one');
 assert.equal(harness.invalidated, '/one');
 assert.equal(harness.forgotten, deleted); assert.equal(harness.closedFile, deleted);
 assert.equal(view.workspaceSession.contentGeneration, 1); assert.equal(refreshes, 1);
 assert.deepEqual(view.workspaceSession.recents, [kept]);
 assert.deepEqual(session.tabs, { tabs: [{ filePath: kept, kind: 'code' }], active: { filePath: kept, kind: 'code' } });
 assert.deepEqual(session.editor, { currentPath: null, currentLocation: null, fileLocations: [], history: [], forwardHistory: [] });
 view.workspaceSession.activeFolder = '/two'; refresh.resolve(); await deletion;
 assert.equal(gitUpdates, 0);
});

test('trashing a folder closes tabs, history and folder tabs for everything inside it', async () => {
 const { view, codePane, editorTabs } = setupView('/one', ['/one', '/one/nested', '/two']);
 view.workspaceSession.recents = ['/one/gone/a.ts', '/one/gone-sibling.ts', '/one/keep.ts'];
 view.workspaceSession.previews = new Set(['/one/gone/readme.md', '/one/keep.md']);
 const location = (filePath) => ({ filePath, pos: 1, scrollTop: 0 });
 const session = { tabs: { tabs: [{ filePath: '/one/gone/a.ts', kind: 'code' }, { filePath: '/one/keep.ts', kind: 'code' }], active: { filePath: '/one/gone/a.ts', kind: 'code' } },
  editor: { currentPath: '/one/gone/a.ts', currentLocation: location('/one/gone/a.ts'), fileLocations: [location('/one/gone/a.ts'), location('/one/keep.ts')],
   history: [location('/one/gone/b.ts')], forwardHistory: [] } };
 view.workspaceSession.sessions.set('/two', session);
 const forgotten = [], closed = [];
 codePane.forgetFile = (target) => forgotten.push(target);
 editorTabs.closeFile = (target) => closed.push(target);
 editorTabs.state.active = { filePath: '/one/gone/a.ts', kind: 'code' };
 view.changes.select = () => {};
 await view.onPathDeleted('/one/gone', '/one');
 assert.deepEqual(view.workspaceSession.recents, ['/one/gone-sibling.ts', '/one/keep.ts']);
 assert.deepEqual([...view.workspaceSession.previews], ['/one/keep.md']);
 assert.deepEqual(session.tabs, { tabs: [{ filePath: '/one/keep.ts', kind: 'code' }], active: { filePath: '/one/keep.ts', kind: 'code' } });
 assert.deepEqual(session.editor, { currentPath: null, currentLocation: null, fileLocations: [location('/one/keep.ts')], history: [], forwardHistory: [] });
 assert.deepEqual(forgotten, ['/one/gone']); assert.deepEqual(closed, ['/one/gone']);
 assert.equal(view.workspaceSession.contentGeneration, 1);
 assert.deepEqual(view.workspaceSession.folders, ['/one', '/one/nested', '/two']);
 await view.onPathDeleted('/one/nested', '/one');
 assert.deepEqual(view.workspaceSession.folders, ['/one', '/two']);
});

test('a created file opens after the tree refresh and is revealed; a folder is only revealed; a folder switch stops both', async () => {
 const { view, harness, codePane } = setupView('/one', ['/one', '/two']);
 const steps = [];
 view.workspaceSession.recents = [];
 view.changes.select = () => {};
 view.updatePreviewToggle = () => {};
 view.treeSearchInput.closest = () => null;
 view.fileTree.refresh = async () => { steps.push('refresh'); };
 view.fileTree.reveal = async value => { steps.push(['reveal', value]); return true; };
 await view.onPathCreated('/one/src/New.php', 'file', '/one');
 assert.equal(harness.invalidated, '/one');
 assert.deepEqual(codePane.opened, ['/one/src/New.php']);
 assert.deepEqual(steps, ['refresh', ['reveal', '/one/src/New.php']]);
 steps.length = 0;
 await view.onPathCreated('/one/src/made', 'folder', '/one');
 assert.deepEqual(codePane.opened, ['/one/src/New.php']);
 assert.deepEqual(steps, ['refresh', ['reveal', '/one/src/made']]);
 steps.length = 0;
 const refresh = deferred();
 view.fileTree.refresh = () => { steps.push('refresh'); return refresh.promise; };
 const creation = view.onPathCreated('/one/Late.php', 'file', '/one');
 view.workspaceSession.activeFolder = '/two'; refresh.resolve(); await creation;
 assert.deepEqual(steps, ['refresh']);
 assert.deepEqual(codePane.opened, ['/one/src/New.php']);
});

test('trash completion refreshes Git from the surviving selection without cancelling an unrelated diff', async () => {
 const { view, editorTabs, codePane } = setupView('/one');
 view.workspaceSession.recents = []; codePane.forgetFile = () => {}; editorTabs.closeFile = () => {};
 editorTabs.state.active = { filePath: '/one/keep.ts', kind: 'diff' };
 let selection;
 view.changes.select = value => { selection = value; };
 await view.onPathDeleted('/one/delete.ts', '/one');
 assert.deepEqual(selection, { path: '/one/keep.ts', isDirectory: false });
 assert.equal(view.workspaceSession.contentGeneration, 0);
});

test('filesystem creation events refresh the active tree even in a non-Git folder', async (t) => {
	const root = await mkdtemp(path.join(tempDir, 'watch-'));
	const { view } = setupView(root);
	globalThis.window.setTimeout = setTimeout;
	globalThis.window.clearTimeout = clearTimeout;
	view.stopWatching = () => SourceObserverView.prototype.stopWatching.call(view);
	const refreshed = deferred();
	view.fileTree.refresh = async () => refreshed.resolve(view.workspaceSession.activeFolder);
	t.after(() => view.stopWatching());
	SourceObserverView.prototype.startWatching.call(view);
	assert.ok(view.observation.watchers.length > 0);
	// macOS subscribes to FSEvents asynchronously, especially while other test files build bundles.
	if (process.platform === 'darwin') await new Promise(resolve => setTimeout(resolve, 100));
	await mkdir(path.join(root, 'created-after-opening'));
	let timeout;
	try {
		assert.equal(await Promise.race([refreshed.promise, new Promise((_, reject) => {
			timeout = setTimeout(() => reject(new Error('Tree did not refresh after directory creation')), 3000);
		})]), root);
	} finally { clearTimeout(timeout); }
});

test('Markdown preview toggles inside its code tab and is restored after a folder switch', async () => {
	const a = '/tmp/source-observer-folder-a', b = '/tmp/source-observer-folder-b';
	const readme = `${a}/README.md`;
	const { view, codePane, editorTabs } = setupView(a, [a, b]);
	view.workspaceSession.recents = [];
	editorTabs.state = { tabs: [{ filePath: `${a}/A.php`, kind: 'code' }], active: { filePath: `${a}/A.php`, kind: 'code' } };
	await view.toggleMarkdownPreview();
	assert.equal(view.workspaceSession.previews.size, 0);
	editorTabs.state = { tabs: [{ filePath: readme, kind: 'code' }], active: { filePath: readme, kind: 'code' } };
	await view.toggleMarkdownPreview();
	assert.deepEqual(view.markdownPreview.shown, [readme]);
	assert.deepEqual(editorTabs.state.tabs, [{ filePath: readme, kind: 'code' }]);
	assert.equal(view.previewToggle.hidden, false);
	await view.activateFolder(b);
	await view.activateFolder(a);
	assert.deepEqual(view.markdownPreview.shown, [readme, readme]);
	assert.deepEqual(codePane.opened, []);
	await view.toggleMarkdownPreview();
	assert.deepEqual(codePane.opened, [readme]);
	assert.equal(view.workspaceSession.previews.has(readme), false);
});

test('backup polling refreshes the tree and the open file when filesystem events are missed', async t => {
	const { view, codePane } = setupView('/tmp/so-poll-a', ['/tmp/so-poll-a', '/tmp/so-poll-b']);
	view.startWatching=()=>SourceObserverView.prototype.startWatching.call(view);
 view.stopWatching=()=>SourceObserverView.prototype.stopWatching.call(view);
 t.after(()=>view.stopWatching());
	let poll;
	const open = view.plugin.observations.open.bind(view.plugin.observations);
	view.plugin.observations.open = (scope, callbacks) => open(scope, callbacks, {
		...nodeObservationEnvironment, every(callback) { poll = callback; return () => {}; },
	});
	await view.activateFolder('/tmp/so-poll-b');
	let refreshes = 0;
	view.fileTree.refresh = async () => { refreshes++; };
	codePane.diskChecks = 0;
	poll();
	assert.equal(refreshes, 1);
	assert.equal(codePane.diskChecks, 1);
	assert.equal(codePane.markerChecks, 1);
});

test('reselecting the folder during Git discovery keeps polling after EMFILE', async t => {
	const root = '/tmp/so-poll-b';
	const { view, harness } = setupView('/tmp/so-poll-a', ['/tmp/so-poll-a', root]);
	view.startWatching = () => SourceObserverView.prototype.startWatching.call(view);
	view.stopWatching = () => SourceObserverView.prototype.stopWatching.call(view);
	t.after(() => view.stopWatching());
	let poll;
	const open = view.plugin.observations.open.bind(view.plugin.observations);
	view.plugin.observations.open = (scope, callbacks) => open(scope, callbacks, {
		...nodeObservationEnvironment,
		watch(_target, _recursive, _changed, failed) {
			// On macOS fs.watch can return a handle before emitting its error.
			queueMicrotask(() => failed(Object.assign(new Error('Too many open files'), { code: 'EMFILE' })));
			return { close() {} };
		},
		every(callback) { poll = callback; return () => { poll = undefined; }; },
	});
	const discovery = deferred();
	harness.gitResult.set(root, discovery);
	harness.changedResult.set(root, { promise: Promise.resolve([{ file: 'changed.ts', code: ' M' }]) });
	const opening = view.activateFolder(root);
	await new Promise(resolve => setImmediate(resolve));
	assert.ok(harness.gitStarted.includes(root));
	await view.activateFolder(root);
	discovery.resolve(true);
	await opening;
	assert.equal(view.plugin.observations.diagnostics().watchers, 0);
	assert.equal(view.plugin.observations.diagnostics().polls, 1);
	assert.equal(view.changes.snapshot.length, 1);
	harness.changedResult.delete(root);
	poll();
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(view.changes.snapshot, []);
	assert.equal(view.changes.counts.children.length, 0);
});

test('choosing text in another folder switches sessions before opening the exact occurrence', async () => {
	const a = '/tmp/source-observer-folder-a', b = '/tmp/source-observer-folder-b';
	const { view, codePane } = setupView(a, [a, b]);
	codePane.state = { name: 'A', currentPath: `${a}/A.php`, location: { line: 19, column: 8 } };
	const visits = [];
	codePane.openAt = async (filePath, line, column) => { visits.push({ root: view.workspaceSession.activeFolder, filePath, line, column }); return {}; };
	codePane.focus = () => { visits.push('focused'); };
	await view.openSearchResult({ rootPath: b, filePath: `${b}/B.php`, line: 37, column: 11 });
	assert.deepEqual(visits, [{ root: b, filePath: `${b}/B.php`, line: 37, column: 11 }, 'focused']);
	assert.equal(view.workspaceSession.sessions.get(a).editor.location.line, 19);
});

async function sourceLinkFixture() {
	const a = await mkdtemp(path.join(tempDir, 'first-'));
	const b = await mkdtemp(path.join(tempDir, 'second-'));
	const target = { rootPath: b, filePath: path.join(b, 'source sample.ts'), line: 2, column: 7 };
	await writeFile(target.filePath, '// sample\nconst answer = 42;\n');
	const { view, codePane, editorTabs } = setupView(a, [a, b]);
	const visits = [];
	view.changes.select = () => {};
	codePane.openAt = async (filePath, line, column) => {
		visits.push({ rootPath: view.workspaceSession.activeFolder, filePath, line, column });
		view.fileShown(filePath);
		return {};
	};
	codePane.focus = () => visits.push('focused');
	return { a, b, target, view, codePane, editorTabs, visits };
}

test('source links use the existing folder and code tab, preserve history and never dispatch actions', async () => {
	const { a, b, target, view, codePane, editorTabs, visits } = await sourceLinkFixture();
	codePane.state.location = { line: 5, column: 3 };
	assert.equal(await view.openSourceLink({ ...target, action: { run: () => assert.fail('Unexpected action') } }), true);
	assert.equal(await view.openSourceLink(target), true);
	assert.deepEqual(visits, [target, 'focused', target, 'focused']);
	assert.deepEqual(view.workspaceSession.folders, [a, b]);
	assert.deepEqual(view.workspaceSession.sessions.get(a).editor.location, { line: 5, column: 3 });
	assert.deepEqual(editorTabs.state.tabs, [{ filePath: target.filePath, kind: 'code' }]);
});

test('source links respect cancelled saves during folder and file switches', async () => {
	const { a, b, target, view, codePane, visits } = await sourceLinkFixture();
	codePane.state.dirty = true;
	codePane.prepareToLeave = async () => false;
	assert.equal(await view.openSourceLink(target), false);
	assert.equal(view.workspaceSession.activeFolder, a);
	assert.equal(codePane.state.dirty, true);
	assert.deepEqual(codePane.restored, []);
	view.workspaceSession.activeFolder = b;
	codePane.openAt = async () => null;
	assert.equal(await view.openSourceLink(target), false);
	assert.deepEqual(visits, []);
});

test('closing a destination during a save prevents pending and subsequent links from reactivating it', async () => {
	const { a, b, target, view, codePane, visits } = await sourceLinkFixture();
	const saving = deferred();
	codePane.prepareToLeave = () => saving.promise;
	const opening = view.openSourceLink(target);
	await view.closeFolder(b);
	saving.resolve(true);
	assert.equal(await opening, false);
	assert.equal(await view.openSourceLink(target), false);
	assert.deepEqual(view.workspaceSession.folders, [a]);
	assert.equal(view.workspaceSession.activeFolder, a);
	assert.deepEqual(codePane.restored, []);
	assert.deepEqual(visits, []);
});

test('source links recheck file containment after revealing a docked leaf', async () => {
	const { a, target, view, visits } = await sourceLinkFixture();
	view.plugin.explorerDock = { isDocked: () => true };
	let revealed = false;
	view.app.workspace = { async revealLeaf() {
		revealed = true;
		const outside = path.join(a, 'outside.ts');
		await rename(target.filePath, outside);
		await symlink(outside, target.filePath);
	} };
	assert.equal(await view.openSourceLink(target), false);
	assert.equal(revealed, true);
	assert.deepEqual(visits, []);
});

test('a cancelled folder activation cannot open its stale result after the user switches elsewhere', async () => {
	const a = '/tmp/source-observer-folder-a', b = '/tmp/source-observer-folder-b';
	const { view, harness, codePane } = setupView(a, [a, b]);
	const pending = deferred();
	harness.worktreeResult.set(b, pending);
	const visits = [];
	codePane.openAt = async () => { visits.push('opened'); };
	codePane.focus = () => { visits.push('focused'); };
	const opening = view.openSearchResult({ rootPath: b, filePath: `${b}/B.php`, line: 37, column: 11 });
	await view.activateFolder(a);
	pending.resolve([]);
	await opening;
	assert.deepEqual(visits, []);
	assert.equal(view.workspaceSession.activeFolder, a);
});

test('a late result open cannot steal focus after switching folder sessions', async () => {
	const a = '/tmp/source-observer-folder-a', b = '/tmp/source-observer-folder-b';
	const { view, codePane } = setupView(a, [a, b]);
	const pending = deferred();
	let focused = 0;
	codePane.openAt = () => pending.promise;
	codePane.focus = () => focused++;
	const opening = view.openSearchResult({ rootPath: a, filePath: `${a}/A.php`, line: 37, column: 11 });
	await view.activateFolder(b);
	pending.resolve();
	await opening;
	assert.equal(focused, 0);
});

test('folder switches preserve and restore independent tabs, editor cursor and filters, and warm the filename index', async () => {
	const a = '/tmp/source-observer-folder-a';
	const b = '/tmp/source-observer-folder-b';
	const { view, harness, codePane, editorTabs } = setupView(a, [a, b]);
	codePane.state = { name: 'A', currentPath: `${a}/src/A.php`, location: { line: 19, column: 8, scrollTop: 413 } };
	editorTabs.state = {
		tabs: [{ filePath: `${a}/src/A.php`, kind: 'code' }, { filePath: `${a}/src/A.php`, kind: 'diff' }],
		active: { filePath: `${a}/src/A.php`, kind: 'code' },
	};
	view.treeSearchInput.value = 'tree-A';
	view.changes.filter.value = 'changes-A';

	await view.activateFolder(b);
	assert.equal(view.workspaceSession.activeFolder, b);
	assert.deepEqual(harness.warmed.at(-1), [b, false]);
	assert.equal(view.workspaceSession.sessions.get(a).editor.location.line, 19);
	assert.equal(view.workspaceSession.sessions.get(a).tabs.active.kind, 'code');
	assert.equal(view.workspaceSession.sessions.get(a).treeQuery, 'tree-A');
	assert.equal(view.workspaceSession.sessions.get(a).changesQuery, 'changes-A');

	codePane.state = { name: 'B', currentPath: `${b}/lib/B.php`, location: { line: 4, column: 2, scrollTop: 91 } };
	editorTabs.state = { tabs: [{ filePath: `${b}/lib/B.php`, kind: 'code' }], active: { filePath: `${b}/lib/B.php`, kind: 'code' } };
	view.treeSearchInput.value = 'tree-B';
	view.changes.filter.value = 'changes-B';

	await view.activateFolder(a);
	assert.deepEqual(codePane.state, { name: 'A', currentPath: `${a}/src/A.php`, location: { line: 19, column: 8, scrollTop: 413 } });
	assert.equal(editorTabs.getActive().filePath, `${a}/src/A.php`);
	assert.deepEqual(harness.warmed.at(-1), [a, false]);
	assert.equal(view.treeSearchInput.value, 'tree-A');
	assert.equal(view.changes.filter.value, 'changes-A');
	assert.deepEqual(view.plugin.settings.openedFolderPaths, [a, b]);
	assert.equal(view.plugin.settings.lastOpenedPath, a);
});

test('late folder-tree callback after rapid A to B to A cannot replace the active A state or start B watching', async () => {
	const a = '/tmp/source-observer-rapid-a';
	const b = '/tmp/source-observer-rapid-b';
	const { view, harness, codePane } = setupView(a, [a, b]);
	const lateTree = deferred();
	const lateWorktrees = deferred();
	harness.treeResult.set(b, lateTree);
	harness.worktreeResult.set(b, lateWorktrees);

	const switchToB = view.activateFolder(b);
	await new Promise(resolve => setImmediate(resolve)); // Drain preparation without resolving the deferred tree/worktree IO.
	assert.equal(view.workspaceSession.activeFolder, b);
	const switchToA = view.activateFolder(a);
	await switchToA;
	lateWorktrees.resolve(['/tmp/worktrees/b']);
	lateTree.resolve();
	await switchToB;

	assert.equal(view.workspaceSession.activeFolder, a);
	assert.notEqual(codePane.state.name, 'B');
	assert.equal(harness.watchRoots.includes(b), false);
	assert.equal(harness.watchRoots.at(-1), a);
	assert.equal(view.indexedWorktrees.length, 0);
});

test('late Git refresh from a deactivated folder cannot replace active changes or start its watcher', async () => {
	const a = '/tmp/source-observer-git-a';
	const b = '/tmp/source-observer-git-b';
	const { view, harness } = setupView(a, [a, b]);
	const lateGit = deferred();
	const lateChanges = deferred();
	harness.gitResult.set(b, lateGit);
	harness.changedResult.set(b, lateChanges);

	const switchToB = view.activateFolder(b);
	while (!harness.gitStarted.includes(b)) await new Promise((resolve) => setImmediate(resolve));
	const switchToA = view.activateFolder(a);
	await switchToA;
	const changesFromA = view.changes.snapshot;
	lateGit.resolve(true);
	await new Promise((resolve) => setImmediate(resolve));
	lateChanges.resolve([{ file: 'stale-from-b.php', code: 'M' }]);
	await switchToB;

	assert.equal(view.workspaceSession.activeFolder, a);
	assert.deepEqual(view.changes.snapshot, changesFromA);
	assert.equal(view.changes.snapshot.some(({ file }) => file === 'stale-from-b.php'), false);
	assert.equal(harness.watchRoots.includes(b), false);
	assert.equal(harness.watchRoots.at(-1), a);
});

test('closing the final folder clears persisted folder selection', async () => {
	const a = '/tmp/source-observer-close-last';
	const { view, codePane } = setupView(a, [a]);
	await view.closeFolder(a);
	assert.deepEqual(view.workspaceSession.folders, []);
	assert.equal(view.workspaceSession.activeFolder, '');
	assert.deepEqual(view.plugin.settings.openedFolderPaths, []);
	assert.equal(view.plugin.settings.lastOpenedPath, '');
	assert.ok(view.plugin.savedSettingsCount > 0);
	assert.equal(codePane.state.currentPath, null);
});

test('Locate uses the active diff tab, clears the tree filter and expands the Files section', async () => {
 const root = '/tmp/source-observer-locate';
 const { view, editorTabs, codePane } = setupView(root);
 const file = `${root}/src/Changed.php`;
 codePane.state.currentPath = `${root}/Other.php`;
 editorTabs.state.active = { filePath: file, kind: 'diff' };
 view.treeSearchInput.value = 'unrelated';
 const changes = [], visits = [];
 view.treeSearchInput.closest = () => ({ querySelector: selector => ({
  removeClass: cls => changes.push([selector, cls]),
  setAttribute: (key, value) => changes.push([selector, key, value]),
  setText: value => changes.push([selector, value]),
 }) });
 view.fileTree.reveal = async value => { visits.push(value); return true; };
 await view.locateCurrentFile();
 assert.deepEqual(visits, [file]);
 assert.equal(view.treeSearchInput.value, '');
 assert.deepEqual(changes, [
  ['.so-section-body', 'so-section-body-hidden'],
  ['.so-section-toggle', 'aria-expanded', 'true'],
  ['.so-section-chevron', '▾'],
 ]);
 assert.deepEqual(codePane.opened, []);
});

test('Changes and its divider are hidden outside Git and resolve the selected nested repository', async () => {
 const parent = '/tmp/workspace', nested = '/tmp/workspace/project';
 const { view, harness } = setupView(parent);
 harness.gitResult.set(parent, { promise: Promise.resolve(false) });
 await view.changes.refresh();
 assert.equal(view.changes.section.hidden, true);
 assert.equal(view.changes.splitter.hidden, true);
 view.changes.selection = { path: nested, isDirectory: true };
 await view.changes.refresh();
 assert.equal(view.changes.section.hidden, false);
 assert.equal(view.changes.splitter.hidden, false);
 assert.equal(harness.changesRoot, nested);
 view.changes.selection = { path: parent, isDirectory: true };
 await view.changes.refresh();
 assert.equal(view.changes.section.hidden, true);
 assert.equal(view.changes.splitter.hidden, true);
});

test('Changes clears committed rows after moving the directory containing the selected file', async t => {
	const workspace = await mkdtemp(path.join(tempDir, 'workspace-'));
	const repo = path.join(workspace, 'nested');
	const folder = path.join(repo, 'old', 'docs');
	await mkdir(folder, { recursive: true });
	const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test',
		'-c', 'user.email=test@example.test', '-c', 'commit.gpgSign=false', ...args]);
	git('init', '--quiet');
	const file = path.join(folder, 'note.md');
	await writeFile(file, 'initial');
	const { view } = setupView(workspace);
	const store = new GitRepositoryStore();
	view.plugin.repositories = store;
	t.after(() => store.dispose());
	view.changes.selection = { path: file, isDirectory: false };
	await view.changes.refresh();
	assert.equal(view.changes.snapshot.length, 1);
	await rename(path.join(repo, 'old'), path.join(repo, 'new'));
	git('add', 'new');
	git('commit', '--quiet', '-m', 'moved');
	store.invalidateDiscovery();
	store.invalidate();
	await view.changes.refresh();
	assert.equal(view.changes.error, null);
	assert.equal(view.changes.root, repo);
	assert.deepEqual(view.changes.snapshot, []);
	assert.equal(view.changes.counts.children.length, 0);
	await writeFile(path.join(repo, 'new', 'docs', 'note.md'), 'changed');
	store.invalidate();
	view.changes.selection = { path: folder, isDirectory: true };
	await view.changes.refresh();
	assert.deepEqual(view.changes.snapshot, [{ file: 'new/docs/note.md', code: ' M' }]);
	// If the workspace itself vanishes, do not silently select its parent repo.
	const missingWorkspace = path.join(repo, 'old');
	assert.equal((await store.resolve(file, false, missingWorkspace)).state, 'error');
});

test('late nested Git status cannot show Changes for a newer non-Git selection', async () => {
 const parent = '/tmp/workspace', nested = '/tmp/workspace/project';
 const { view, harness } = setupView(parent);
 const late = deferred(); harness.gitResult.set(nested, late);
 view.changes.selection = { path: nested, isDirectory: true };
 const pending = view.changes.refresh();
 harness.gitResult.set(parent, { promise: Promise.resolve(false) });
 view.changes.selection = { path: parent, isDirectory: true };
 await view.changes.refresh(); late.resolve(true); await pending;
 assert.equal(view.changes.section.hidden, true);
 assert.equal(view.changes.root, '');
});

test('file and folder selections keep Changes visible and preserve rows, badges and scroll when status is unchanged', async () => {
	const root = '/project';
	const { view, harness } = setupView(root);
	const changes = [{ file: 'src/Changed.php', code: ' M' }];
	harness.changedResult.set(root, { promise: Promise.resolve(changes) });
	await view.changes.refresh();
	const row = view.changes.rows.children[0], badge = view.changes.counts.children[0];
	view.changes.rows.scrollTop = 137;
	for (const context of [{ path: '/project/src', isDirectory: true }, { path: '/project/src/Changed.php', isDirectory: false }]) {
		const pending = deferred();
		harness.gitRoots.set(context.path, root);
		harness.gitResult.set(context.path, pending);
		view.changes.select(context);
		assert.equal(view.changes.section.hidden, false, 'Changes must stay visible during root resolution');
		assert.equal(view.changes.splitter.hidden, false);
		assert.equal(view.changes.rows.children[0], row);
		harness.changedResult.set(root, { promise: Promise.resolve(changes.map(change => ({ ...change }))) });
		pending.resolve(true);
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(view.changes.rows.children[0], row);
		assert.equal(view.changes.counts.children[0], badge);
		assert.equal(view.changes.rows.scrollTop, 137);
	}
	await view.changes.refresh(); // Background polling and manual refresh use the same path.
	assert.equal(view.changes.rows.children[0], row);
	assert.equal(view.changes.rows.emptyCalls, 1);
	assert.equal(view.changes.counts.emptyCalls, 1);
});

test('Changes applies real status updates and replaces identical rows when their repository changes', async () => {
	const { view, harness } = setupView('/workspace');
	const changes = [{ file: 'Changed.php', code: ' M' }];
	harness.changedResult.set('/workspace', { promise: Promise.resolve(changes) });
	await view.changes.refresh();
	const firstRow = view.changes.rows.children[0];
	harness.changedResult.set('/workspace', { promise: Promise.resolve([{ file: 'Changed.php', code: 'A ' }]) });
	await view.changes.refresh();
	assert.notEqual(view.changes.rows.children[0], firstRow);
	assert.equal(view.changes.snapshot[0].code, 'A ');
	const updatedRow = view.changes.rows.children[0];
	view.changes.selection = { path: '/workspace/nested', isDirectory: true };
	harness.changedResult.set('/workspace/nested', { promise: Promise.resolve([{ file: 'Changed.php', code: 'A ' }]) });
	await view.changes.refresh();
	assert.equal(view.changes.root, '/workspace/nested');
	assert.notEqual(view.changes.rows.children[0], updatedRow, 'Row clicks must use the new repository');
	harness.changedResult.set('/workspace/nested', { promise: Promise.resolve([]) });
	await view.changes.refresh();
	assert.deepEqual(view.changes.snapshot, []);
	assert.equal(view.changes.counts.children.length, 0);
});

test('late status from an earlier selection cannot overwrite the latest repository', async () => {
	const { view, harness } = setupView('/workspace');
	await view.changes.refresh();
	const late = deferred();
	harness.changedResult.set('/workspace/old', late);
	view.changes.select({ path: '/workspace/old', isDirectory: true });
	await new Promise(resolve => setImmediate(resolve));
	harness.changedResult.set('/workspace/new', { promise: Promise.resolve([{ file: 'New.php', code: '??' }]) });
	view.changes.select({ path: '/workspace/new', isDirectory: true });
	await new Promise(resolve => setImmediate(resolve));
	const currentRow = view.changes.rows.children[0];
	late.resolve([{ file: 'Old.php', code: ' M' }]);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(view.changes.root, '/workspace/new');
	assert.deepEqual(view.changes.snapshot, [{ file: 'New.php', code: '??' }]);
	assert.equal(view.changes.rows.children[0], currentRow);
});

test('changing enabled languages replaces navigation and clears search-only clients', () => {
	const { view, codePane } = setupView('/project');
	const attached = [];
	codePane.setLsp = (lsp) => attached.push(lsp);
	view.searchLsps = new Map();
	view.plugin.settings.phpLsp = true;
	view.plugin.settings.goLsp = false;
	const sync = () => SourceObserverView.prototype.syncNavigation.call(view);
	sync();
	const php = view.languageNavigation;
	assert.deepEqual(php.adapters, ['php']);
	assert.equal(php.root, '/project');
	const searchClient = { disposed: false, dispose() { this.disposed = true; } };
	view.searchLsps.set('/other', searchClient);
	view.plugin.settings.goLsp = true;
	sync();
	assert.equal(php.disposed, true);
	assert.equal(searchClient.disposed, true);
	assert.equal(view.searchLsps.size, 0);
	assert.deepEqual(view.languageNavigation.adapters, ['php', 'go']);
	assert.equal(attached.at(-1), view.languageNavigation);
	const mixed = view.languageNavigation;
	view.plugin.settings.phpLsp = false;
	view.plugin.settings.goLsp = false;
	sync();
	assert.equal(mixed.disposed, true);
	assert.equal(view.languageNavigation, null);
	assert.equal(attached.at(-1), null);
});

test('blocked folder close retains the active folder, saved sessions and persisted settings', async () => {
 const {view,codePane}=setupView('/one',['/one','/two']);
 const session={editor:codePane.captureSession(),tabs:{tabs:[],active:null},search:{query:'kept'},treeQuery:'a',changesQuery:'b'};
 view.workspaceSession.sessions.set('/one',session);codePane.prepareToLeave=async()=>false;
 await view.closeFolder('/one');
 assert.equal(view.workspaceSession.activeFolder,'/one');assert.deepEqual(view.workspaceSession.folders,['/one','/two']);
 assert.equal(view.workspaceSession.sessions.get('/one'),session);assert.equal(view.plugin.savedSettingsCount,0);
});

test('blocked Markdown preview leaves the source mode and rendered editor unchanged', async () => {
 const {view,codePane}=setupView('/one');
 view.editorTabs.show({filePath:'/one/note.md',kind:'code'});codePane.prepareToLeave=async()=>false;
 await view.toggleMarkdownPreview();assert.equal(view.workspaceSession.previews.has('/one/note.md'),false);
 assert.deepEqual(view.markdownPreview.shown,[]);
});

test('a Git status error retains rows and counts from the same repository and recovers without flicker',async()=>{
 const {view,harness}=setupView('/one');harness.changedResult.set('/one',{promise:Promise.resolve([{code:' M',file:'keep.ts'}])});
 await view.changes.refresh();const rows=view.changes.rows.emptyCalls,changes=view.changes.snapshot,context={root:'/one',gitDir:'/one/.git',commonDir:'/one/.git'};
 const read=view.plugin.repositories.read;view.plugin.repositories.read=async()=>({state:'error',context,error:'index unavailable',lastGood:{state:'ready',context,revision:1,changes}});
 await view.changes.refresh();assert.equal(view.changes.error,'index unavailable');assert.equal(view.changes.rows.emptyCalls,rows);assert.equal(view.changes.snapshot,changes);assert.equal(view.changes.section.hidden,false);
 view.plugin.repositories.read=read;await view.changes.refresh();assert.equal(view.changes.error,null);assert.equal(view.changes.rows.emptyCalls,rows);
});

test('view commands preserve palette IDs, toolbar order and searchable actions', () => {
	const commands = SourceObserverView.commands;
	assert.equal(new Set(commands.map(c => c.id)).size, commands.length);
	assert.deepEqual(commands.filter(c => c.palette).map(c => c.id).sort(), [
		'document-symbols', 'open-folders', 'quick-open', 'restart-php-navigation',
		'search-everywhere', 'search-in-files', 'workspace-symbols',
	]);
	assert.deepEqual(commands.filter(c => c.icon).map(c => [c.id, c.icon, c.name]), [
		['open-folders', 'folder-plus', 'Open new project'],
		['locate-current-file', 'locate-fixed', 'Locate current file in tree'],
		['back', 'arrow-left', 'Go back'],
		['forward', 'arrow-right', 'Go forward'],
	]);
	assert.deepEqual(commands.filter(c => c.actionOrder).sort((a, b) => a.actionOrder - b.actionOrder).map(c => c.id), [
		'quick-open', 'locate-current-file', 'search-in-files', 'document-symbols',
		'workspace-symbols', 'restart-php-navigation', 'back', 'forward', 'definition', 'references',
	]);
	const { view } = setupView('/one');
	const calls = [];
	view.openSearchEverywhere = tab => calls.push(tab);
	view.codePane.goBack = () => calls.push('back');
	for (const id of ['quick-open', 'workspace-symbols', 'back']) commands.find(c => c.id === id).run(view);
	assert.deepEqual(calls, ['files', 'symbols', 'back']);
});

test('configured shortcuts run the same four toolbar actions and can be cleared live', () => {
	const { view, codePane } = setupView('/one');
	const calls = [];
	view.openFolderDialog = () => calls.push('open');
	view.locateCurrentFile = () => calls.push('locate');
	codePane.goBack = () => calls.push('back');
	codePane.goForward = () => calls.push('forward');
	for (const command of SourceObserverView.commands.filter(c => c.icon)) command.run(view);
	assert.deepEqual(calls, ['open', 'locate', 'back', 'forward']);

	view.plugin.settings.shortcuts = {
		openProject: { modifiers: ['Mod', 'Alt'], key: 'p' },
		locateCurrentFile: { modifiers: ['Mod'], key: 'l' },
		back: { modifiers: ['Alt'], key: 'ArrowLeft' },
		forward: { modifiers: ['Alt'], key: 'ArrowRight' },
	};
	view.syncShortcuts();
	const { handlers } = view.scope;
	assert.equal(handlers.has('Mod+['), false);
	assert.equal(handlers.has('Mod+]'), false);
	calls.length = 0;
	for (const key of ['Mod+Alt+p', 'Mod+l', 'Alt+ArrowLeft', 'Alt+ArrowRight']) assert.equal(handlers.get(key)(), false);
	assert.deepEqual(calls, ['open', 'locate', 'back', 'forward']);

	view.plugin.settings.shortcuts.locateCurrentFile = null;
	view.syncShortcuts();
	assert.equal(handlers.has('Mod+l'), false);
	assert.equal(handlers.has('Mod+Alt+p'), true);
});
