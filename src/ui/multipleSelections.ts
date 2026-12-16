import { Compartment, EditorState, type Extension, Prec } from '@codemirror/state';
import { drawSelection, EditorView } from '@codemirror/view';

/**
 * Browsers paint only one selection range, so several ranges need CodeMirror's drawn layer.
 * The layer sits below the line backgrounds and would be hidden by the active line,
 * so a single range keeps the native selection.
 */
export function multipleSelections(): Extension {
	const layer = new Compartment();
	const drawn = [
		drawSelection(),
		Prec.highest(EditorView.theme({
			'& .cm-line.cm-activeLine': { background: 'transparent' },
			'&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': { background: 'var(--text-selection)' },
		})),
	];
	return [
		EditorState.allowMultipleSelections.of(true),
		// Cmd/Ctrl+click belongs to Go to definition.
		EditorView.clickAddsSelectionRange.of(event => event.altKey && event.shiftKey),
		layer.of([]),
		EditorState.transactionExtender.of(tr => {
			const several = tr.newSelection.ranges.length > 1;
			const isDrawn = layer.get(tr.startState) === drawn;
			return several === isDrawn ? null : { effects: layer.reconfigure(several ? drawn : []) };
		}),
	];
}
