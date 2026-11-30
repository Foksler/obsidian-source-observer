import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { configureRipgrep, resolveRipgrep, ripgrepCandidates } from '../src/files/rgRunner.ts';

async function executable(t, name = 'custom-ripgrep') {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'source-observer-rg-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, name);
	await writeFile(file, '#!/bin/sh\n');
	await chmod(file, 0o755);
	return { dir, file };
}

test('candidates include the editor ripgrep for this platform after system locations', () => {
	const candidates = ripgrepCandidates('/home/u', 'darwin', 'arm64', '/custom/bin');
	assert.equal(candidates[0], '/custom/bin/rg');
	const brew = candidates.indexOf('/opt/homebrew/bin/rg');
	const cursor = candidates.indexOf('/Applications/Cursor.app/Contents/Resources/app/node_modules/@cursor/ripgrep-darwin-arm64/bin/rg');
	assert.ok(brew >= 0 && cursor > brew);
	assert.ok(candidates.includes('/Applications/Cursor.app/Contents/Resources/app/node_modules/@vscode/ripgrep/bin/rg'));
	assert.ok(candidates.includes('/home/u/Applications/Visual Studio Code.app/Contents/Resources/app/node_modules/@vscode/ripgrep/bin/rg'));
	assert.ok(!candidates.some((candidate) => candidate.includes('ripgrep-darwin-x64')));
});

test('a configured executable wins over auto-detection', async (t) => {
	const { file } = await executable(t);
	configureRipgrep(` ${file} `);
	t.after(() => configureRipgrep(''));
	assert.deepEqual(await resolveRipgrep(), { executable: file, source: 'configured', configuredPath: file });
});

test('a configured path under the home folder accepts a tilde', async (t) => {
	const { dir, file } = await executable(t);
	const home = process.env.HOME;
	process.env.HOME = dir;
	t.after(() => { process.env.HOME = home; configureRipgrep(''); });
	configureRipgrep('~/custom-ripgrep');
	assert.equal((await resolveRipgrep()).executable, file);
});

test('an unusable configured path falls back to auto-detection and reports why', async (t) => {
	const { dir } = await executable(t);
	t.after(() => configureRipgrep(''));
	for (const configured of [path.join(dir, 'missing-rg'), dir]) {
		configureRipgrep(configured);
		const found = await resolveRipgrep();
		assert.equal(found.configuredPath, configured);
		assert.equal(found.configuredError, 'not an executable file');
		assert.notEqual(found.source, 'configured');
	}
});

test('an unusable configured path is checked again after a while', async (t) => {
	const { dir } = await executable(t);
	const later = path.join(dir, 'later-rg');
	mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
	t.after(() => { mock.timers.reset(); configureRipgrep(''); });
	configureRipgrep(later);
	assert.equal((await resolveRipgrep()).configuredError, 'not an executable file');
	await writeFile(later, '#!/bin/sh\n');
	await chmod(later, 0o755);
	assert.equal((await resolveRipgrep()).configuredError, 'not an executable file', 'result is cached briefly');
	mock.timers.tick(31_000);
	assert.equal((await resolveRipgrep()).source, 'configured');
});

test('changing the path during a lookup does not keep the stale result', async (t) => {
	const first = await executable(t, 'first-rg');
	const second = await executable(t, 'second-rg');
	t.after(() => configureRipgrep(''));
	configureRipgrep(first.file);
	const stale = resolveRipgrep();
	configureRipgrep(second.file);
	assert.equal((await stale).executable, first.file);
	assert.equal((await resolveRipgrep()).executable, second.file);
});
