import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, rm, symlink, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { GitRepositoryStore } from '../src/git/GitRepositoryStore.ts';
import { readChangeBase } from '../src/git/changeBase.ts';
import { lineChanges, maxDiffLength, maxDiffLines } from '../src/git/lineChanges.ts';
import { editorHarness } from './helpers/editorHarness.mjs';

const harness = await editorHarness();
test.after(() => harness.dispose());
const exec = promisify(execFile);

async function fixture(t) {
	const outer = await realpath(await mkdtemp(path.join(os.tmpdir(), 'so-markers-')));
	const root = path.join(outer, 'nested repo');
	await mkdir(root);
	const repositories = new GitRepositoryStore();
	const file = name => path.join(root, name);
	const write = (name, content) => writeFile(file(name), content);
	async function git(...args) {
		await exec('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.test',
			'-c', 'commit.gpgSign=false', ...args]);
		repositories.invalidate();
	}
	await git('init', '-q');
	await git('config', 'core.autocrlf', 'false');
	t.after(async () => { repositories.dispose(); await rm(outer, { recursive: true, force: true }); });
	return { outer, root, repositories, file, write, git, base: name => readChangeBase(repositories, file(name)) };
}

function editor(t, repositories, options = {}) {
	const container = harness.container();
	const pane = new harness.CodePane(container, 15, 'obsidian', () => {}, undefined, undefined, { repositories, ...options });
	t.after(() => { pane.disposeView(); container.remove(); });
	const labels = () => [...container.querySelectorAll('.so-git-gutter .so-git-marker')].map(mark => mark.getAttribute('aria-label'));
	return { pane, container, labels };
}

async function until(check) {
	const deadline = Date.now() + 3000;
	while (!check() && Date.now() < deadline) await wait(10);
	assert.ok(check(), check.toString());
}

test('line runs group adjacent changes and pair replacement lines before marking surplus lines', () => {
	assert.deepEqual(lineChanges('a\nb\nc\nd\ne\nf', 'a\nB\nC\nd\nx\ny\ne\nf'), [
		{ kind: 'modified', from: 2, to: 3 }, { kind: 'added', from: 5, to: 6 },
	]);
	assert.deepEqual(lineChanges('a\nb\nc', 'X\nY\nZ\nnew'), [
		{ kind: 'modified', from: 1, to: 3 }, { kind: 'added', from: 4, to: 4 },
	]);
	assert.deepEqual(lineChanges('a\nb\nc', 'only'), [
		{ kind: 'modified', from: 1, to: 1 }, { kind: 'deleted', after: 1, count: 2 },
	]);
	assert.deepEqual(lineChanges('a\nb\nc\nd\ne\nf', 'b\ne'), [
		{ kind: 'deleted', after: 0, count: 1 }, { kind: 'deleted', after: 1, count: 2 },
		{ kind: 'deleted', after: 2, count: 1 },
	]);
	assert.deepEqual(lineChanges('a\nb', ''), [{ kind: 'deleted', after: 0, count: 2 }]);
	assert.deepEqual(lineChanges('a\r\nb\r\n', 'a\nb'), []);
	assert.deepEqual(lineChanges('a\n', 'a\n\n'), [{ kind: 'added', from: 2, to: 2 }]);
});

test('sparse edits in large files stay separate and work is bounded for huge or high-churn inputs', () => {
	const middle = 'same\n'.repeat(15000);
	assert.deepEqual(lineChanges('a\n' + middle + 'b', 'A\n' + middle + 'B'), [
		{ kind: 'modified', from: 1, to: 1 }, { kind: 'modified', from: 15002, to: 15002 },
	]);
	assert.deepEqual(lineChanges('a\n'.repeat(500), 'b\n'.repeat(500)), [{ kind: 'modified', from: 1, to: 500 }]);
	assert.deepEqual(lineChanges('a', 'b'.repeat(maxDiffLength + 1)), []);
	assert.deepEqual(lineChanges('a\n'.repeat(maxDiffLines + 1), 'b'), []);
	assert.deepEqual(lineChanges('a\nb\n'.repeat(2000), 'a\nc\n'.repeat(2000)), []);
	assert.deepEqual(lineChanges('a', 'a\0b'), []);
});

test('unborn HEAD, ignored, untracked, staged, outside, missing and binary files', async t => {
	const { git, write, base, repositories, outer } = await fixture(t);
	const outside = path.join(outer, 'outside.txt');
	await writeFile(outside, 'outside');
	assert.equal(await readChangeBase(repositories, outside), null);
	assert.equal(await base('absent'), null);
	await write('.gitignore', 'ignored\n');
	await write('ignored', 'ignored');
	await write('plain', 'new\nfile\n');
	assert.equal((await base('ignored')).text, null);
	assert.equal((await base('plain')).text, null);
	await git('add', '--', 'plain');
	assert.equal((await base('plain')).text, '');
	await write('binary', Buffer.from([1, 0, 3]));
	await write('bad-utf8', Buffer.from([0xff, 0xfe, 0xfd]));
	await git('add', 'binary', 'bad-utf8');
	await git('commit', '-qm', 'initial');
	assert.equal((await base('binary')).text, null);
	assert.equal((await base('bad-utf8')).text, null);
	await write('later', 'one\ntwo\n');
	await git('add', 'later');
	assert.equal((await base('later')).text, '');
});

test('canonical nested owner, literal unusual paths and rename source use HEAD through staged and unstaged edits', async t => {
	const { git, write, file, base, repositories, root, outer } = await fixture(t);
	await exec('git', ['-C', outer, 'init', '-q']);
	const original = '-имя [old] file.txt', renamed = '-новое имя.txt';
	const text = 'first\r\nsecond\r\nthird\r\nfourth\r\n';
	await write(original, text);
	await git('add', '--', original);
	await git('commit', '-qm', 'initial');
	await git('mv', '--', original, renamed);
	await write(renamed, text.replace('second', 'SECOND'));
	await git('add', '--', renamed);
	await write(renamed, text.replace('second', 'SECOND').replace('fourth', 'FOURTH'));
	const alias = path.join(outer, 'link');
	await symlink(file(renamed), alias);
	const result = await readChangeBase(repositories, alias);
	assert.equal(result.context.root, root);
	assert.equal(result.text, text);
	assert.equal((await base(renamed)).text, text);
	const { pane, labels } = editor(t, repositories);
	await pane.open(alias);
	await until(() => labels().length === 2);
	assert.deepEqual(labels(), ['Modified line 2', 'Modified line 4']);
});

test('real CodeMirror gutter tracks unsaved text, saves, commits, resets and external reloads', async t => {
	const { git, write, file, repositories, root } = await fixture(t);
	await write('doc.txt', 'a\nb\nc\nd\ne');
	await git('add', 'doc.txt');
	await git('commit', '-qm', 'initial');
	let owner;
	const { pane, container, labels } = editor(t, repositories, { onRepositoryChange: context => { owner = context; } });
	const view = await pane.open(file('doc.txt'));
	const strip = container.querySelector('.cm-lineNumbers + .so-git-gutter');
	assert.ok(strip);
	await until(() => owner?.root === root);
	assert.deepEqual(labels(), []);
	view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'b\nd' } });
	await until(() => labels().length === 3);
	assert.equal(pane.dirty, true);
	assert.deepEqual(labels(), ['Deleted 1 line at start of file', 'Deleted 1 line after line 1', 'Deleted 1 line after line 2']);
	assert.ok(strip.querySelector('.so-git-deleted-end'));
	assert.equal(view.contentDOM.getAttribute('aria-description'), 'Deleted 1 line at start of file');
	assert.equal(await pane.save(), 'ready');
	await pane.refreshGitMarkers();
	assert.equal(labels().length, 3);
	await git('commit', '-qam', 'remove lines');
	await pane.refreshGitMarkers();
	await until(() => !labels().length);
	assert.equal(container.querySelector('.so-git-gutter'), strip);
	await git('reset', '--soft', 'HEAD~1');
	await pane.refreshGitMarkers();
	await until(() => labels().length === 3);
	await git('reset', '--hard', 'HEAD');
	await pane.reloadIfChanged();
	assert.equal(view.state.sliceDoc(), 'a\nb\nc\nd\ne');
	await write('doc.txt', 'a\nx\ny\nb\nc\nd\ne\n');
	await pane.reloadIfChanged();
	await until(() => labels().length === 2);
	assert.deepEqual(labels(), ['Added lines 2-3', 'Added lines 2-3']);
	view.dispatch({ selection: { anchor: view.state.doc.line(3).from } });
	assert.equal(view.contentDOM.getAttribute('aria-description'), 'Added lines 2-3');
	assert.equal(view.contentDOM.querySelector('.so-git-marker'), null);
});

test('switches discard delayed Git output and opening never waits on status', { timeout: 5000 }, async t => {
	const { git, file, write, repositories } = await fixture(t);
	await write('slow', 'before');
	await write('fast', 'same');
	await git('add', 'slow', 'fast');
	await git('commit', '-qm', 'initial');
	await write('slow', 'after');
	const started = Promise.withResolvers(), resume = Promise.withResolvers();
	let calls = 0;
	const delayed = {
		resolve: repositories.resolve.bind(repositories),
		async read(context) {
			if (++calls === 1) { started.resolve(); await resume.promise; }
			return repositories.read(context);
		},
	};
	const { pane, labels } = editor(t, delayed);
	await pane.open(file('slow'));
	await started.promise;
	const view = await pane.open(file('fast'));
	view.dispatch({ changes: { from: 4, insert: '\nadded' } });
	await until(() => labels()[0] === 'Added line 2');
	resume.resolve();
	await wait(200);
	assert.deepEqual(labels(), ['Added line 2']);
	assert.equal(calls, 2);
});

test('read-only preview, binary editor and huge document do not request Git', async t => {
	const { write, file } = await fixture(t);
	let calls = 0;
	const spy = { async resolve() { calls++; return { state: 'outside' }; } };
	await write('preview', 'hello');
	await write('binary', 'hello\0world');
	await write('huge', 'x\n'.repeat(maxDiffLines + 1));
	const preview = editor(t, spy, { readOnly: true });
	await preview.pane.open(file('preview'));
	assert.equal(preview.container.querySelector('.so-git-gutter'), null);
	const main = editor(t, spy);
	await main.pane.open(file('binary'));
	await main.pane.open(file('huge'));
	await main.pane.refreshGitMarkers();
	await wait(40);
	assert.equal(calls, 0);
});

test('staging a new file marks every real line and a checkout refreshes HEAD even when status stays clean', async t => {
	const { git, file, write, repositories } = await fixture(t);
	await write('doc', 'one\ntwo\n');
	let ready = false;
	const { pane, labels } = editor(t, repositories, { onRepositoryChange: context => { ready = !!context; } });
	const view = await pane.open(file('doc'));
	await until(() => ready);
	assert.deepEqual(labels(), []);
	await git('add', 'doc');
	await pane.refreshGitMarkers();
	await until(() => labels().length === 2);
	assert.deepEqual(labels(), ['Added lines 1-2', 'Added lines 1-2']);
	await git('commit', '-qm', 'initial');
	await pane.refreshGitMarkers();
	await until(() => !labels().length);
	await write('doc', 'one\nchanged\n');
	await git('commit', '-qam', 'second');
	await pane.reloadIfChanged();
	await pane.refreshGitMarkers();
	assert.equal(view.state.sliceDoc(), 'one\nchanged\n');
	await git('checkout', '-q', '--detach', 'HEAD~1');
	// Git's notification can arrive before the filesystem content event.
	await pane.refreshGitMarkers();
	await until(() => labels()[0] === 'Modified line 2');
	await pane.reloadIfChanged();
	assert.equal(view.state.sliceDoc(), 'one\ntwo\n');
	await pane.refreshGitMarkers();
	assert.deepEqual(labels(), []);
});
