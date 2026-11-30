import { spawn } from 'child_process';
import { constants as fsConstants } from 'fs';
import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface RgOutput { text: string; truncated: boolean; }

/** Which ripgrep the searches use; `configuredError` explains why a configured path was skipped. */
export interface RipgrepResolution {
	executable: string | null;
	source: 'configured' | 'auto' | null;
	configuredPath: string;
	configuredError?: string;
}

// A missing ripgrep or configured path is looked up again later, so installing it needs no Obsidian restart.
const MISSING_RECHECK_MS = 30_000;
let configuredPath = '';
let cached: { value: RipgrepResolution; at: number; promise: Promise<RipgrepResolution> } | null = null;
let pending: Promise<RipgrepResolution> | null = null;

function expandHome(value: string): string {
	if (value === '~') return os.homedir();
	return value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value;
}

/** Set the user's ripgrep path; empty means auto-detect. Takes effect on the next search. */
export function configureRipgrep(executablePath: string): void {
	const next = expandHome(executablePath.trim());
	if (next === configuredPath) return;
	configuredPath = next;
	cached = null;
	pending = null;
}

/** Conventional ripgrep locations, in lookup order, after the directories on PATH. */
export function ripgrepCandidates(home = os.homedir(), platform: string = process.platform, arch: string = process.arch,
	envPath = process.env.PATH ?? ''): string[] {
	const binary = platform === 'win32' ? 'rg.exe' : 'rg';
	const editorRipgrep = (app: string) => {
		const modules = `${app}/Contents/Resources/app/node_modules`;
		return [`${modules}/@cursor/ripgrep-${platform}-${arch}/bin/${binary}`, `${modules}/@vscode/ripgrep/bin/${binary}`];
	};
	const apps = ['Cursor', 'Cursor - Insiders', 'Visual Studio Code', 'Visual Studio Code - Insiders'];
	return [...new Set([
		...envPath.split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, binary)),
		'/opt/homebrew/bin/rg',
		'/usr/local/bin/rg',
		'/usr/bin/rg',
		'/opt/local/bin/rg',
		path.join(home, '.local/bin/rg'),
		path.join(home, '.cargo/bin/rg'),
		...apps.flatMap((app) => editorRipgrep(`/Applications/${app}.app`)),
		...apps.flatMap((app) => editorRipgrep(path.join(home, 'Applications', `${app}.app`))),
	])];
}

async function executableFile(candidate: string): Promise<boolean> {
	try {
		await fsp.access(candidate, fsConstants.X_OK);
		return (await fsp.stat(candidate)).isFile();
	} catch { return false; }
}

async function lookupRipgrep(requested: string): Promise<RipgrepResolution> {
	let configuredError: string | undefined;
	if (requested) {
		if (await executableFile(requested)) return { executable: requested, source: 'configured', configuredPath: requested };
		configuredError = 'not an executable file';
	}
	for (const candidate of ripgrepCandidates()) {
		if (await executableFile(candidate)) return { executable: candidate, source: 'auto', configuredPath: requested, configuredError };
	}
	return { executable: null, source: null, configuredPath: requested, configuredError };
}

/** Resolve the configured ripgrep first, then the conventional locations. */
export function resolveRipgrep(): Promise<RipgrepResolution> {
	const settled = cached && cached.value.executable && !cached.value.configuredError;
	if (cached && (settled || Date.now() - cached.at < MISSING_RECHECK_MS)) return cached.promise;
	if (!pending) {
		const lookup = lookupRipgrep(configuredPath).then((value) => {
			// A path changed during the lookup must not be overwritten by the stale result.
			if (pending === lookup) { cached = { value, at: Date.now(), promise: lookup }; pending = null; }
			return value;
		});
		pending = lookup;
	}
	return pending;
}

export async function resolveRgExecutable(): Promise<string | null> {
	return (await resolveRipgrep()).executable;
}

export async function runRipgrep(args: string[], signal: AbortSignal, maxBytes = 8 * 1024 * 1024, cwd?: string): Promise<RgOutput> {
	if (signal.aborted) throw new Error('Search cancelled');
	const executable = await resolveRgExecutable();
	if (signal.aborted) throw new Error('Search cancelled');
	if (!executable) {
		const error = new Error('ripgrep executable was not found') as NodeJS.ErrnoException;
		error.code = 'ENOENT';
		throw error;
	}
	return new Promise((resolve, reject) => {
		const child = spawn(executable, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
		let stdout = '';
		let stderr = '';
		let bytes = 0;
		let truncated = false;
		child.stdout.setEncoding('utf8');
		child.stdout.on('data', (chunk: string) => {
			if (truncated) return;
			const chunkBytes = Buffer.byteLength(chunk, 'utf8');
			if (bytes + chunkBytes <= maxBytes) {
				stdout += chunk;
				bytes += chunkBytes;
				return;
			}
			const remaining = Math.max(0, maxBytes - bytes);
			stdout += Buffer.from(chunk).subarray(0, remaining).toString('utf8');
			truncated = true;
			child.kill();
		});
		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (chunk: string) => { stderr += chunk; });
		child.once('error', reject);
		child.once('close', (code) => {
			signal.removeEventListener('abort', abort);
			if (signal.aborted) reject(new Error('Search cancelled'));
			else if (truncated || code === 0 || code === 1) resolve({ text: stdout, truncated });
			else reject(new Error(stderr.trim() || `rg exited with code ${code}`));
		});
		const abort = () => child.kill();
		if (signal.aborted) abort();
		else signal.addEventListener('abort', abort, { once: true });
	});
}

/** Return false from the consumer to stop a bounded inventory; content searches consume the full stream. */
export async function streamRipgrep(args: string[], signal: AbortSignal, line: (record: string) => void | boolean, separator = '\n', cwd?: string): Promise<void> {
	if (signal.aborted) throw new Error('Search cancelled');
	const executable = await resolveRgExecutable();
	if (signal.aborted) throw new Error('Search cancelled');
	if (!executable) throw Object.assign(new Error('ripgrep executable was not found'), { code: 'ENOENT' });
	await new Promise<void>((resolve, reject) => {
		const child = spawn(executable, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
		let buffer = '';
		let stderr = '';
		let failed = false;
		let stopped = false;
		const abort = () => child.kill();
		const cleanup = () => signal.removeEventListener('abort', abort);
		const consume = (value: string) => {
			try { if (line(value) === false) { stopped = true; child.kill(); } }
			catch (error) { failed = true; cleanup(); child.kill(); reject(error instanceof Error ? error : new Error(String(error))); }
		};
		child.stdout.setEncoding('utf8');
		child.stdout.on('data', (chunk: string) => {
			if (signal.aborted || failed || stopped) return;
			buffer += chunk;
			let end: number;
			let start = 0;
			while ((end = buffer.indexOf(separator, start)) >= 0) {
				consume(buffer.slice(start, end));
				if (failed || stopped || signal.aborted) return;
				start = end + separator.length;
			}
			buffer = buffer.slice(start);
		});
		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-65536); });
		child.once('error', (error) => { failed = true; cleanup(); reject(error); });
		child.once('close', (code) => {
			cleanup();
			if (failed) return;
			if (signal.aborted) { reject(new Error('Search cancelled')); return; }
			if (!stopped && buffer) consume(buffer);
			if (failed) return;
			if (stopped || code === 0 || code === 1) resolve();
			else reject(new Error(stderr.trim() || `rg exited with code ${code}`));
		});
		if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
	});
}
