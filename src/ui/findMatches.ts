import type { SearchQuery } from '@codemirror/search';
import type { EditorState } from '@codemirror/state';

interface Match { from: number; to: number }

/** Cache offsets only. A regex cursor can also hold the entire matched line. */
export function findMatches(state: EditorState, query: SearchQuery, limit = 5000) {
	const ranges: Match[] = [];
	if (query.valid) {
		const cursor = query.getCursor(state);
		for (let hit = cursor.next(); !hit.done; hit = cursor.next()) {
			if (ranges.length === limit) return { ranges, capped: true };
			const { from, to } = hit.value;
			ranges.push({ from, to });
		}
	}
	return { ranges, capped: false };
}

export function matchStatus(query: SearchQuery, { ranges, capped }: ReturnType<typeof findMatches>, selection: Match) {
	if (!query.search) return { text: '', error: false };
	if (!query.valid) return { text: 'Invalid regex', error: true };
	if (!ranges.length) return { text: '0 results', error: true };
	const index = ranges.findIndex(hit => hit.from === selection.from && hit.to === selection.to);
	const total = String(ranges.length) + (capped ? '+' : '');
	return { text: index < 0 ? total : `${index + 1}/${total}`, error: false };
}

/** Refine the query from a fixed origin, wrapping once at the end of the document. */
export function incrementalMatch(state: EditorState, query: SearchQuery, origin: number): Match | undefined {
	if (!query.valid) return;
	let hit = query.getCursor(state, origin).next();
	if (hit.done && origin > 0) hit = query.getCursor(state).next();
	return hit.done ? undefined : hit.value;
}
