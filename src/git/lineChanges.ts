/** Line numbers are one-based. A deletion sits after 0..N surviving lines. */
export type LineChange =
	| { kind: 'added' | 'modified'; from: number; to: number }
	| { kind: 'deleted'; after: number; count: number };

export const maxDiffLength = 1024 * 1024;
export const maxDiffLines = 20_000;

function lines(text: string) {
	if (text.length > maxDiffLength || text.includes('\0')) return null;
	const result = text.split(/\r?\n/, maxDiffLines + 2);
	// A terminal newline ends the last line. It doesn't add a line of content.
	if (result[result.length - 1] === '') result.pop();
	return result.length <= maxDiffLines ? result : null;
}

interface MatchRun { old: number; current: number; length: number; previous: MatchRun | null }

/**
 * Bounded Myers search. Keep the furthest reachable point on each diagonal
 * and link the equal runs, so sparse edits don't need a lines × lines table.
 */
function matchingRuns(before: string[], after: string[], start: number, oldEnd: number, newEnd: number) {
	const maxEdits = 384;
	let budget = 500_000;
	const paths = new Map<number, { x: number; run: MatchRun | null }>();
	paths.set(1, { x: start, run: null });
	for (let edits = 0; edits <= maxEdits; edits++) {
		for (let k = -edits; k <= edits; k += 2) {
			const down = paths.get(k + 1), right = paths.get(k - 1);
			const insert = k === -edits || (k !== edits && right!.x < down!.x);
			const path = insert ? down! : right!;
			let x = path.x + (insert ? 0 : 1), y = x - k;
			const old = x, current = y;
			while (x < oldEnd && y < newEnd && before[x] === after[y]) {
				if (--budget < 0) return null;
				x++; y++;
			}
			let run = path.run;
			if (x > old) run = { old, current, length: x - old, previous: run };
			if (x >= oldEnd && y >= newEnd) {
				const result: MatchRun[] = [];
				for (; run; run = run.previous) result.push(run);
				return result.reverse();
			}
			paths.set(k, { x, run });
		}
	}
	return null;
}

export function lineChanges(base: string, text: string): LineChange[] {
	if (base === text) return [];
	const before = lines(base), after = lines(text);
	if (!before || !after) return [];

	let start = 0, oldEnd = before.length, newEnd = after.length;
	while (start < oldEnd && start < newEnd && before[start] === after[start]) start++;
	while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
		oldEnd--; newEnd--;
	}

	const changes: LineChange[] = [];
	let old = start, current = start;
	function changeUntil(oldLimit: number, newLimit: number) {
		const removed = oldLimit - old, inserted = newLimit - current;
		const paired = Math.min(removed, inserted);
		if (paired) changes.push({ kind: 'modified', from: current + 1, to: current + paired });
		if (inserted > paired) changes.push({ kind: 'added', from: current + paired + 1, to: newLimit });
		if (removed > paired) changes.push({ kind: 'deleted', after: newLimit, count: removed - paired });
	}

	if (oldEnd > start && newEnd > start) {
		const runs = matchingRuns(before, after, start, oldEnd, newEnd);
		if (!runs) {
			// A wholesale replacement still has an exact answer. If shared
			// lines remain, don't guess at their alignment beyond the budget.
			const original = new Set(before.slice(start, oldEnd));
			for (let n = start; n < newEnd; n++) if (original.has(after[n]!)) return [];
		}
		for (const run of runs ?? []) {
			changeUntil(run.old, run.current);
			old = run.old + run.length;
			current = run.current + run.length;
		}
	}
	changeUntil(oldEnd, newEnd);
	return changes;
}
