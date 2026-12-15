import assert from 'node:assert/strict';
import test from 'node:test';
import { URL } from 'node:url';
import { sourceObserverUri } from '../integrations/herdr/open.mjs';

const prefix = 'https://so.invalid/#';

test('Herdr source links select the context-docs vault and preserve exact coordinates', () => {
	assert.equal(sourceObserverUri(prefix + 'router/go.mod:3:4'),
		'obsidian://source-observer?vault=context-docs&file=router%2Fgo.mod&line=3&column=4');
});

test('decode each path segment once and encode the whole file as one query value', () => {
	const path = ['router', 'Мой код', 'a + %2F &command=bad #1.ts'];
	const uri = sourceObserverUri(prefix + path.map(encodeURIComponent).join('/') + ':15:2');
	const params = new URL(uri).searchParams;
	assert.deepEqual(Object.fromEntries(params), { vault: 'context-docs', file: path.join('/'), line: '15', column: '2' });
});

test('ignore unrelated hosts, schemes and attempts to add parameters', () => {
	for (const url of [null, undefined, 'router/go.mod:3:4', 'http://so.invalid/#router/go.mod:3:4',
		'https://so.invalid.example/#router/go.mod:3:4', 'https://so.invalid@other.invalid/#router/go.mod:3:4',
		'https://so.invalid/?vault=elsewhere#router/go.mod:3:4', prefix + 'router/go.mod:3:4&command=open',
		prefix + 'router/go.mod?vault=elsewhere:3:4', prefix + 'router/go.mod#abc:3:4']) {
		assert.equal(sourceObserverUri(url), null, String(url));
	}
});

test('reject traversal, absolute paths and malformed encoded segments', () => {
	for (const path of ['go.mod', '/router/go.mod', 'router//go.mod', 'router/./go.mod', 'router/../go.mod',
		'router/%2e%2E/go.mod', 'router/%2Fgo.mod', 'router/%5Cgo.mod', 'router/a\\b', 'C%3A/router/go.mod',
		'router/%00x', 'router/%0Ax', 'router/%7Fx', 'router/%FF', 'router/%', 'router/']) {
		assert.equal(sourceObserverUri(prefix + path + ':3:4'), null, path);
	}
});

test('reject missing, unsafe and nonpositive coordinates', () => {
	for (const pos of ['', '3', '3:0', '01:2', '1:2.5', '2:-1', '1e2:1', '3:4:5', '3:4\n',
		'9007199254740992:1', '1:9007199254740992']) {
		assert.equal(sourceObserverUri(prefix + 'router/go.mod:' + pos), null, pos);
	}
});
