import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';

const tempDir = await mkdtemp(path.join(process.cwd(), 'tests', '.syntax-languages-'));
const bundlePath = path.join(tempDir, 'syntaxLanguages.mjs');
await build({
	stdin: {
		contents: `export { firstLineOf, streamLanguage, streamLineTokens, streamTokenRanges, syntaxForFile } from './src/ui/syntaxLanguages.ts';
export { darkPlusHighlight, monokaiHighlight, obsidianHighlight } from './src/ui/editorThemes.ts';
export { oneDarkHighlightStyle } from '@codemirror/theme-one-dark';`,
		resolveDir: process.cwd(),
		sourcefile: 'syntax-languages-test-entry.ts',
	},
	bundle: true,
	packages: 'external',
	platform: 'node',
	format: 'esm',
	outfile: bundlePath,
});
const { firstLineOf, streamLanguage, streamLineTokens, streamTokenRanges, syntaxForFile, darkPlusHighlight, monokaiHighlight, obsidianHighlight, oneDarkHighlightStyle } = await import(pathToFileURL(bundlePath).href);

test.after(async () => rm(tempDir, { recursive: true, force: true }));

test('files resolve by PHP rules, exact name, extension, name prefix and then shebang or content', () => {
	const cases = [
		['/p/app/Http/Kernel.php', undefined, 'php'],
		['/p/artisan', '#!/usr/bin/env php', 'php'],
		['/p/main.go', undefined, 'go'],
		['/p/values.yaml', undefined, 'yaml'],
		['/home/.config/gh/hosts.yml', undefined, 'yaml'],
		['/home/.config/cr-backup/secrets.json', undefined, 'json'],
		['/home/.config/cr-backup/env', undefined, 'properties'],
		['/home/.config/git/config', undefined, 'properties'],
		['/home/.config/git/config', '# user\n[user]\n\tname = A\n', 'properties'],
		['/home/.config/ghostty/config', 'theme = dark\nfont-size = 14\n', 'properties'],
		['/home/.config/argocd/config', 'contexts:\n- name: prod\n  server: x\ncurrent-context: prod\n', 'yaml'],
		['/home/.kube/config', 'apiVersion: v1\nclusters: []\n', 'yaml'],
		['/home/.ssh/config', 'Host prod\n  HostName 10.0.0.1\n', 'properties'],
		['/repo/.git/config', undefined, 'properties'],
		['/p/.env', undefined, 'properties'],
		['/p/.env.local', undefined, 'properties'],
		['/p/setup.cfg', undefined, 'properties'],
		['/p/.editorconfig', undefined, 'properties'],
		['/p/Cargo.toml', undefined, 'toml'],
		['/p/uv.lock', undefined, 'toml'],
		['/home/.zshrc', undefined, 'shell'],
		['/p/deploy.sh', undefined, 'shell'],
		['/p/Dockerfile', undefined, 'dockerfile'],
		['/p/Dockerfile.prod', undefined, 'dockerfile'],
		['/etc/nginx/sites-available/app.conf', undefined, 'nginx'],
		['/p/infra/nginx.conf', undefined, 'nginx'],
		['/p/redis.conf', undefined, 'properties'],
		['/p/fix.patch', undefined, 'diff'],
		['/p/Info.plist', undefined, 'xml'],
		['/p/schema.sql', undefined, 'sql'],
		['/home/.config/git/ignore', undefined, 'ignore'],
		['/p/.gitignore', undefined, 'ignore'],
		['/home/.config/git/hooks/prepare-commit-msg', '#!/usr/bin/env python3', 'python'],
		['/home/.config/git/hooks/prepare-commit-msg.orig', '#!/usr/bin/env python3', 'python'],
		['/home/.config/git/hooks/pre-push', '#!/bin/sh', 'shell'],
		['/p/bin/run', '#!/usr/bin/env -S node --no-warnings', 'javascript'],
		['/p/bin/tool', '#!/usr/bin/python3.12 -u', 'python'],
		['/p/bin/tool', '#!/usr/bin/env ruby', null],
		['/p/constructor', undefined, null],
		['/p/__proto__', 'text', null],
		['/p/x.constructor', 'text', null],
		['/p/bin/tool', '#!/usr/bin/env constructor', null],
		['/p/bin/tool', 'plain text', null],
		['/p/bin/tool', undefined, null],
		['/p/certs/internal-root-ca.pem', '-----BEGIN CERTIFICATE-----', null],
	];
	for (const [file, firstLine, expected] of cases) assert.equal(syntaxForFile(file, firstLine), expected, file);
});

test('first line is taken without its line break', () => {
	assert.equal(firstLineOf('#!/bin/bash\r\necho'), '#!/bin/bash');
	assert.equal(firstLineOf('#!/bin/sh'), '#!/bin/sh');
});

// The editor path: token nodes resolved through the plugin registry, as streamTokenHighlight does.
function styled(id, source, highlighter) {
	return streamTokenRanges(streamLanguage(id).parser.parse(source))
		.filter((range) => highlighter.style(range.tags)).map((range) => source.slice(range.from, range.to).trim());
}

test('config keys, values, sections and comments are coloured by every syntax theme', () => {
	const samples = [
		['properties', '# shared\n[core]\n\teditor = vim\nTOKEN=abc\n', ['# shared', '[core]', 'editor', 'vim', 'TOKEN', 'abc']],
		['toml', '# deps\n[package]\nname = "app"\nversion = 2\n', ['# deps', '[package]', 'name', '"app"', 'version', '2']],
		['shell', '# hook\nexport FOO="bar"\nif true; then echo ok; fi\n', ['# hook', 'export', '"bar"', 'if', 'then', 'fi']],
		['ignore', '# deps\nnode_modules/\n!keep.txt\n', ['# deps', '!']],
	];
	for (const highlighter of [obsidianHighlight, monokaiHighlight, darkPlusHighlight, oneDarkHighlightStyle]) {
		for (const [id, source, expected] of samples) {
			const spans = styled(id, source, highlighter);
			for (const token of expected) assert.ok(spans.includes(token), `${id}: ${token} is styled`);
		}
	}
});

test('legacy tokens take their tags from the plugin token table, not from the host language package', () => {
	// Obsidian supplies @codemirror/language with its own tag instances, which plugin themes never match.
	const samples = { properties: 'a = b\n', toml: 'a = 1\n', shell: 'export A="b" # c\n', nginx: 'server { listen 80; }\n',
		dockerfile: 'FROM node\n', diff: '+a\n-b\n', xml: '<a b="c"/>\n', sql: "SELECT 'a' -- c\n", ignore: '# c\n!a\n' };
	for (const [id, source] of Object.entries(samples)) {
		const names = [];
		streamLanguage(id).parser.parse(source).iterate({ enter: (node) => { if (!node.type.isTop) names.push(node.name); } });
		assert.ok(names.length, `${id} emits tokens`);
		for (const name of names) assert.match(name, /^so-\d+$/, `${id}: ${name}`);
	}
});

test('single lines tokenize without a parse context, as Find in files snippets need inside Obsidian', () => {
	const line = 'API_URL=https://example.test # not a comment mid-line';
	const tokens = streamLineTokens('properties', line);
	assert.equal(line.slice(tokens[0].from, tokens[0].to), 'API_URL');
	assert.ok(tokens.every((token) => token.tags.length));
	const shellTokens = streamLineTokens('shell', 'export FOO="bar" # note');
	assert.deepEqual(shellTokens.map((token) => 'export FOO="bar" # note'.slice(token.from, token.to)), ['export', 'FOO', '=', '"bar"', '# note']);
	assert.deepEqual(streamLineTokens('ignore', ''), []);
});
