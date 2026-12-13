import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { FileScope } from '../src/files/FileScope.ts';
import { activeExclusionPolicy } from '../src/files/fileExclusions.ts';
import { configureRipgrep, resolveRipgrep } from '../src/files/rgRunner.ts';
import { getRegisteredWorktrees } from '../src/git/WorktreeDiscovery.ts';
import { createFilePathIndex } from '../src/search/filePathIndex.ts';

if (!process.argv[2]) {
	console.error('Usage: node tests/searchBenchmark.mjs /absolute/project/path [query] [rounds] [rg-path]');
	process.exit(1);
}
const root = path.resolve(process.argv[2]);
const query = process.argv[3] ?? 'StatsController';
const rounds = Math.max(4, Number.parseInt(process.argv[4] ?? '10', 10) || 10);

configureRipgrep(process.argv[5] ?? '');
const { executable: rg, configuredError } = await resolveRipgrep();
if (configuredError || !rg) {
	console.error(configuredError ? 'Invalid explicit ripgrep path' : 'Could not find ripgrep');
	process.exitCode = 1;
} else {
	const { invalidateFilePathIndex, searchFilePathIndex, dispose } = createFilePathIndex();
	const worktrees = await getRegisteredWorktrees(root);
	const scope = new FileScope(root, {
		showHidden: true, includeWorktrees: false, excludedFiles: activeExclusionPolicy(), worktreeRoots: worktrees,
	});
	const rgArgs = ['--threads', '4', '--files', '--hidden', '--no-ignore', '--null', ...scope.rgExclusions('filename'), '--', '.'];
	const needle = query.toLowerCase();

	const percentile = (values, fraction) => {
		const sorted = [...values].sort((a, b) => a - b);
		return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? 0;
	};
	const summarize = (values) => ({
		firstMs: Number((values[0] ?? 0).toFixed(2)),
		warmP50Ms: Number(percentile(values.slice(1), 0.5).toFixed(2)),
		warmP95Ms: Number(percentile(values.slice(1), 0.95).toFixed(2)),
	});
	const baselineTimes = [];
	const rebuildTimes = [];
	let baselineCount = 0;
	let indexCount = 0;
	let indexedFiles = 0;

	for (let round = 0; round < rounds; round++) {
		const measureBaseline = () => {
			const started = performance.now();
			const result = spawnSync(rg, rgArgs, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
			if (result.status !== 0 && result.status !== 1) {
				throw result.error ?? new Error(result.stderr || `rg exited with ${result.status}`);
			}
			baselineCount = result.stdout.split('\0').filter(file => file && path.resolve(root, file).toLowerCase().includes(needle)).length;
			baselineTimes.push(performance.now() - started);
		};
		const measureRebuild = async () => {
			invalidateFilePathIndex(root);
			const started = performance.now();
			const result = await searchFilePathIndex(root, query, { limit: 500, worktreeRoots: worktrees });
			rebuildTimes.push(performance.now() - started);
			indexCount = result.total ?? null;
			indexedFiles = result.indexedFiles;
		};

		if (round % 2 === 0) {
			measureBaseline();
			await measureRebuild();
		} else {
			await measureRebuild();
			measureBaseline();
		}
	}

	const warmTimes = [];
	for (let index = 0; index < rounds; index++) {
		const started = performance.now();
		await searchFilePathIndex(root, query, { limit: 500, worktreeRoots: worktrees });
		warmTimes.push(performance.now() - started);
	}

	dispose();
	console.log(JSON.stringify({
		root,
		query,
		rg,
		worktreeRoots: worktrees.length,
		coverage: 'rg --files --hidden --no-ignore with the same metadata, conventional worktree, and registered worktree excludes as FilePathIndex',
		iterations: rounds,
		baselineMatches: baselineCount,
		indexMatches: indexCount, // null when the substring result exceeds the page limit
		indexedPaths: indexedFiles,
		osPageCache: 'not flushed; first measurement is process-cold only',
		baselineRg: summarize(baselineTimes),
		forcedIndexRebuild: summarize(rebuildTimes),
		warmIndexQuery: summarize(warmTimes),
		medianRebuildDeltaMs: Number((percentile(rebuildTimes, 0.5) - percentile(baselineTimes, 0.5)).toFixed(2)),
	}, null, 2));
}
