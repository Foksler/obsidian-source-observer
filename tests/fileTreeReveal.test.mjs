import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rename, writeFile, rm, symlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { build } from 'esbuild';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { promises as fsPromises } from 'node:fs';

const bundle = await build({ stdin: { contents: "export { FileTree } from './src/ui/fileTree.ts'; export {SearchRuntime} from './src/search/SearchRuntime.ts';export {getRegisteredWorktrees} from './src/git/WorktreeDiscovery.ts';", resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'esm', write: false,
 plugins: [{ name: 'tree-test', setup(api) {
  api.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'obsidian', namespace: 'shim' }));
  api.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({ contents: 'export function setIcon(element, name) { element.icon = name; } export function setTooltip(element, text) { element.tooltip = text; }', loader: 'js' }));

  api.onLoad({ filter: /.*/, namespace: 'search' }, () => ({ contents: 'export async function getRegisteredWorktrees() { return []; }', loader: 'js' }));
 } }] });
const { FileTree, SearchRuntime,getRegisteredWorktrees } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
class Element {
 children = []; dataset = {}; attrs = {}; classes = new Set(); listeners = new Map(); scrollTop = 0;
 constructor(options = {}, document = { activeElement: null }) { this.ownerDocument = document; for (const cls of (options.cls ?? '').split(' ')) this.classes.add(cls); }
 setAttribute(key, value) { this.attrs[key] = value; }
 setText(value) { this.textContent = value; }
 setCssProps() {} addClass(cls) { this.classes.add(cls); } removeClass(cls) { this.classes.delete(cls); }
 toggleClass(cls, on) { if (on) this.addClass(cls); else this.removeClass(cls); }
 empty() { this.children = []; } addEventListener(key, fn) { this.listeners.set(key, fn); }
 createDiv(options) { const child = new Element(options, this.ownerDocument); child.parent = this; this.children.push(child); return child; }
 createSpan(options) { return this.createDiv(options); }
 querySelectorAll(selector) { const cls = selector.slice(1); return this.children.flatMap(child => [...(child.classes.has(cls) ? [child] : []), ...child.querySelectorAll(selector)]); }
 contains(element) { return element === this || this.children.some(child => child.contains(element)); }
 focus() { this.ownerDocument.activeElement = this; this.listeners.get('focus')?.(); }
 scrollIntoView() { this.scrolled = true; }
}
async function setup(hidden = true) {
 const root = await mkdtemp(path.join(os.tmpdir(), 'so-reveal-'));
 await mkdir(path.join(root, 'src', 'nested'), { recursive: true });
 const file = path.join(root, 'src', 'nested', 'Current.php');
 await writeFile(file, '<?php');
 const container = new Element(), opened = [];
 const tree = new FileTree(container, hidden, file => opened.push(file));
 const search=new SearchRuntime(getRegisteredWorktrees);tree.setSearchRuntime(search);
 await tree.loadPath(root);
 return { root, file, container, tree, opened, async cleanup() { tree.dispose();search.dispose(); await rm(root, { recursive: true, force: true }); } };
}

test('Locate expands lazy ancestors, selects and scrolls the current file without reopening it', async () => {
 const fixture = await setup();
 try {
  const { tree, file, container, opened } = fixture;
  container.empty(); // A filtered list must be replaced with the directory tree.
  assert.equal(await tree.reveal(file), true);
  const rows = container.querySelectorAll('.so-tree-row');
  assert.deepEqual(rows.map(row => row.dataset.path), [fixture.root, path.dirname(path.dirname(file)), path.dirname(file), file]);
  assert.ok(rows.slice(0, -1).every(row => row.attrs['aria-expanded'] === 'true'));
  const selected = rows.at(-1);
  assert.equal(selected.attrs['aria-selected'], 'true');
  assert.equal(container.ownerDocument.activeElement, selected);
  assert.ok(selected.scrolled);
  assert.deepEqual(tree.getSelectedPath(), { path: file, isDirectory: false });
  assert.deepEqual(opened, []);
 } finally { await fixture.cleanup(); }
});

test('Locate respects root boundaries, hidden files and excluded worktrees', async () => {
 const fixture = await setup(false);
 try {
  const { tree, root } = fixture;
  await writeFile(path.join(root, '.hidden.php'), '<?php');
  await mkdir(path.join(root, 'worktrees'), { recursive: true });
  await writeFile(path.join(root, 'worktrees', 'Other.php'), '<?php');
  assert.equal(await tree.reveal(path.join(root, '..', 'outside.php')), false);
  assert.equal(await tree.reveal(path.join(root, '.hidden.php')), false);
  assert.equal(await tree.reveal(path.join(root, 'worktrees', 'Other.php')), false);
  assert.equal(tree.getSelectedPath(), null);
 } finally { await fixture.cleanup(); }
});

test('late Locate cannot select or replace the tree after switching folders', async () => {
 const fixture = await setup();
 try {
  const { tree, root, file, container } = fixture;
  const readDir = tree.readDir.bind(tree);
  let resume;
  tree.readDir = async (...args) => { if (args[0] === path.join(root, 'src')) await new Promise(resolve => { resume = resolve; }); return readDir(...args); };
  const locating = tree.reveal(file);
  await tree.loadPath(path.join(root, 'src', 'nested'));
  resume();
  assert.equal(await locating, false);
  assert.equal(tree.getSelectedPath(), null);
  assert.equal(container.querySelectorAll('.so-tree-row')[0].dataset.path, path.dirname(file));
 } finally { await fixture.cleanup(); }
});

test('folder disclosure follows expansion and collapse without opening a file', async () => {
 const fixture = await setup();
 try {
  const { tree, file, container, opened } = fixture;
  await tree.reveal(file);
  const rows = container.querySelectorAll('.so-tree-row');
  const directory = rows[1];
  const chevron = directory.querySelectorAll('.so-tree-chevron')[0];
  const icon = directory.querySelectorAll('.so-tree-icon')[0];
  assert.equal(chevron.icon, 'chevron-down');
  assert.equal(icon.dataset.icon, 'folder-src-open');
  directory.listeners.get('click')();
  assert.equal(directory.attrs['aria-expanded'], 'false');
  assert.equal(chevron.icon, 'chevron-right');
  assert.equal(icon.dataset.icon, 'folder-src');
  assert.ok(container.querySelectorAll('.so-tree-children')[1].classes.has('so-tree-children-hidden'));
  directory.listeners.get('click')();
  assert.equal(directory.attrs['aria-expanded'], 'true');
  assert.equal(chevron.icon, 'chevron-down');
  assert.equal(icon.dataset.icon, 'folder-src-open');
  assert.deepEqual(opened, []);
 } finally { await fixture.cleanup(); }
});

test('refresh shows new empty and nested folders without reopening the root or losing tree state', async () => {
 const fixture = await setup();
 try {
  const { tree, root, file, container, opened } = fixture;
  await tree.reveal(file);
  container.scrollTop = 173;
  await mkdir(path.join(root, 'new-empty'));
  await mkdir(path.join(root, 'src', 'nested', 'new-child'));
  await tree.refresh();
  const rows = container.querySelectorAll('.so-tree-row');
  assert.ok(rows.some(row => row.dataset.path === path.join(root, 'new-empty')));
  assert.ok(rows.some(row => row.dataset.path === path.join(root, 'src', 'nested', 'new-child')));
  assert.ok(rows.filter(row => [root, path.join(root, 'src'), path.dirname(file)].includes(row.dataset.path)).every(row => row.attrs['aria-expanded'] === 'true'));
  assert.deepEqual(tree.getSelectedPath(), { path: file, isDirectory: false });
  assert.equal(container.ownerDocument.activeElement.dataset.path, file);
  assert.equal(container.scrollTop, 173);
  assert.deepEqual(opened, []);
 } finally { await fixture.cleanup(); }
});

test('refresh handles renames and deletions and refreshes cached collapsed branches', async () => {
 const fixture = await setup();
 try {
  const { tree, root, file, container } = fixture;
  await tree.reveal(file);
  const src = container.querySelectorAll('.so-tree-row').find(row => row.dataset.path === path.join(root, 'src'));
  src.listeners.get('click')();
  const renamed = path.join(path.dirname(file), 'Renamed.php');
  await rename(file, renamed);
  await tree.refresh();
  assert.deepEqual(tree.getSelectedPath(), { path: root, isDirectory: true });
  const refreshed = container.querySelectorAll('.so-tree-row').find(row => row.dataset.path === path.join(root, 'src'));
  assert.equal(refreshed.attrs['aria-expanded'], 'false');
  refreshed.listeners.get('click')();
  let rows = container.querySelectorAll('.so-tree-row');
  assert.ok(rows.some(row => row.dataset.path === renamed));
  assert.ok(!rows.some(row => row.dataset.path === file));
  await rm(path.dirname(file), { recursive: true });
  await tree.refresh();
  rows = container.querySelectorAll('.so-tree-row');
  assert.ok(!rows.some(row => row.dataset.path === path.dirname(file)));
 } finally { await fixture.cleanup(); }
});

test('refresh keeps the active filename filter and includes newly created matching files', async () => {
 const fixture = await setup();
 try {
  const { tree, root, container } = fixture;
  await tree.search('Current');
  const added = path.join(root, 'CurrentNew.php');
  await writeFile(added, '<?php');
  tree.searchRuntime.invalidate(root);
  await tree.refresh();
  assert.deepEqual(container.querySelectorAll('.so-tree-row').map(row => row.dataset.path).sort(), [fixture.file, added].sort());
 } finally { await fixture.cleanup(); }
});

test('unchanged refresh preserves existing rows and late refresh cannot replace another folder', async () => {
 const fixture = await setup();
 try {
  const { tree, root, container } = fixture;
  const original = container.querySelectorAll('.so-tree-row')[0];
  await tree.refresh();
  assert.equal(container.querySelectorAll('.so-tree-row')[0], original);
  const readDir = tree.readDir.bind(tree);
  let resume;
  tree.readDir = async (...args) => { if (args[0] === root) await new Promise(resolve => { resume = resolve; }); return readDir(...args); };
  const updating = tree.refresh();
  const next = path.join(root, 'src', 'nested');
  await tree.loadPath(next);
  resume();
  await updating;
  assert.equal(container.querySelectorAll('.so-tree-row')[0].dataset.path, next);
  assert.equal(tree.getSelectedPath(), null);
 } finally { await fixture.cleanup(); }
});

test('right click selects roots, folders and files without opening or expanding them', async () => {
 const fixture = await setup();
 try {
  const menus = [], selections = [];
  fixture.tree.onContextMenu = (...args) => menus.push(args);
  fixture.tree.onPathSelect = selection => selections.push(selection);
  const rows = fixture.container.querySelectorAll('.so-tree-row');
  for (const row of rows) {
   const expanded = row.attrs['aria-expanded'];
   let prevented = false, stopped = false;
   const event = { preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } };
   row.listeners.get('contextmenu')(event);
   assert.ok(prevented && stopped);
   assert.equal(row.attrs['aria-expanded'], expanded);
   assert.equal(row.attrs['aria-selected'], 'true');
   assert.equal(fixture.container.ownerDocument.activeElement, row);
   assert.deepEqual(menus.at(-1), [{ path: row.dataset.path, isDirectory: true }, event, row, fixture.root]);
  }
  await fixture.tree.reveal(fixture.file);
  const file = fixture.container.querySelectorAll('.so-tree-row').at(-1);
  file.listeners.get('contextmenu')({ preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(menus.at(-1)[0], { path: fixture.file, isDirectory: false });
  assert.deepEqual(fixture.opened, []);
  assert.ok(selections.length >= 2);
 } finally { await fixture.cleanup(); }
});

test('filtered results support mouse and keyboard context menus, with disposed rows inert', async () => {
 const fixture = await setup();
 try {
  const menus = [];
  fixture.tree.onContextMenu = selection => menus.push(selection);
  await fixture.tree.search('Current');
  const row = fixture.container.querySelectorAll('.so-tree-row')[0];
  const event = { preventDefault() {}, stopPropagation() {} };
  row.listeners.get('contextmenu')(event);
  row.listeners.get('keydown')({ ...event, key: 'F10', shiftKey: true });
  row.listeners.get('keydown')({ ...event, key: 'ContextMenu' });
  assert.deepEqual(menus, Array(3).fill({ path: fixture.file, isDirectory: false }));
  assert.deepEqual(fixture.opened, []);
  fixture.tree.dispose();
  row.listeners.get('contextmenu')(event);
  assert.equal(menus.length, 3);
 } finally { await fixture.cleanup(); }
});

test('symlinked folders expand through the link, keep in-root paths and mark broken links', async () => {
 const fixture = await setup();
 const outside = await mkdtemp(path.join(os.tmpdir(), 'so-link-target-'));
 try {
  const { tree, root, container } = fixture;
  await mkdir(path.join(outside, 'skills'));
  await writeFile(path.join(outside, 'skills', 'SKILL.md'), '# skill');
  await writeFile(path.join(outside, 'CLAUDE.md'), '# memory');
  await symlink(path.join(outside, 'skills'), path.join(root, 'skills'));
  await symlink(path.join(outside, 'CLAUDE.md'), path.join(root, 'CLAUDE.md'));
  await symlink(path.join(root, 'missing'), path.join(root, 'broken'));
  await symlink(root, path.join(root, 'src', 'cycle'));
  const search=new SearchRuntime(getRegisteredWorktrees);tree.setSearchRuntime(search);
 await tree.loadPath(root);
  const rowFor = target => container.querySelectorAll('.so-tree-row').find(row => row.dataset.path === target);
  const skills = rowFor(path.join(root, 'skills')), memory = rowFor(path.join(root, 'CLAUDE.md')), broken = rowFor(path.join(root, 'broken'));
  assert.equal(skills.dataset.directory, 'true');
  assert.ok(skills.classes.has('so-tree-symlink'));
  const original = await realpath(path.join(outside, 'skills'));
  const badge = row => row.children.find(child => child.classes.has('so-tree-link-badge'));
  assert.equal(badge(skills).tooltip, `Link → ${original}`);
  assert.equal(badge(broken).tooltip, `Broken link → ${path.join(root, 'missing')}`);
  assert.equal(memory.dataset.directory, 'false');
  assert.ok(memory.classes.has('so-tree-symlink'));
  assert.equal(broken.dataset.directory, 'false');
  assert.ok(broken.classes.has('so-tree-symlink-broken'));
  const skill = path.join(root, 'skills', 'SKILL.md');
  assert.equal(await tree.reveal(skill), true);
  assert.deepEqual(tree.getSelectedPath(), { path: skill, isDirectory: false });
  // A link back to the root opens one level per step instead of recursing.
  assert.equal(await tree.reveal(path.join(root, 'src', 'cycle', 'src', 'nested', 'Current.php')), true);
  const menus = [];
  tree.onContextMenu = selection => menus.push(selection);
  rowFor(path.join(root, 'skills')).listeners.get('contextmenu')({ preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(menus, [{ path: path.join(root, 'skills'), isDirectory: true, isSymlink: true, linkTarget: original }]);
  await rm(path.join(root, 'broken'));
  await symlink(path.join(outside, 'skills'), path.join(root, 'broken'));
  await tree.refresh();
  assert.equal(rowFor(path.join(root, 'broken')).dataset.directory, 'true');
  assert.equal(rowFor(path.join(root, 'broken')).classes.has('so-tree-symlink-broken'), false);
 } finally { await fixture.cleanup(); await rm(outside, { recursive: true, force: true }); }
});

test('Locate selects a folder and keeps it collapsed', async () => {
 const fixture = await setup();
 try {
  const { tree, file, container } = fixture;
  const folder = path.dirname(file);
  assert.equal(await tree.reveal(folder), true);
  const row = container.querySelectorAll('.so-tree-row').find(item => item.dataset.path === folder);
  assert.equal(row.attrs['aria-selected'], 'true');
  assert.equal(row.attrs['aria-expanded'], 'false');
  assert.deepEqual(tree.getSelectedPath(), { path: folder, isDirectory: true });
 } finally { await fixture.cleanup(); }
});

test('Git refresh decorates existing rows and filtered results without losing focus or scroll; reset clears badges', async () => {
 const fixture = await setup();
 const exec = promisify(execFile), git = (...args) => exec('git', ['-C', fixture.root, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args]);
 try {
  const { root, tree, file, container } = fixture;
  await git('init', '--quiet'); await git('add', '.'); await git('commit', '--quiet', '-m', 'fixture');
  await tree.reveal(file);
  const rows = container.querySelectorAll('.so-tree-row'), row = rows.at(-1);
  const directory = rows.find(item => item.dataset.path === path.join(root, 'src'));
  row.focus(); container.scrollTop = 127;
  await writeFile(file, 'modified');
  await tree.refreshGitStatus();
  assert.equal(container.querySelectorAll('.so-tree-row').at(-1), row);
  assert.equal(container.ownerDocument.activeElement, row);
  assert.equal(container.scrollTop, 127);
  assert.equal(row.dataset.gitStatus, 'modified');
  assert.equal(row.querySelectorAll('.so-tree-git-badge')[0].textContent, 'M');
  assert.equal(directory.querySelectorAll('.so-tree-git-badge')[0].textContent, '●');
  await tree.search('Current');
  const filtered = container.querySelectorAll('.so-tree-row')[0];
  assert.equal(filtered.dataset.gitStatus, 'modified');
  await git('restore', '.'); await tree.refreshGitStatus();
  assert.equal(filtered.dataset.gitStatus, '');
  assert.equal(filtered.querySelectorAll('.so-tree-git-badge')[0].hidden, true);
  assert.equal(filtered.querySelectorAll('.so-tree-git-badge').length, 1);
 } finally { await fixture.cleanup(); }
});

test('a late Git snapshot cannot decorate a different folder after switching roots', async () => {
 const fixture = await setup(), original = fsPromises.stat;
 let release, started;
 const waiting = new Promise(resolve => { started = resolve; });
 try {
  fsPromises.stat = async (...args) => {
   if (args[0] === path.join(fixture.root, 'src', '.git')) {
    started(); await new Promise(resolve => { release = resolve; });
   }
   return original(...args);
  };
  const pending = fixture.tree.refreshGitStatus(); await waiting;
  await fixture.tree.loadPath(path.dirname(fixture.file));
  const row = fixture.container.querySelectorAll('.so-tree-row')[0];
  release(); await pending;
  assert.equal(fixture.container.querySelectorAll('.so-tree-row')[0], row);
  assert.equal(row.dataset.gitStatus, '');
  assert.equal(row.dataset.path, path.dirname(fixture.file));
 } finally { fsPromises.stat = original; release?.(); await fixture.cleanup(); }
});

test('first rows exclude linked checkouts before full discovery resolves, and equal results reuse rows', async () => {
 const fixture = await setup();
 const { root, tree, container } = fixture;
 try {
  await mkdir(path.join(root, 'linked'));
  await writeFile(path.join(root, 'linked', '.git'), 'gitdir: ../repo/.git/worktrees/topic\n');
  let ready, release;
  const painted = new Promise(resolve => { ready = resolve; });
  const discovery = new Promise(resolve => { release = resolve; });
  tree.discoverWorktrees = () => discovery;
  const render = tree.renderTree.bind(tree);
  tree.renderTree = () => { render(); ready(); };
  const loading = tree.loadPath(root);
  await painted;
  const paths = container.querySelectorAll('.so-tree-row').map(row => row.dataset.path);
  assert.ok(paths.includes(path.join(root, 'src')));
  assert.ok(!paths.includes(path.join(root, 'linked')));
  release([path.join(root, 'linked')]); await loading;
  await tree.search('Current');
  const first = container.querySelectorAll('.so-tree-row')[0];
  await tree.search('Current');
  assert.equal(container.querySelectorAll('.so-tree-row')[0], first);
 } finally { await fixture.cleanup(); }
});
