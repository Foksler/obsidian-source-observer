import { execFile } from 'child_process';
import { realpath } from 'fs/promises';
import * as path from 'path';
import { promisify } from 'util';
import type { RepositoryContext, RepositoryReader } from './GitRepositoryStore.ts';
import { maxDiffLength } from './lineChanges.ts';

const exec = promisify(execFile);

export interface ChangeBase {
	context: RepositoryContext;
	/** Empty for a staged addition, null when no comparison is available. */
	text: string | null;
}

async function headText(context: RepositoryContext, file: string): Promise<string | null> {
	try {
		// Read bytes with a separate, smaller limit than repository-wide status.
		const { stdout } = await exec('git', ['--no-optional-locks', 'cat-file', 'blob', `HEAD:${file}`], {
			cwd: context.root, encoding: 'buffer', maxBuffer: maxDiffLength, timeout: 5000,
		});
		const text = stdout.toString('utf8');
		return !text.includes('\0') && Buffer.from(text).equals(stdout) ? text : null;
	} catch {
		// No HEAD yet, ignored path, oversized blob or an unavailable repository.
		return null;
	}
}

export async function readChangeBase(repositories: RepositoryReader, filePath: string): Promise<ChangeBase | null> {
	const target = await realpath(filePath).catch(() => null);
	if (!target) return null;
	const owner = await repositories.resolve(target, false);
	if (owner.state !== 'ready') return null;
	const { context } = owner;
	const file = path.relative(context.root, target).split(path.sep).join('/');
	const snapshot = await repositories.read(context);
	if (snapshot.state !== 'ready') return { context, text: null };
	const change = snapshot.changes.find(entry => entry.file === file);
	if (change?.code === '??' || change?.code === '!!' || change?.code.startsWith('D')) return { context, text: null };
	if (change?.code.startsWith('A') || change?.code.startsWith('C')) return { context, text: '' };
	// A clean file can still have unsaved edits. Status alone cannot tell us
	// what's in the editor or whether a commit changed the base since last time.
	return { context, text: await headText(context, change?.originalFile ?? file) };
}
