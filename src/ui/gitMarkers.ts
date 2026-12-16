import { RangeSet, RangeSetBuilder, StateEffect, StateField, type Text } from '@codemirror/state';
import { EditorView, gutter, GutterMarker, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import {
	lineChanges, maxDiffLength, maxDiffLines, readChangeBase,
	type LineChange, type RepositoryContext, type RepositoryReader,
} from '../git/index.ts';

class ChangeMarker extends GutterMarker {
	constructor(readonly kind: string, readonly label: string) { super(); }
	eq(other: ChangeMarker) { return this.kind === other.kind && this.label === other.label; }
	toDOM(view: EditorView) {
		const mark = view.dom.ownerDocument.createElement('span');
		mark.className = `so-git-marker so-git-${this.kind}`;
		mark.setAttribute('role', 'img');
		// Obsidian shows aria-label as the tooltip.
		mark.setAttribute('aria-label', this.label);
		return mark;
	}
}

function buildMarkers(doc: Text, changes: readonly LineChange[]) {
	const builder = new RangeSetBuilder<ChangeMarker>();
	for (const change of changes) {
		if (change.kind === 'deleted') {
			const { after, count } = change;
			const line = doc.line(Math.min(after + 1, doc.lines));
			const where = after ? `after line ${after}` : 'at start of file';
			const label = `Deleted ${count} ${count === 1 ? 'line' : 'lines'} ${where}`;
			builder.add(line.from, line.from, new ChangeMarker(after === doc.lines ? 'deleted-end' : 'deleted', label));
		} else {
			const { from, to } = change;
			const what = change.kind === 'added' ? 'Added' : 'Modified';
			const marker = new ChangeMarker(change.kind, `${what} ${from === to ? 'line ' + from : `lines ${from}-${to}`}`);
			for (let n = from; n <= to; n++) {
				const pos = doc.line(n).from;
				builder.add(pos, pos, marker);
			}
		}
	}
	return builder.finish();
}

const setMarkers = StateEffect.define<RangeSet<ChangeMarker>>();
const markers = StateField.define<RangeSet<ChangeMarker>>({
	create: () => RangeSet.empty,
	update(value, tr) {
		for (const effect of tr.effects) if (effect.is(setMarkers)) return effect.value;
		return value.map(tr.changes);
	},
});

const strip = gutter({ class: 'so-git-gutter', markers: view => view.state.field(markers) });

// CodeMirror hides the whole gutter from assistive technology. Also expose
// the description on the focused editor as the cursor moves between lines.
const description = EditorView.contentAttributes.compute([markers, 'selection'], (state): Record<string, string> => {
	const pos = state.doc.lineAt(state.selection.main.head).from;
	const labels: string[] = [];
	state.field(markers).between(pos, pos, (_from, _to, mark) => { labels.push(mark.label); });
	return labels.length ? { 'aria-description': labels.join('. ') } : {};
});

function withinLimits(doc: Text) {
	return doc.length <= maxDiffLength && doc.lines <= maxDiffLines + 1;
}

/** One mounted editor state owns its HEAD text, outstanding requests and debounce timer. */
class MarkerSession {
	private generation = 0;
	private base: string | null = null;
	private timer?: number;
	private readonly host: Window;

	constructor(private view: EditorView, private file: string, private repositories: RepositoryReader,
		private report: (context: RepositoryContext | null) => void) {
		this.host = view.dom.ownerDocument.defaultView!;
		void this.refresh();
	}

	async refresh() {
		const request = ++this.generation;
		const result = withinLimits(this.view.state.doc)
			? await readChangeBase(this.repositories, this.file).catch(() => null) : null;
		if (request !== this.generation) return;
		this.report(result?.context ?? null);
		const text = result?.text ?? null;
		if (this.base === text) return;
		this.base = text;
		this.schedule(0);
	}

	update(update: ViewUpdate) {
		if (!update.docChanged) return;
		if (!withinLimits(update.startState.doc) && withinLimits(update.state.doc)) void this.refresh();
		if (this.base !== null) this.schedule(150);
	}

	private schedule(delay: number) {
		this.host.clearTimeout(this.timer);
		this.timer = this.host.setTimeout(() => {
			const { doc } = this.view.state;
			const changes = this.base !== null && withinLimits(doc) ? lineChanges(this.base, doc.toString()) : [];
			this.view.dispatch({ effects: setMarkers.of(buildMarkers(doc, changes)) });
		}, delay);
	}

	destroy() {
		this.generation++;
		this.host.clearTimeout(this.timer);
		this.report(null);
	}
}

export class GitMarkers {
	private plugin?: ViewPlugin<MarkerSession>;
	constructor(private repositories: RepositoryReader, private report: (context: RepositoryContext | null) => void) {}

	extension(file: string) {
		this.plugin = ViewPlugin.define(view => new MarkerSession(view, file, this.repositories, this.report));
		return [markers, strip, description, this.plugin];
	}

	refresh(view: EditorView) {
		return this.plugin && view.plugin(this.plugin)?.refresh();
	}
}
