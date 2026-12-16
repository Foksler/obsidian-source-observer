import { Component, setIcon } from 'obsidian';
import { EditorSelection, type SelectionRange } from '@codemirror/state';
import {
	closeSearchPanel, findNext, findPrevious, getSearchQuery, openSearchPanel,
	replaceAll, replaceNext, SearchQuery, setSearchQuery,
} from '@codemirror/search';
import { EditorView, type Panel, runScopeHandlers, type ViewUpdate } from '@codemirror/view';
import { findMatches, incrementalMatch, matchStatus } from './findMatches.ts';

const options = [
	['caseSensitive', 'Cc', 'Match case', 'KeyC'],
	['wholeWord', 'W', 'Whole words', 'KeyW'],
	['regexp', '.*', 'Regular expression', 'KeyX'],
] as const;
type Option = typeof options[number][0];

/** Keeps a few lines of context around the match. */
export const scrollToMatch = (range: SelectionRange) => EditorView.scrollIntoView(range, { yMargin: 80 });

/** One per CodePane. CodeMirror recreates the panel when the editor changes files. */
export class FindBar {
	private panel?: ReturnType<typeof createPanel>;

	createPanel = (view: EditorView): Panel => {
		this.panel = createPanel(view, () => { this.panel = undefined; });
		return this.panel;
	};

	get expanded() { return this.panel?.expanded ?? false; }

	open = (view: EditorView) => {
		if (this.panel?.dom.contains(view.root.activeElement)) {
			this.panel.focus();
			return true;
		}
		const { from, to } = view.state.selection.main;
		openSearchPanel(view);
		// CodeMirror only seeds the query from short selections. Escape literal
		// backslashes and line breaks so selected source text round-trips too.
		if (from !== to) {
			const query = getSearchQuery(view.state);
			const text = view.state.doc.sliceString(from, to);
			const search = (query.regexp ? text : text.replaceAll('\\', '\\\\')).replaceAll('\n', '\\n');
			if (query.search !== search) {
				view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ ...query, search })) });
			}
		}
		this.panel?.focus();
		return true;
	};

	toggleReplace = (view: EditorView) => {
		if (view.state.readOnly) return false;
		if (!this.panel) this.open(view);
		this.panel?.toggleReplace();
		return true;
	};
}

function createPanel(view: EditorView, detach: () => void) {
	const lifecycle = new Component();
	lifecycle.load();
	const doc = view.dom.ownerDocument;
	const dom = doc.createElement('div');
	dom.className = 'so-find-bar';
	let origin = view.state.selection.main.from;
	let query = getSearchQuery(view.state);
	let matches: ReturnType<typeof findMatches> | undefined;
	let timer: number | undefined;

	function group(parent: HTMLElement, name: string) {
		const element = doc.createElement('div');
		element.className = name;
		parent.append(element);
		return element;
	}

	function button(parent: HTMLElement, label: string, action: () => void, icon?: string) {
		const element = doc.createElement('button');
		element.type = 'button';
		element.setAttribute('aria-label', label);
		if (icon) setIcon(element, icon);
		else element.textContent = label;
		lifecycle.registerDomEvent(element, 'click', action);
		parent.append(element);
		return element;
	}

	function field(parent: HTMLElement, label: string) {
		const input = doc.createElement('input');
		input.type = 'text';
		input.placeholder = label;
		input.setAttribute('aria-label', label);
		input.spellcheck = false;
		input.autocomplete = 'off';
		parent.append(input);
		return input;
	}

	const row = group(dom, 'so-find-bar-row');
	const expand = view.state.readOnly ? null : button(row, 'Toggle replace', toggleReplace, 'chevron-right');
	const box = group(row, 'so-find-search');
	setIcon(group(box, 'so-find-search-icon'), 'search');
	const search = field(box, 'Find');
	search.setAttribute('main-field', 'true');
	lifecycle.registerDomEvent(search, 'input', () => commit({ search: search.value }));
	const clear = button(box, 'Clear search', () => { commit({ search: '' }); search.focus(); }, 'x');
	const toggles = options.map(([key, text, label, code]) => {
		const toggle = button(box, label, () => { flip(key); search.focus(); });
		toggle.textContent = text;
		// Obsidian shows aria-label as the tooltip; a title would add a second one.
		toggle.setAttribute('aria-label', `${label} (Alt+${code.slice(-1)})`);
		return { key, toggle };
	});
	const actions = group(row, 'so-find-bar-actions');
	const counter = group(actions, 'so-find-bar-count');
	counter.setAttribute('role', 'status');
	const previous = button(actions, 'Previous match', () => navigate(true), 'arrow-up');
	const next = button(actions, 'Next match', () => navigate(false), 'arrow-down');
	const all = button(actions, 'Select all occurrences', () => {
		// CodeMirror's selectMatches silently refuses more than 1000 hits.
		// Only this explicit action needs ranges beyond the counter's cap.
		const { ranges } = matches && !matches.capped ? matches : findMatches(view.state, query, Infinity);
		if (!ranges.length) return;
		view.dispatch({
			selection: EditorSelection.create(ranges.map(({ from, to }) => EditorSelection.range(from, to))),
			userEvent: 'select.search.matches',
		});
		view.focus();
	}, 'list-checks');
	button(actions, 'Close find', () => closeSearchPanel(view), 'x');

	const replaceRow = expand ? group(dom, 'so-find-bar-row so-find-bar-replace') : null;
	const replacement = replaceRow ? field(group(replaceRow, 'so-find-search'), 'Replace with') : null;
	const replaceButtons: HTMLButtonElement[] = [];
	if (replaceRow && replacement && expand) {
		replaceRow.hidden = true;
		expand.setAttribute('aria-expanded', 'false');
		lifecycle.registerDomEvent(replacement, 'input', () => commit({ replace: replacement.value }));
		replaceButtons.push(button(replaceRow, 'Replace', () => replaceNext(view)),
			button(replaceRow, 'Replace all', () => replaceAll(view)));
	}

	function toggleReplace() {
		if (!expand || !replaceRow) return;
		replaceRow.hidden = !replaceRow.hidden;
		expand.setAttribute('aria-expanded', String(!replaceRow.hidden));
		setIcon(expand, replaceRow.hidden ? 'chevron-right' : 'chevron-down');
		view.requestMeasure();
		search.focus();
	}

	function navigate(backwards: boolean) {
		search.focus();
		if (!query.valid) return;
		const { selectionStart, selectionEnd } = search;
		(backwards ? findPrevious : findNext)(view);
		// CodeMirror selects the whole field here, so the next typed character would replace the query.
		search.setSelectionRange(selectionStart, selectionEnd);
	}

	function flip(key: Option) { commit({ [key]: !query[key] }); }

	function commit(change: Partial<Pick<SearchQuery, Option | 'search' | 'replace'>>) {
		const nextQuery = new SearchQuery({ ...query, ...change });
		const hit = change.replace === undefined ? incrementalMatch(view.state, nextQuery, origin) : undefined;
		const range = hit && EditorSelection.range(hit.from, hit.to);
		view.dispatch({
			effects: [setSearchQuery.of(nextQuery), ...range ? [scrollToMatch(range)] : []],
			selection: range,
			userEvent: 'select.search.incremental',
		});
	}

	lifecycle.registerDomEvent(dom, 'keydown', event => {
		if (event.isComposing) return;
		const option = event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey
			? options.find(([, , , code]) => code === event.code) : undefined;
		if (option) flip(option[0]);
		else if (event.key === 'Enter' && event.target === search) navigate(event.shiftKey);
		else if (event.key === 'Enter' && event.target === replacement) {
			if (query.valid) replaceNext(view);
		} else if (!runScopeHandlers(view, event, 'search-panel')) return;
		event.preventDefault();
		event.stopPropagation();
	});

	function syncFields() {
		if (search.value !== query.search) search.value = query.search;
		if (replacement && replacement.value !== query.replace) replacement.value = query.replace;
		clear.disabled = !query.search;
		for (const { key, toggle } of toggles) toggle.setAttribute('aria-pressed', String(query[key]));
	}

	function renderCount() {
		const status = matches && matchStatus(query, matches, view.state.selection.main);
		counter.textContent = status?.text ?? '…';
		search.setAttribute('aria-invalid', String(!!status?.error));
		box.classList.toggle('is-error', !!status?.error);
		for (const action of [previous, next, all, ...replaceButtons]) {
			action.disabled = !query.valid || matches?.ranges.length === 0;
		}
	}

	function recount() {
		doc.defaultView?.clearTimeout(timer);
		matches = undefined;
		// A match limit alone doesn't bound a scan for a rare term in a large file.
		if (query.valid && view.state.doc.length > 100_000 && doc.defaultView) {
			timer = doc.defaultView.setTimeout(() => {
				matches = findMatches(view.state, query);
				renderCount();
			}, 80);
		} else matches = findMatches(view.state, query);
		renderCount();
	}

	function focus() {
		origin = view.state.selection.main.from;
		search.focus();
		search.select();
	}

	syncFields();
	recount();
	return {
		dom, top: true, mount: focus, focus, toggleReplace,
		get expanded() { return replaceRow?.hidden === false; },
		update(update: ViewUpdate) {
			if (update.docChanged) origin = update.changes.mapPos(origin);
			// Typing refines the query in place; any other move, next and previous included, starts a new origin.
			else if (update.selectionSet && !update.transactions.some(tr => tr.isUserEvent('select.search.incremental'))) {
				origin = update.state.selection.main.from;
			}
			const nextQuery = getSearchQuery(update.state);
			const changed = query.search !== nextQuery.search || query.literal !== nextQuery.literal ||
				query.test !== nextQuery.test || options.some(([key]) => query[key] !== nextQuery[key]);
			if (query !== nextQuery) {
				query = nextQuery;
				syncFields();
			}
			if (update.docChanged || changed) recount();
			else if (update.selectionSet) renderCount();
		},
		destroy() { doc.defaultView?.clearTimeout(timer); lifecycle.unload(); detach(); },
	};
}
