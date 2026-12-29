import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';

const shims = {
	obsidian: `
		export class Plugin {
			register() {} registerEvent() {} addRibbonIcon() {} addCommand() {} addSettingTab() {}
			views = new Map();
			registerView(type, create) { this.views.set(type, create); }
			protocols = new Map();
			registerObsidianProtocolHandler(action, handle) { this.protocols.set(action, handle); }
		}
		export class Notice { static messages = []; constructor(message) { Notice.messages.push(message); } }
		export class Events {} export class FileSystemAdapter {} export class ItemView {}
		export class PluginSettingTab {} export class Component {} export class Setting {}
		export class TFile {} export const MarkdownRenderer = {}, Platform = { isMacOS: true };
	`,
	'./ui/index.ts': `
		export const VIEW_TYPE = 'code-dock';
		export class CodeDockView {
			static commands = [];
			targets = [];
			async openSourceLink(target) { this.targets.push(target); return true; }
		}
		export function createCodeMirrorEndpoint() {} export function showFileContextMenu() {}
	`,
};
const bundle = await build({
	stdin: { contents: "export { default } from './src/main.ts'; export { Notice } from 'obsidian';", resolveDir: process.cwd() },
	bundle: true, platform: 'node', format: 'esm', write: false,
	plugins: [{ name: 'protocol-shims', setup(api) {
		api.onResolve({ filter: /.*/ }, ({ path }) => Object.hasOwn(shims, path) ? { path, namespace: 'shim' } : null);
		api.onLoad({ filter: /.*/, namespace: 'shim' }, ({ path }) => ({ contents: shims[path] }));
	} }],
});
const { default: CodeDockPlugin, Notice } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`);

test('the registered protocol validates links before activating a source view and reuses the leaf', async t => {
	const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'source-protocol-')));
	t.after(() => rm(temp, { recursive: true, force: true }));
	const rootPath = path.join(temp, 'router'), filePath = path.join(rootPath, 'go.mod');
	await mkdir(rootPath);
	await writeFile(filePath, 'module example.invalid/router\n\ngo 1.24\n');

	const plugin = new CodeDockPlugin();
	const leaves = [], reveals = [];
	plugin.loadData = async () => ({ openedFolderPaths: [rootPath] });
	plugin.app = {
		vault: { getName: () => 'context-docs' },
		workspace: {
			on() {}, onLayoutReady(callback) { callback(); },
			getLeavesOfType(type) { return leaves.filter(leaf => leaf.type === type); },
			getLeaf() {
				const leaf = { async setViewState({ type }) { this.type = type; this.view = plugin.views.get(type)(this); } };
				leaves.push(leaf);
				return leaf;
			},
			async revealLeaf(leaf) { reveals.push(leaf); },
		},
	};
	await plugin.onload();
	t.after(() => plugin.onunload());
	const link = { action: 'code-dock', vault: 'context-docs', file: 'router/go.mod', line: '3', column: '4' };
	const handle = plugin.protocols.get(link.action);
	assert.equal(typeof handle, 'function');
	assert.equal(typeof plugin.protocols.get('source-observer'), 'function');
	for (const invalid of [{ file: 'router/../router/go.mod' }, { line: '0' }, { command: 'open' }]) {
		await handle({ ...link, ...invalid });
		assert.ok(Notice.messages.pop());
	}
	assert.equal(leaves.length, 0);
	await handle(link);
	// Some desktop builds consume vault before invoking the registered handler.
	await handle({ action: link.action, file: link.file, line: '1', column: '4' });
	assert.equal(leaves.length, 1);
	assert.deepEqual(reveals, [leaves[0], leaves[0]]);
	assert.deepEqual(leaves[0].view.targets, [
		{ rootPath, filePath, line: 3, column: 4 },
		{ rootPath, filePath, line: 1, column: 4 },
	]);
	assert.deepEqual(Notice.messages, []);

	leaves[0].view.openSourceLink = async () => false;
	await handle(link);
	assert.equal(leaves.length, 1);
	assert.equal(reveals.at(-1), leaves[0]);
	assert.equal(Notice.messages.length, 1);
	assert.ok(Notice.messages[0]);
});

test('the plugin loads while another plugin owns the legacy link action', async t => {
	const plugin = new CodeDockPlugin();
	const register = plugin.registerObsidianProtocolHandler.bind(plugin);
	plugin.registerObsidianProtocolHandler = (action, handler) => {
		if (action === 'source-observer') throw new Error('already registered');
		register(action, handler);
	};
	plugin.loadData = async () => ({});
	plugin.app = { vault: {}, workspace: { on() {}, onLayoutReady() {}, getLeavesOfType: () => [] } };
	t.mock.method(console, 'warn', () => {});
	await plugin.onload();
	t.after(() => plugin.onunload());
	assert.equal(typeof plugin.protocols.get('code-dock'), 'function');
	assert.equal(plugin.protocols.has('source-observer'), false);
});
