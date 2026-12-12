// Run from either checkout with the same script and corpus, e.g.
// node tests/fileQueryBenchmark.mjs /path/to/old/source-observer
// Optional second argument: project folder for a real (filename-only) inventory.
// No source contents, filenames or machine-specific paths are printed.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { WorktreeDiscovery } from '../src/git/WorktreeDiscovery.ts';
import { collectFilePaths } from '../src/files/fileInventory.ts';

const source = path.resolve(process.argv[2] ?? '.');
const { createFilePathIndex } = await import(pathToFileURL(path.join(source, 'src/search/filePathIndex.ts')));
const root = path.resolve(process.argv[3] ?? '/project');
const queries = ['p', 'pr', 'pro', 'Product', 'PController', 'service', 'app service', 'ProductStats'];
const names = ['PaymentService', 'ProjectController', 'PostController', 'ProductService',
	'PriceCalculator', 'ProductController', 'ProviderFactory', 'ProductStats'];

async function corpus() {
	if (!process.argv[3]) return Array.from({ length: 120000 }, (_, i) =>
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
index.dispose();
samples.sort((a, b) => a - b);
const percentile = p => Number(samples[Math.ceil(samples.length * p) - 1].toFixed(2));
console.log(JSON.stringify({ paths: paths.length, corpus: createHash('sha256').update(paths.join('\0')).digest('hex'),
	results: signature.digest('hex'), buildMs: Math.round(buildMs), queries: samples.length,
	p50Ms: percentile(.5), p95Ms: percentile(.95) }));
