import * as path from 'path';
import { StateEffect, StateField } from '@codemirror/state';
import { closeHoverTooltips, showTooltip, ViewPlugin, type EditorView, type Tooltip } from '@codemirror/view';
import type { Workspace } from '@codemirror/lsp-client';
import type { LspLocation } from '../language/index.ts';
import { hoverTooltipWidth } from './hoverMarkdown.ts';

export interface SymbolTarget {
	location: LspLocation;
	filePath: string;
}

const setPopup = StateEffect.define<Tooltip | null>();
const popup = StateField.define<Tooltip | null>({
	create: () => null,
	update(value, tr) {
		for (const effect of tr.effects) if (effect.is(setPopup)) return effect.value;
		return tr.docChanged || tr.selection ? null : value;
	},
	provide: field => showTooltip.from(field),
});

export function hasSymbolPopup(view: EditorView) {
	return !!view.state.field(popup, false);
}

// A request belongs to a single editor, including the time spent waiting for the server.
const requests = ViewPlugin.define(view => {
	let cancel: (() => void) | undefined;
	return {
		begin() {
			cancel?.();
			const doc = view.dom.ownerDocument;
			let active = true;
			const close = () => {
				if (!active) return;
				cancel?.();
				if (hasSymbolPopup(view)) view.dispatch({ effects: setPopup.of(null) });
			};
			const outside = (event: Event) => {
				const chooser = view.dom.querySelector('.so-symbol-popup');
				if (!chooser || !event.composedPath().includes(chooser)) close();
			};
			const escape = (event: KeyboardEvent) => {
				if (event.key !== 'Escape') return;
				event.preventDefault();
				event.stopPropagation();
				close();
				view.focus();
			};
			cancel = () => {
				active = false;
				cancel = undefined;
				doc.removeEventListener('mousedown', outside, true);
				doc.removeEventListener('keydown', escape, true);
				view.scrollDOM.removeEventListener('scroll', close);
			};
			doc.addEventListener('mousedown', outside, true);
			doc.addEventListener('keydown', escape, true);
			view.scrollDOM.addEventListener('scroll', close);
			view.dispatch({ effects: [setPopup.of(null), closeHoverTooltips] });
			return { close, active: () => active };
		},
		update(update) {
			if (update.docChanged || update.selectionSet) cancel?.();
		},
		destroy() { cancel?.(); },
	};
});

export const symbolPopupExtension = [popup, requests];
export function beginSymbolRequest(view: EditorView) {
	return view.plugin(requests)?.begin();
}

let nextListId = 0;
const pageSize = 40;

export function showSymbolPopup(view: EditorView, title: string, targets: SymbolTarget[],
	workspace: Workspace, root: string | null, close: () => void, choose: (location: LspLocation) => void) {
	const pos = view.state.selection.main.head;
	const doc = view.dom.ownerDocument;
	const dom = doc.createElement('div');
	dom.className = 'so-symbol-popup';
	dom.style.setProperty('--so-popup-width', `${hoverTooltipWidth(view.dom.clientWidth)}px`);
	const heading = dom.appendChild(doc.createElement('div'));
	heading.className = 'so-symbol-heading';
	const list = dom.appendChild(doc.createElement('div'));
	list.className = 'so-symbol-list';
	list.id = `so-symbols-${++nextListId}`;
	list.setAttribute('role', 'listbox');
	list.setAttribute('aria-label', title);
	list.tabIndex = -1;
	let selected = 0;
	let filter = '';
	let matches = targets;
	let revision = 0;

	function select(index: number, scroll = true) {
		if (!matches.length) return;
		selected = Math.max(0, Math.min(index, matches.length - 1));
		while (list.childElementCount <= selected) appendPage();
		list.querySelector('[aria-selected="true"]')?.setAttribute('aria-selected', 'false');
		const row = list.children[selected]!;
		row.setAttribute('aria-selected', 'true');
		list.setAttribute('aria-activedescendant', row.id);
		if (scroll) row.scrollIntoView({ block: 'nearest' });
	}

	function appendPage() {
		const start = list.childElementCount;
		const previews = new Map<string, Array<{ el: HTMLElement; location: LspLocation }>>();
		matches.slice(start, start + pageSize).forEach(({ location, filePath }, i) => {
			const row = list.appendChild(doc.createElement('div'));
			row.id = `${list.id}-${start + i}`;
			row.className = 'so-symbol-row';
			row.setAttribute('role', 'option');
			const label = root ? path.relative(root, filePath) : filePath;
			row.title = `${label}:${location.range.start.line + 1}`;
			const file = row.appendChild(doc.createElement('span'));
			file.className = 'so-symbol-file';
			file.textContent = `${path.basename(filePath)}:${location.range.start.line + 1}`;
			const el = row.appendChild(doc.createElement('span'));
			el.className = 'so-symbol-code';
			el.textContent = label;
			const group = previews.get(location.uri) ?? [];
			group.push({ el, location });
			previews.set(location.uri, group);
			row.addEventListener('mousemove', () => { if (selected !== start + i) select(start + i, false); });
			row.addEventListener('click', () => choose(location));
		});
		// Display paths immediately. Only read snippets for pages the user actually visits.
		const batch = revision;
		const pending = previews.entries();
		async function load() {
			for (const [uri, rows] of pending) {
				if (batch !== revision) return;
				const file = await workspace.requestFile(uri).catch(() => null);
				if (!file || batch !== revision) continue;
				for (const { el, location } of rows) {
					const { start, end } = location.range;
					if (start.line < 0 || start.line >= file.doc.lines) continue;
					const line = file.doc.line(start.line + 1).text;
					const from = start.character, to = end.line === start.line ? end.character : line.length;
					const mark = doc.createElement('strong');
					mark.textContent = line.slice(from, to);
					el.replaceChildren(line.slice(Math.max(0, from - 42), from).trimStart(), mark, line.slice(to, to + 100));
				}
			}
		}
		for (let i = 0; i < Math.min(previews.size, 4); i++) void load();
	}

	function render() {
		revision++;
		matches = filter ? targets.filter(t => t.filePath.toLowerCase().includes(filter.toLowerCase())) : targets;
		heading.textContent = targets.length ? `${title}  ·  ${matches.length}${filter ? '  /  ' + filter : ''}` : 'No usages found';
		list.replaceChildren();
		list.removeAttribute('aria-activedescendant');
		list.scrollTop = 0;
		appendPage();
		select(0, false);
	}

	list.addEventListener('scroll', () => {
		if (list.scrollTop + list.clientHeight >= list.scrollHeight - 60 && list.childElementCount < matches.length) appendPage();
	});
	list.addEventListener('keydown', event => {
		if (event.metaKey || event.ctrlKey || event.altKey) return;
		const target = matches[selected];
		switch (event.key) {
			case 'ArrowDown': select(selected + 1); break;
			case 'ArrowUp': select(selected - 1); break;
			case 'Enter': if (target) choose(target.location); break;
			case 'Backspace': filter = filter.slice(0, -1); render(); break;
			default:
				if (event.key.length !== 1) return;
				filter += event.key;
				render();
		}
		event.preventDefault();
		event.stopPropagation();
	});
	list.addEventListener('blur', () => queueMicrotask(close));
	dom.addEventListener('mousedown', event => event.preventDefault());
	render();
	view.dispatch({ effects: [closeHoverTooltips, setPopup.of({
		pos,
		create: () => ({
			dom, offset: { x: -12, y: 4 },
			mount() { queueMicrotask(() => { if (dom.isConnected) list.focus({ preventScroll: true }); }); },
			destroy() { revision++; },
		}),
	})] });
}
