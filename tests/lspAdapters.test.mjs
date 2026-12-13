import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { Text, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { LSPClient, LSPPlugin } from '@codemirror/lsp-client';
import { editorHarness } from './helpers/editorHarness.mjs';

const temp = await mkdtemp(path.join(process.cwd(), 'tests', '.lsp-adapters-'));
const bundle = path.join(temp, 'adapters.mjs');
await build({
	stdin: { contents: `export * from './src/ui/lspNavigation.ts'; export * from './src/desktop/goAdapter.ts'; export * from './src/desktop/phpAdapter.ts'; export * from './src/ui/lspWorkspace.ts'; export * from './src/language/Symbols.ts'; export {createTestLanguageRuntime} from './tests/helpers/languageRuntime.ts';`, resolveDir: process.cwd() },
	bundle: true, packages: 'external', platform: 'node', format: 'esm', outfile: bundle,
	plugins: [{ name: 'obsidian-shim', setup(api) {
		api.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'obsidian', namespace: 'shim' }));
		api.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({ contents: `
			export class App {} export class Component {} export const MarkdownRenderer = {};
			export const Platform = { isMacOS: true }; export class SuggestModal {}
			export class Notice { constructor(message) { globalThis.__lspNotices?.push(message); } hide() {} }
		` }));
	} }],
});
const { LspNavigation, phpAdapter, goAdapter, findGoRoot, goLanguageId, createGoplsSettings,
	ViewerWorkspace, createTestLanguageRuntime, detectGo, detectGopls, navigationAdapters } = await import(pathToFileURL(bundle).href);
test.after(() => rm(temp, { recursive: true, force: true }));
const options = { app: {}, display: async () => null, beforeJump() {} };
const goPath = process.env.SOURCE_OBSERVER_GO || detectGo();
const goplsPath = process.env.SOURCE_OBSERVER_GOPLS || detectGopls();
const intelephense = path.resolve('node_modules/intelephense/lib/intelephense.js');
const hasGo = existsSync(goPath) && existsSync(goplsPath);
const fixtures = async (name) => {
	const root = path.join(temp, name);
	await mkdir(root, { recursive: true });
	return root;
};

test('Go roots prefer go.work, discover nested modules and exclude worktrees', async () => {
	const root = await fixtures('roots');
	const app = path.join(root, 'app');
	const worktree = path.join(root, 'worktrees', 'copy');
	await mkdir(app, { recursive: true });
	await mkdir(worktree, { recursive: true });
	await writeFile(path.join(app, 'go.mod'), 'module example.invalid/app\ngo 1.21\n');
	await writeFile(path.join(worktree, 'go.mod'), 'module example.invalid/copy\ngo 1.21\n');
	const adapter = goAdapter('', '');
	assert.equal(findGoRoot(path.join(app, 'main.go')), app);
	assert.deepEqual(await adapter.workspaceRoots(root, false), [app]);
	assert.deepEqual((await adapter.workspaceRoots(root, true)).sort(), [app, worktree].sort());
	await writeFile(path.join(root, 'go.work'), 'go 1.21\nuse ./app\n');
	assert.equal(findGoRoot(path.join(app, 'main.go')), root);
	assert.deepEqual(await adapter.workspaceRoots(root, false), [root]);
	assert.ok((await createGoplsSettings(root)).directoryFilters.includes('-**/worktrees'));
	assert.ok(!(await createGoplsSettings(root, true)).directoryFilters.includes('-**/worktrees'));
	assert.equal(goLanguageId('main.go'), 'go');
	assert.equal(goLanguageId('go.mod'), 'gomod');
	assert.equal(goLanguageId('go.work'), 'gowork');
	assert.equal(goLanguageId('go.work.sum'), 'gosum');
	assert.equal(goLanguageId('main.php'), null);
});

test('read-only reference snapshots retain Go language identifiers', async () => {
	const root = await fixtures('snapshots');
	const file = path.join(root, 'main.go');
	await writeFile(file, 'package main\n');
	const workspace = new ViewerWorkspace({}, async () => null, goLanguageId, async uri => (await import('node:fs/promises')).readFile(fileURLToPath(uri),'utf8'));
	const snapshot = await workspace.requestFile(pathToFileURL(file).href);
	assert.equal(snapshot.languageId, 'go');
	assert.equal(snapshot.doc.toString(), 'package main\n');
});

test('disabled languages are absent and unsupported documents never spawn a server', () => {
	const settings = { phpLsp: true, goLsp: false, nodePath: process.execPath, intelephensePath: intelephense, intelephenseLicence: '', goPath: '', goplsPath: '' };
	const runtime=createTestLanguageRuntime();
 const navigation = new LspNavigation({...options,runtime}, navigationAdapters(settings));
	assert.equal(navigation.supports('main.go'), false);
	assert.equal(navigation.supports('index.php'), true);
	assert.deepEqual(navigation.extensionFor('main.rs'), []);
	assert.equal(runtime.diagnostics().running,0);
	navigation.dispose();
});

test('shared client runs PHP and Go, merges symbols and stops every server', { timeout: 45000, skip: !hasGo || !existsSync(intelephense) }, async () => {
	const root = await fixtures('mixed');
	const phpFile = path.join(root, 'FixtureExample.php');
	const goFile = path.join(root, 'main.go');
	const targetFile = path.join(root, 'service.go');
	const goSource = 'package main\n\nfunc main() { FixtureGreet() }\n';
	const targetSource = 'package main\n\n// FixtureGreet says hello.\nfunc FixtureGreet() string { return "hello" }\n';
	await writeFile(path.join(root, 'composer.json'), '{"name":"fixture/project"}');
	await writeFile(path.join(root, 'go.mod'), 'module example.invalid/fixture\ngo 1.21\n');
	await writeFile(phpFile, '<?php\nclass FixtureExample {}\n');
	await writeFile(goFile, goSource);
	await writeFile(targetFile, targetSource);
	const runtime=createTestLanguageRuntime();
 const phpAdapterInstance=phpAdapter(process.execPath,intelephense,''),goAdapterInstance=goAdapter(goPath,goplsPath);
 const navigation = new LspNavigation({...options,runtime}, [phpAdapterInstance,goAdapterInstance]);
	navigation.setWorkspaceRoot(root);
	let probe;
	try {
		const goSymbols = await navigation.symbols(undefined, targetFile);
		assert.ok(goSymbols.some((symbol) => symbol.name === 'FixtureGreet'));
		assert.equal(runtime.diagnostics().running,1,'Go documents must not start PHP');
		const phpSymbols = await navigation.symbols(undefined, phpFile);
		assert.ok(phpSymbols.some((symbol) => symbol.name === 'FixtureExample'));
		assert.equal(runtime.diagnostics().running,2);
  probe=runtime.acquire(goAdapterInstance,root,false,'query');
  const server=probe.value;
		const client = server.endpoint.client;
		const uri = pathToFileURL(goFile).href;
		const targetUri = pathToFileURL(targetFile).href;
		client.didOpen({ uri, languageId: 'go', version: 1, doc: Text.of(goSource.split('\n')), getView: () => null });
		const params = { textDocument: { uri }, position: { line: 2, character: goSource.split('\n')[2].indexOf('FixtureGreet') } };
		const definition = await client.request('textDocument/definition', params);
		assert.equal(definition[0].uri ?? definition[0].targetUri, targetUri);
		const hover = await client.request('textDocument/hover', params);
		assert.match(JSON.stringify(hover), /FixtureGreet/);
		const references = await client.request('textDocument/references', { ...params, context: { includeDeclaration: true } });
		assert.ok(references.some((reference) => reference.uri === uri));
		assert.ok(references.some((reference) => reference.uri === targetUri));
		const symbols = await navigation.workspaceSymbols('Fixture');
		assert.ok(symbols.some((symbol) => symbol.name === 'FixtureExample'));
		assert.ok(symbols.some((symbol) => symbol.name === 'FixtureGreet'));
 } finally {
  probe?.release();navigation.dispose();await runtime.dispose();
 }
 assert.equal(runtime.diagnostics().running,0);

});

test('a missing PHP binary does not suppress Go workspace symbols', { timeout: 30000, skip: !hasGo }, async () => {
	const root = await fixtures('missing-php');
	await writeFile(path.join(root, 'composer.json'), '{}');
	await writeFile(path.join(root, 'go.mod'), 'module example.invalid/fixture\ngo 1.21\n');
	await writeFile(path.join(root, 'service.go'), 'package fixture\nfunc FixtureGreet() string { return "hello" }\n');
	const runtime=createTestLanguageRuntime();
 const navigation = new LspNavigation({...options,runtime}, [phpAdapter('', '', ''), goAdapter(goPath, goplsPath)]);
	navigation.setWorkspaceRoot(root);
	try {
		const symbols = await navigation.workspaceSymbols('FixtureGreet');
		assert.ok(symbols.some((symbol) => symbol.name === 'FixtureGreet'));
	} finally { navigation.dispose();await runtime.dispose(); }
});

test('gopls uses go.work across modules and keeps standard-library jumps on the same server', { timeout: 45000, skip: !hasGo }, async () => {
	const root = await fixtures('workspace');
	const app = path.join(root, 'app');
	const lib = path.join(root, 'lib');
	await mkdir(app); await mkdir(lib);
	await writeFile(path.join(root, 'go.work'), 'go 1.21\nuse (\n ./app\n ./lib\n)\n');
	await writeFile(path.join(app, 'go.mod'), 'module example.invalid/app\ngo 1.21\n');
	await writeFile(path.join(lib, 'go.mod'), 'module example.invalid/lib\ngo 1.21\n');
	const file = path.join(app, 'main.go');
	const target = path.join(lib, 'lib.go');
	const source = 'package main\nimport ("example.invalid/lib"; "fmt")\nfunc main() { fmt.Println(lib.FixtureMessage()) }\n';
	await writeFile(file, source);
	await writeFile(target, 'package lib\nfunc FixtureMessage() string { return "hello" }\n');
	const runtime=createTestLanguageRuntime(),adapter=goAdapter(goPath,goplsPath);
 const navigation = new LspNavigation({...options,runtime}, [adapter]);
	navigation.setWorkspaceRoot(root);
	let probe;
	try {
		navigation.extensionFor(file);
		await navigation.symbols(undefined, file);
		assert.equal(runtime.diagnostics().running,1);
  probe=runtime.acquire(adapter,root,false,'query');
  const server=probe.value;
		const client = server.endpoint.client;
		const uri = pathToFileURL(file).href;
		client.didOpen({ uri, languageId: 'go', version: 1, doc: Text.of(source.split('\n')), getView: () => null });
		const definitionAt = (name) => client.request('textDocument/definition', { textDocument: { uri }, position: { line: 2, character: source.split('\n')[2].indexOf(name) } });
		const definition = await definitionAt('FixtureMessage');
		assert.equal(definition[0].uri ?? definition[0].targetUri, pathToFileURL(target).href);
		const stdlib = await definitionAt('Println');
		const stdlibUri = stdlib[0].uri ?? stdlib[0].targetUri;
		assert.match(stdlibUri, /fmt\/print.go$/);
		navigation.extensionFor(fileURLToPath(stdlibUri));
		assert.equal(runtime.diagnostics().running,1,'stdlib keeps the original workspace context');
		assert.ok((await navigation.workspaceSymbols('FixtureMessage')).some((symbol) => symbol.name === 'FixtureMessage'));
	} finally {
		probe?.release();navigation.dispose();await runtime.dispose();
	}
});

for(const language of ['php','go'])test(`real ${language} background-first and editor share client/live buffer; background release preserves navigation`,{timeout:30000,skip:language==='go'&&!hasGo},async()=>{
 const dom=await editorHarness(),root=await fixtures(`sharing-${language}`),runtime=createTestLanguageRuntime();
 const adapter=language==='go'?goAdapter(goPath,goplsPath):phpAdapter(process.execPath,intelephense,'');
 const file=path.join(root,language==='go'?'service.go':'Example.php');
 const before=language==='go'?'package fixture\nfunc FixtureBefore() int { return 1 }\nfunc Call() int { return FixtureBefore() }\n':'<?php\nclass FixtureBefore {}\nfunction make() { return new FixtureBefore(); }\n';
 await writeFile(file,before);await writeFile(path.join(root,language==='go'?'go.mod':'composer.json'),language==='go'?'module example.invalid/shared\ngo 1.21\n':'{}');
 const background=new LspNavigation({...options,runtime},[adapter]),foreground=new LspNavigation({...options,runtime},[adapter]);
 background.setWorkspaceRoot(root);foreground.setWorkspaceRoot(root);let editor,probe;
 try{
  assert.ok((await background.symbols(undefined,file)).some(s=>s.name==='FixtureBefore'));
  assert.equal(runtime.diagnostics().running,1);
  editor=new EditorView({parent:dom.container(),state:EditorState.create({doc:before,extensions:[foreground.extensionFor(file)]})});
  probe=runtime.acquire(adapter,root,false,'query');await probe.ready;
  assert.equal(LSPPlugin.get(editor).client,probe.value.endpoint.client);assert.equal(runtime.diagnostics().running,1);
  editor.dispatch({changes:{from:0,to:editor.state.doc.length,insert:before.replaceAll('FixtureBefore','FixtureAfter')}});
  const symbols=await background.symbols(undefined,file);assert.ok(symbols.some(s=>s.name==='FixtureAfter'));assert.ok(!symbols.some(s=>s.name==='FixtureBefore'));
  background.dispose();assert.equal(runtime.diagnostics().running,1);
  assert.ok((await foreground.symbols(undefined,file)).some(s=>s.name==='FixtureAfter'));
  assert.equal(probe.value.endpoint.workspace.getFile(pathToFileURL(file).href).doc.toString(),editor.state.doc.toString());
 }finally{editor?.destroy();probe?.release();background.dispose();foreground.dispose();await runtime.dispose();await dom.dispose();}
 assert.equal(runtime.diagnostics().running,0);assert.equal(runtime.diagnostics().leases,0);
});

test('workspace discovery of more than128 roots visits every project with bounded consumer concurrency',async()=>{
 let active=0,peak=0,visited=0;
 const runtime={acquire(_adapter,root){active++;peak=Math.max(peak,active);let released=false;return {ready:Promise.resolve(),get current(){return !released;},release(){if(!released){released=true;active--;}}
  ,value:{endpoint:{client:{sync(){},async request(){await new Promise(r=>setImmediate(r));visited++;return [{name:path.basename(root),kind:5,location:{uri:pathToFileURL(path.join(root,'main.php')).href,range:{start:{line:0,character:0},end:{line:0,character:1}}}}];}}}}};}};
 const adapter={...phpAdapter('','',''),workspaceRoots:async()=>Array.from({length:137},(_,i)=>`/virtual/root${i}`)};
 const navigation=new LspNavigation({...options,runtime},[adapter]);navigation.setWorkspaceRoot('/virtual');
 try{const symbols=await navigation.workspaceSymbols();assert.equal(symbols.length,137);assert.equal(visited,137);assert.ok(peak<=4);assert.equal(active,0);}finally{navigation.dispose();}
});

test('deferred language-root discovery from an older workspace never starts a server or publishes stale symbols',async()=>{
 let resolveA;const gate=new Promise(r=>resolveA=r),acquired=[];
 const runtime={acquire(_adapter,root){acquired.push(root);return {ready:Promise.resolve(),current:true,release(){},value:{endpoint:{client:{sync(){},async request(){return [];}}}}};}};
 const adapter={...phpAdapter('','',''),workspaceRoots:root=>root==='/workspace/a'?gate:Promise.resolve([root])};
 const navigation=new LspNavigation({...options,runtime},[adapter]);navigation.setWorkspaceRoot('/workspace/a');
 const old=navigation.workspaceSymbols('old');navigation.setWorkspaceRoot('/workspace/b');resolveA(['/workspace/a/project']);
 assert.deepEqual(await old,[]);assert.deepEqual(acquired,[]);await navigation.workspaceSymbols('current');assert.deepEqual(acquired,['/workspace/b']);navigation.dispose();
});

test('shared client background-first never captures F12 display of either editor; root change rejects late navigation',async()=>{
 const dom=await editorHarness(),calls=[],pending=[];let receive;
 const client=new LSPClient({workspace:c=>new ViewerWorkspace(c,async()=>null)});
 client.connect({subscribe(handler){receive=handler;},unsubscribe(){},send(text){
  const message=JSON.parse(text);
  if(message.method==='initialize')queueMicrotask(()=>receive(JSON.stringify({jsonrpc:'2.0',id:message.id,result:{capabilities:{definitionProvider:true,textDocumentSync:2}}})));
  if(message.method==='textDocument/definition')pending.push(()=>receive(JSON.stringify({jsonrpc:'2.0',id:message.id,result:[{uri:'file:///target.php',range:{start:{line:0,character:0},end:{line:0,character:1}}}]})));
 }});await client.initializing;
 const runtime={acquire(){return {value:{endpoint:{client,workspace:client.workspace}},ready:client.initializing,current:true,release(){}};}};
 const adapter={...phpAdapter('','',''),projectRoot:()=>'/fixture',workspaceRoots:async()=>[]};
 const background=new LspNavigation({...options,runtime},[adapter]);background.setWorkspaceRoot('/fixture');await background.workspaceSymbols();
 const make=owner=>new LspNavigation({...options,runtime,display:async file=>{calls.push([owner,file]);return null;}},[adapter]);
 const a=make('a'),b=make('b');a.setWorkspaceRoot('/fixture');b.setWorkspaceRoot('/fixture');
 const editorA=new EditorView({parent:dom.container(),state:EditorState.create({doc:'call',extensions:[a.extensionFor('/fixture/source.php')]})});
 const editorB=new EditorView({parent:dom.container(),state:EditorState.create({doc:'call',extensions:[b.extensionFor('/fixture/source.php')]})});
 const tick=()=>new Promise(r=>setImmediate(r));
 try{
  assert.equal(a.jumpToDefinition(editorA),true);await tick();pending.shift()();await tick();
  assert.equal(b.jumpToDefinition(editorB),true);await tick();pending.shift()();await tick();
  assert.deepEqual(calls,[['a','/target.php'],['b','/target.php']]);
  a.jumpToDefinition(editorA);await tick();a.setWorkspaceRoot('/different');pending.shift()();await tick();assert.equal(calls.length,2);
  b.jumpToDefinition(editorB);await tick();b.dispose();pending.shift()();await tick();assert.equal(calls.length,2);
 }finally{editorA.destroy();editorB.destroy();a.dispose();b.dispose();background.dispose();client.workspace.dispose();client.disconnect();await dom.dispose();}
});

test('Cmd-click on PHP declarations opens inline usages and on calls goes directly to the definition', {timeout: 30000}, async () => {
	const dom = await editorHarness(), root = await fixtures('inline'), runtime = createTestLanguageRuntime();
	const source = [
		'<?php',
		'final class DefaultDialect {',
		'    private const string LABELLED_PAIR_PATTERN = "a";',
		'    public function process() { return self::LABELLED_PAIR_PATTERN; }',
		'    public function run() { $this->process(); $this->process(); }',
		'}',
		'$dialect = new DefaultDialect();',
	].join('\n');
	const file = path.join(root, 'DefaultDialect.php');
	await writeFile(file, source);
	await writeFile(path.join(root, 'composer.json'), '{}');
	const calls = [], remembered = [];
	const navigation = new LspNavigation({...options, runtime, beforeJump: () => remembered.push(view.state.selection.main.head)},
		[phpAdapter(process.execPath, intelephense, '')]);
	navigation.setWorkspaceRoot(root);
	const view = new EditorView({parent: dom.container(), doc: source, extensions: navigation.extensionFor(file)});
	const client = LSPPlugin.get(view).client;
	const request = client.request.bind(client);
	client.request = (method, params) => { calls.push([method, params]); return request(method, params); };
	const popup = () => view.dom.querySelector('.so-symbol-popup');
	const rows = () => [...view.dom.querySelectorAll('.so-symbol-row')];
	const cmdClick = pos => {
		view.posAtCoords = () => pos;
		view.contentDOM.dispatchEvent(new window.MouseEvent('mousedown', {bubbles: true, cancelable: true, metaKey: true, button: 0}));
	};
	const key = key => document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', {key, bubbles: true, cancelable: true}));
	const until = async predicate => {
		for (let i = 0; i < 250; i++) {
			if (predicate()) return;
			await new Promise(resolve => setTimeout(resolve, 10));
		}
		assert.fail(JSON.stringify({calls, popup:popup()?.textContent, cursor:view.state.selection.main.head}));
	};
	try {
		await client.initializing;
		await navigation.symbols(undefined, file);
		const declaration = source.indexOf('LABELLED_PAIR_PATTERN');
		const usage = source.lastIndexOf('LABELLED_PAIR_PATTERN');
		cmdClick(declaration + 4);
		await until(() => popup()?.querySelector('strong'));
		assert.equal(rows().length, 1);
		assert.match(popup().textContent, /Usages of LABELLED_PAIR_PATTERN/);
		assert.match(rows()[0].textContent, /DefaultDialect.php:4.*self::LABELLED_PAIR_PATTERN/);
		assert.equal(view.dom.querySelector('.cm-panels, .cm-lsp-reference-panel'), null);
		assert.equal(calls.filter(([method]) => method === 'textDocument/references').length, 1);
		assert.equal(calls.at(-1)[1].context.includeDeclaration, false);
		rows()[0].click();
		assert.equal(view.state.selection.main.head, usage);
		assert.deepEqual(remembered, [declaration + 4]);
		assert.equal(popup(), null);
		cmdClick(usage + 1);
		await until(() => view.state.selection.main.head === declaration);
		assert.equal(popup(), null);
		cmdClick(source.indexOf('process') + 1);
		await until(() => rows().length === 2);
		assert.equal(document.activeElement, popup().querySelector('[role=listbox]'));
		rows()[1].scrollIntoView = () => {};
		key('ArrowDown');
		assert.equal(rows()[1].getAttribute('aria-selected'), 'true');
		key('Enter');
		assert.equal(view.state.selection.main.head, source.lastIndexOf('process'));
		cmdClick(source.indexOf('DefaultDialect') + 1);
		await until(() => rows().length === 1);
		assert.match(rows()[0].textContent, /DefaultDialect.php:7/);
		key('Escape');
		assert.equal(popup(), null);
		assert.equal(view.hasFocus, true);
		assert.equal(remembered.length, 3);
	} finally {
		view.destroy();
		navigation.dispose();
		await runtime.dispose();
		await dom.dispose();
	}
});

test('symbol chooser cancels stale replies, deduplicates results and routes cross-file choices', async () => {
	const dom = await editorHarness(), opened = [], pending = [];
	const client = new LSPClient({workspace: c => new ViewerWorkspace(c, async () => null, () => 'php', async () => '    call();')});
	const runtime = {acquire: () => ({value: {endpoint: {client, workspace: client.workspace}},
		ready: Promise.resolve(), current: true, release() {}})};
	const navigation = new LspNavigation({...options, runtime, display: async file => {opened.push(file); return null;}},
		[{...phpAdapter('', '', ''), projectRoot: () => '/root'}]);
	navigation.setWorkspaceRoot('/root');
	const view = new EditorView({parent: dom.container(), doc: 'call', extensions: navigation.extensionFor('/root/src.php')});
	const tick = () => new Promise(resolve => setImmediate(resolve));
	const target = name => ({uri: 'file:///root/' + name + '.php', range: {start: {line: 0, character: 4}, end: {line: 0, character: 8}}});
	const decl = {uri: 'file:///root/src.php', range: {start: {line: 0, character: 0}, end: {line: 0, character: 4}}};
	const popup = () => view.dom.querySelector('.so-symbol-popup');
	client.request = method => new Promise(resolve => pending.push({method, resolve}));
	const answer = async (method, result) => {
		const next = pending.shift();
		assert.equal(next.method, 'textDocument/' + method);
		next.resolve(result);
		await tick();
	};
	try {
		navigation.jumpToDefinition(view);
		await answer('definition', decl);
		document.dispatchEvent(new window.KeyboardEvent('keydown', {key: 'Escape'}));
		await answer('references', [target('late')]);
		assert.equal(popup(), null);
		navigation.jumpToDefinition(view);
		await answer('definition', decl);
		await answer('references', [decl, target('one'), target('one'), target('two')]);
		assert.equal(popup().querySelectorAll('[role=option]').length, 2);
		assert.equal(popup().querySelector('strong').textContent, 'call');
		document.body.dispatchEvent(new window.MouseEvent('mousedown', {bubbles: true}));
		assert.equal(popup(), null);
		navigation.jumpToDefinition(view);
		await answer('definition', [target('first'), target('second')]);
		assert.match(popup().textContent, /Definitions of call/);
		document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', {key:'s', bubbles:true}));
		assert.equal(popup().querySelectorAll('[role=option]').length, 2);
		document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', {key:'e', bubbles:true}));
		assert.equal(popup().querySelectorAll('[role=option]').length, 1);
		popup().querySelector('[role=option]').click();
		assert.deepEqual(opened, ['/root/second.php']);
		assert.equal(popup(), null);
		navigation.jumpToDefinition(view);
		await answer('definition', decl);
		await answer('references', []);
		assert.match(popup().textContent, /No usages found/);
		view.dispatch({selection: {anchor: 2}});
		assert.equal(popup(), null);
		navigation.jumpToDefinition(view);
		view.destroy();
		await answer('definition', target('stale'));
		assert.deepEqual(opened, ['/root/second.php']);
	} finally {
		view.destroy();
		navigation.dispose();
		client.workspace.dispose();
		await dom.dispose();
	}
});
