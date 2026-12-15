import { execFileSync } from 'node:child_process';
import process from 'node:process';

export function sourceObserverUri(url) {
	if (typeof url !== 'string') return null;
	const match = /^https:\/\/so\.invalid\/#([^\s:?#&]+):([1-9][0-9]*):([1-9][0-9]*)$/u.exec(url);
	if (!match) return null;
	const [, path, line, column] = match;
	if (!Number.isSafeInteger(Number(line)) || !Number.isSafeInteger(Number(column))) return null;

	let parts;
	try {
		parts = path.split('/').map(decodeURIComponent);
	} catch { return null; }
	if (parts.length < 2 || parts.some(part => !part || part === '.' || part === '..'
		|| /[\\/:\p{Cc}]/u.test(part))) return null;

	const file = encodeURIComponent(parts.join('/'));
	return `obsidian://source-observer?vault=context-docs&file=${file}&line=${line}&column=${column}`;
}

if (import.meta.main) {
	const uri = sourceObserverUri(process.env.HERDR_PLUGIN_CLICKED_URL);
	if (uri) execFileSync('/usr/bin/open', [uri]);
	else process.exitCode = 1;
}
