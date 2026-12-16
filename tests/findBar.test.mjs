import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { editorHarness } from './helpers/editorHarness.mjs';
import { findMatches, matchStatus, incrementalMatch } from '../src/ui/findMatches.ts';

const harness = await editorHarness();
test.after(() => harness.dispose());
const { EditorState } = await import('@codemirror/state');
const { SearchQuery, setSearchQuery } = await import('@codemirror/search');

test('counts the same whole word and regex matches as CodeMirror and indexes only exact selections', () => {
	const state = EditorState.create({ doc: 'foo food FOO foo' });
	const query = new SearchQuery({ search: 'fo+', regexp: true, wholeWord: true });
	const matches = findMatches(state, query);
	assert.equal(matchStatus(query, matches, { from: 9, to: 12 }).text, '2/3');
	assert.equal(matchStatus(query, matches, { from: 9, to: 11 }).text, '3');
	assert.equal(incrementalMatch(state, query, 4).from, 9);
	assert.equal(incrementalMatch(state, query, 16).from, 0);
});

test('the cap distinguishes exactly 5000 hits from more and never invents an index past the limit', () => {
	const query = new SearchQuery({ search: 'a' });
	const state = EditorState.create({ doc: 'a'.repeat(5000) });
	const exact = findMatches(state, query);
	assert.equal(matchStatus(query, exact, { from: 4999, to: 5000 }).text, '5000/5000');
	const more = findMatches(EditorState.create({ doc: 'a'.repeat(15000) }), query);
	assert.equal(more.ranges.length, 5000);
	assert.equal(matchStatus(query, more, { from: 0, to: 1 }).text, '1/5000+');
	assert.equal(matchStatus(query, more, { from: 5000, to: 5001 }).text, '5000+');
});

test('empty, invalid regex and absent queries have distinct statuses', () => {
	const state = EditorState.create({ doc: 'abc' });
	for (const [search, text, error] of [['', '', false], ['[', 'Invalid regex', true], ['x', '0 results', true]]) {
		const query = new SearchQuery({ search, regexp: true });
		assert.deepEqual(matchStatus(query, findMatches(state, query), state.selection.main), { text, error });
		assert.equal(incrementalMatch(state, query, 0), undefined);
	}
});

async function fixture(t, readOnly = false) {
	const root = await mkdtemp(path.join(os.tmpdir(), 'so-find-'));
	const container = harness.container();
	const pane = new harness.CodePane(container, 15, 'obsidian', () => {}, undefined, undefined, { readOnly });
	t.after(async () => { await pane.destroy(); container.remove(); await rm(root, { recursive: true, force: true }); });
	const open = async (name, text) => {
		const file = path.join(root, name);
		await writeFile(file, text);
		return pane.open(file);
	};
	const view = await open('one.txt', 'cat CAR cats cat');
	const get = selector => container.querySelector(selector);
	const find = () => get('.cm-panels-top [main-field]');
	const count = () => get('.so-find-bar-count').textContent;
	const button = label => get(`button[aria-label^="${label}"]`);
	return { pane, view, open, get, find, count, button };
}

const mod = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
function key(element, key, options = {}) {
	const event = new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ...options });
	element.dispatchEvent(event);
	return event.defaultPrevented;
}
function type(input, value) {
	input.value = value;
	input.dispatchEvent(new window.Event('input', { bubbles: true }));
}

test('incremental search keeps its position, focus and keyboard navigation, including Option symbols', async t => {
	const { pane, view, find, count, button } = await fixture(t);
	view.dispatch({ selection: { anchor: 4 } });
	pane.findInFile();
	const input = find();
	type(input, 'cat');
	assert.equal(count(), '2/3');
	type(input, 'ca');
	assert.equal(count(), '2/4');
	assert.equal(document.activeElement, input);
	for (const [name, modifiers, expected] of [['Enter', {}, '3/4'], ['Enter', { shiftKey: true }, '2/4'],
		['F3', {}, '3/4'], ['g', mod, '4/4']]) {
		assert.ok(key(input, name, modifiers));
		assert.equal(count(), expected);
	}
	key(input, 'ç', { altKey: true, code: 'KeyC' });
	assert.equal(button('Match case').getAttribute('aria-pressed'), 'true');
	assert.equal(count(), '3/3');
	key(input, '∑', { altKey: true, code: 'KeyW' });
	assert.equal(count(), '0 results');
	assert.equal(input.getAttribute('aria-invalid'), 'true');
	key(input, '≈', { altKey: true, code: 'KeyX' });
	type(input, '[');
	assert.equal(count(), 'Invalid regex');
	button('Clear search').click();
	assert.equal(count(), '');
	assert.equal(input.getAttribute('aria-invalid'), 'false');
	assert.ok(key(input, 'Escape'));
	assert.equal(find(), null);
	assert.equal(document.activeElement, view.contentDOM);
});

test('typing after a navigation extends the query from the current match', async t => {
	const { pane, view, open, find, count } = await fixture(t);
	await open('refine.txt', 'cat cats cat cats');
	pane.findInFile();
	type(find(), 'cat');
	find().setSelectionRange(3, 3);
	key(find(), 'Enter');
	key(find(), 'Enter');
	assert.equal(count(), '3/4');
	assert.deepEqual([find().selectionStart, find().selectionEnd], [3, 3]);
	type(find(), 'cats');
	assert.equal(view.state.selection.main.from, 13);
});

test('only several ranges use the drawn selection layer', async t => {
	const { pane, view, get, find, button } = await fixture(t);
	view.dispatch({ selection: { anchor: 0, head: 3 } });
	assert.equal(get('.cm-selectionLayer'), null);
	pane.findInFile();
	assert.equal(find().value, 'cat');
	button('Select all occurrences').click();
	assert.ok(get('.cm-selectionLayer'));
	view.dispatch({ selection: { anchor: 0 } });
	assert.equal(get('.cm-selectionLayer'), null);
});

test('configured find seeds the selection, refocuses and selects the field, and supports multi-selection', async t => {
	const { pane, view, find, count, button } = await fixture(t);
	pane.setShortcuts({ findInFile: { modifiers: ['Mod'], key: 'k' } });
	view.dispatch({ selection: { anchor: 0, head: 3 } });
	view.focus();
	assert.ok(!key(view.contentDOM, 'f', mod));
	assert.ok(key(view.contentDOM, 'k', mod));
	assert.equal(find().value, 'cat');
	find().setSelectionRange(1, 1);
	assert.ok(key(find(), 'k', mod));
	assert.deepEqual([find().selectionStart, find().selectionEnd], [0, 3]);
	view.dispatch({ selection: { anchor: 13, head: 16 } });
	assert.equal(count(), '3/3');
	button('Select all occurrences').click();
	assert.equal(view.state.selection.ranges.length, 3);
});

test('replace is collapsed initially, follows external queries and survives file changes', async t => {
	const { pane, view, find, get, open, count, button } = await fixture(t);
	pane.findInFile();
	assert.equal(get('.so-find-bar-replace').hidden, true);
	assert.ok(key(find(), 'r', mod));
	view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: 'cat', replace: 'dog', wholeWord: true })) });
	assert.equal(find().value, 'cat');
	assert.equal(count(), '2');
	await open('two.txt', 'cat cat');
	assert.equal(get('.so-find-bar-replace').hidden, false);
	assert.equal(get('.so-find-bar-replace input').value, 'dog');
	assert.equal(button('Whole words').getAttribute('aria-pressed'), 'true');
	type(find(), 'cat');
	button('Replace').click();
	assert.equal(view.state.sliceDoc(), 'dog cat');
	assert.equal(count(), '1/1');
	type(get('.so-find-bar-replace input'), 'fox');
	button('Replace all').click();
	assert.equal(view.state.sliceDoc(), 'dog fox');
	assert.equal(count(), '0 results');
	view.focus();
	assert.ok(key(view.contentDOM, 'r', mod));
	assert.equal(get('.so-find-bar-replace').hidden, true);
	button('Close find').click();
	assert.ok(key(view.contentDOM, 'r', mod));
	assert.equal(get('.so-find-bar-replace').hidden, false);
});

test('read-only previews allow search and have no replace controls', async t => {
	const { pane, find, get, count, button } = await fixture(t, true);
	pane.findInFile();
	type(find(), 'cat');
	key(find(), 'r', mod);
	assert.equal(count(), '1/3');
	assert.equal(button('Toggle replace'), null);
	assert.equal(get('.so-find-bar-replace'), null);
});

test('large documents update selection immediately, debounce counts, and select beyond the counter cap', async t => {
	const { pane, view, open, find, count, button } = await fixture(t);
	await open('large.txt', 'some text followed by a cat\n'.repeat(5001));
	pane.findInFile();
	type(find(), 'absent');
	type(find(), 'cat');
	assert.equal(count(), '…');
	assert.equal(view.state.selection.main.from, 24);
	await new Promise(resolve => window.setTimeout(resolve, 120));
	assert.equal(count(), '1/5000+');
	button('Select all occurrences').click();
	assert.equal(view.state.selection.ranges.length, 5001);
});

test('selection seeding preserves long source excerpts and escaped newlines', async t => {
	const { pane, view, open, find, count } = await fixture(t);
	const content = 'x'.repeat(110) + '\\n\r\nnext';
	await open('long.txt', content);
	view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
	pane.findInFile();
	assert.equal(find().value, 'x'.repeat(110) + '\\\\n\\nnext');
	assert.equal(count(), '1/1');
});
