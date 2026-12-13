// Run from either checkout with the same script and corpus, e.g.
// node tests/fileQueryBenchmark.mjs /path/to/old/source-observer
// Optional second argument: project folder for a real (filename-only) inventory.
// No source contents, filenames or machine-specific paths are printed.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { WorktreeDiscovery } from '../src/git/WorktreeDiscovery.ts';
import { collectFilePaths } from '../src/files/fileInventory.ts';

// --verify also compares the full results for the large-workspace report queries.
const verify = process.argv.includes('--verify');
const [checkout = '.', project] = process.argv.slice(2).filter(arg => arg !== '--verify');
const source = path.resolve(checkout);
const { createFilePathIndex } = await import(pathToFileURL(path.join(source, 'src/search/filePathIndex.ts')));
const root = path.resolve(project ?? '/project');
const queries = verify
	? ['p', 'pr', 'pred', 'Prediction', 'PController', 'service', 'app service', 'AuthorStats']
	: ['p', 'pr', 'pro', 'Product', 'PController', 'service', 'app service', 'ProductStats'];
const names = ['PaymentService', 'ProjectController', 'PostController', 'ProductService',
	'PriceCalculator', 'ProductController', 'ProviderFactory', 'ProductStats'];

async function corpus() {
	if (!project) return Array.from({ length: 120000 }, (_, i) =>
		`app/module${Math.floor(i / 1000)}/domain${Math.floor(i / names.length) % 125}/${names[i % names.length]}.ts`);
	const discovery = new WorktreeDiscovery();
	try {
		const roots = await discovery.roots(root);
		const result = await collectFilePaths(root, false, roots, new AbortController().signal, 250000);
		if (result.truncated) throw Error('This benchmark requires an inventory of at most 250,000 paths');
		return result.paths;
	} finally { discovery.dispose(); }
}

const paths = (await corpus()).sort();
const index = createFilePathIndex({ collect: async () => ({paths: paths.slice(), truncated: false}) });
const start = performance.now();
await index.warmFileIndex(root);
const buildMs = performance.now() - start;
const signature = createHash('sha256');
const samples = [];
for (let round = -2; round < 6; round++) {
	for (const query of queries) {
		const before = performance.now();
		const result = await index.searchFilePathIndex(root, query, { matchMode: 'fuzzy', limit: 500 });
		const ms = performance.now() - before;
		if (round >= 0) samples.push(ms);
		if (!round) signature.update(JSON.stringify([result.total, result.truncated, result.files]));
	}
}
// Keep full-list work out of timed samples. Compare each page to its own unbounded result.
let fullResults;
if (verify) {
	const full = createHash('sha256');
	for (const query of queries) {
		const all = await index.searchFilePathIndex(root, query, { matchMode: 'fuzzy', limit: paths.length + 1 });
		const page = await index.searchFilePathIndex(root, query, { matchMode: 'fuzzy', limit: 500 });
		if (all.truncated || all.total !== all.files.length || page.total !== all.total
			|| page.truncated !== (all.total > 500) || page.files.length !== Math.min(500, all.total)
			|| page.files.some((file, i) => file !== all.files[i])) throw Error('Inconsistent fuzzy search page');
		full.update(JSON.stringify([query, all.total, all.truncated, all.files]));
	}
	fullResults = full.digest('hex');
}
index.dispose();
samples.sort((a, b) => a - b);
const percentile = p => Number(samples[Math.ceil(samples.length * p) - 1].toFixed(2));
console.log(JSON.stringify({ paths: paths.length, corpus: createHash('sha256').update(paths.join('\0')).digest('hex'),
	results: signature.digest('hex'), fullResults, buildMs: Math.round(buildMs), queries: samples.length,
	p50Ms: percentile(.5), p95Ms: percentile(.95) }));
