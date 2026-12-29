import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_SETTINGS, resolveSourceLink, verifySourceTarget } from '../src/app/index.ts';

const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'source-link-')));
test.after(() => rm(dir, { recursive: true, force: true }));
const workspace = path.join(dir, 'callsrunner'), project = path.join(workspace, 'router');
const filePath = path.join(project, 'go.mod');
await mkdir(project, { recursive: true });
await writeFile(filePath, 'module example.invalid/router\n\ngo 1.24\n');
const link = { action: 'code-dock', vault: 'context-docs', file: 'router/go.mod', line: '3', column: '4' };
function resolve(changes = {}, openedFolderPaths = [workspace], settings = {}) {
	return resolveSourceLink({ ...link, ...changes }, link.vault, {
		...DEFAULT_SETTINGS, lastOpenedPath: workspace, openedFolderPaths, ...settings,
	});
}

test('open a workspace-relative file or prefer the explicitly named project tab', () => {
	const target = { filePath, line: 3, column: 4, rootPath: workspace };
	assert.deepEqual(resolve(), target);
	assert.deepEqual(resolve({ action: 'source-observer' }), target, 'links from before the rename');
	assert.equal(resolve({ action: 'other' }), null);
	assert.deepEqual(resolve({}, null), target);
	assert.deepEqual(resolve({}, [project, workspace]), { ...target, rootPath: project });
	assert.deepEqual(resolve({ file: 'callsrunner/router/go.mod' }, [project, workspace]), target);
	assert.equal(resolve({}, []), null);
	assert.equal(resolve({}, ['.']), null);
	assert.equal(resolve({}, [dir]), null);
});

test('decode URI components once, including Unicode, spaces, reserved characters and literal escapes', async () => {
	const name = 'Привет 😀 #1 + & %2F.ts';
	await writeFile(path.join(project, name), 'sample');
	const url = new URL('obsidian://code-dock?vault=context-docs&file=' + encodeURIComponent('router/' + name));
	const target = resolveSourceLink({ action: url.hostname, ...Object.fromEntries(url.searchParams) }, link.vault,
		{ ...DEFAULT_SETTINGS, openedFolderPaths: [workspace] });
	assert.deepEqual(target, { rootPath: workspace, filePath: path.join(project, name), line: 1, column: 1 });
});

test('reject invalid coordinates, unexpected fields and missing or mismatched destinations', () => {
	for (const value of ['0', '-1', '+2', '1.2', '2e3', '4x', ' 1', '', '9007199254740992', null, ['3']]) {
		assert.equal(resolve({ line: value }), null);
		assert.equal(resolve({ column: value }), null);
	}
	for (const changes of [{ action: 'open' }, { vault: '' }, { vault: 'elsewhere' }, { file: undefined },
		{ command: 'open' }, { path: filePath }, { root: project }, { hash: 'position' }]) {
		assert.equal(resolve(changes), null);
	}
});

test('reject traversal, absolute paths, non-files and excluded entries', () => {
	for (const file of ['', filePath, 'router', 'callsrunner/router', 'router/', 'router//go.mod', 'router/./go.mod',
		'router/../router/go.mod', 'router/..\\router/go.mod', 'router/\0go.mod', 'router/go.mod\n',
		'C:/router/go.mod', 'file:///router/go.mod', 'router/missing', 'router/GO.MOD', 'router/%2e%2e/router/go.mod']) {
		assert.equal(resolve({ file }), null, file);
	}
	assert.equal(resolve({}, [workspace], { excludedFiles: ['router/go.mod'] }), null);
});

test('reject duplicate project names and multiple workspace matches regardless of active tab', async () => {
	const other = path.join(dir, 'other'), duplicate = path.join(other, 'router');
	await mkdir(duplicate, { recursive: true });
	assert.equal(resolve({}, [project, duplicate]), null);
	await writeFile(path.join(duplicate, 'go.mod'), 'second');
	assert.equal(resolve({}, [other, workspace]), null);
	assert.equal(resolve({}, [workspace, other]), null);
});

test('reject redirected roots, symlinked files and directories, including sibling-prefix escapes', async () => {
	const sibling = path.join(dir, 'callsrunner-other');
	await mkdir(sibling);
	await writeFile(path.join(sibling, 'go.mod'), 'outside');
	await symlink(sibling, path.join(workspace, 'outside'), 'dir');
	await symlink(path.join(sibling, 'go.mod'), path.join(project, 'alias'));
	await symlink(filePath, path.join(project, 'inside'));
	await symlink(project, path.join(dir, 'redirected'), 'dir');
	for (const file of ['outside/go.mod', 'router/alias', 'router/inside']) assert.equal(resolve({ file }), null);
	assert.equal(resolve({ file: 'redirected/go.mod' }, [path.join(dir, 'redirected')]), null);
	assert.equal(verifySourceTarget({ rootPath: workspace, filePath: path.join(sibling, 'go.mod') }), false);
});
