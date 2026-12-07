import * as path from 'path';
import { classHighlighter, highlightTree } from '@lezer/highlight';
import { phpLanguage } from '@codemirror/lang-php';
import { javascriptLanguage, typescriptLanguage, jsxLanguage, tsxLanguage } from '@codemirror/lang-javascript';
import { jsonLanguage } from '@codemirror/lang-json';
import { pythonLanguage } from '@codemirror/lang-python';
import { rustLanguage } from '@codemirror/lang-rust';
import { cssLanguage } from '@codemirror/lang-css';
import { htmlLanguage } from '@codemirror/lang-html';
import { goLanguage } from '@codemirror/lang-go';
import { markdownLanguage } from '@codemirror/lang-markdown';
import type { Language } from '@codemirror/language';
import { yamlWithKeyHighlighting } from './yamlSyntax.ts';
import { isStreamSyntax, streamLineTokens, syntaxForFile, type StreamSyntaxId, type SyntaxId } from './syntaxLanguages.ts';
import { searchHighlightRanges } from './searchEverywhereResults.ts';
import type { SearchMatch, SearchOptions } from '../search/index.ts';

const phpSnippet = phpLanguage.configure({ top: 'Program' });
const LEZER_SNIPPETS: Record<Exclude<SyntaxId, StreamSyntaxId>, Language> = {
	php: phpSnippet, go: goLanguage, javascript: javascriptLanguage, jsx: jsxLanguage,
	typescript: typescriptLanguage, tsx: tsxLanguage, python: pythonLanguage, rust: rustLanguage,
	css: cssLanguage, html: htmlLanguage, json: jsonLanguage, markdown: markdownLanguage,
	yaml: yamlWithKeyHighlighting().language,
};

/** A result line has no file content, so only the path selects its syntax. */
function snippetSyntax(text: string, file: string): SyntaxRange[] {
	const syntax: SyntaxRange[] = [];
	const id = syntaxForFile(file);
	if (!id) return syntax;
	if (isStreamSyntax(id)) {
		for (const { from, to, tags } of streamLineTokens(id, text)) {
			const className = classHighlighter.style(tags);
			if (className) syntax.push({ from, to, className });
		}
	} else highlightTree(LEZER_SNIPPETS[id].parser.parse(text), classHighlighter,
		(from, to, className) => syntax.push({ from, to, className }));
	return syntax;
}
interface SyntaxRange { from: number; to: number; className: string }
export interface FindSnippetPart { text: string; className: string; matched: boolean }

/** Merge syntax and query ranges before rendering, including queries spanning tokens. */
export function findSnippetParts(text: string, file: string, query: string, options: Omit<SearchOptions, 'query'>): FindSnippetPart[] {
	const syntax = snippetSyntax(text, file);
	const matches = searchHighlightRanges(text, query, options);
	const boundaries = [...new Set([0, text.length, ...syntax.flatMap(({ from, to }) => [from, to]), ...matches.flatMap(({ from, to }) => [from, to])])].sort((a, b) => a - b);
	const parts: FindSnippetPart[] = [];
	let token = 0, match = 0;
	for (let i = 0; i < boundaries.length - 1; i++) {
		const from = boundaries[i]!, to = boundaries[i + 1]!;
		while (syntax[token] && syntax[token]!.to <= from) token++;
		while (matches[match] && matches[match]!.to <= from) match++;
		parts.push({ text: text.slice(from, to), className: syntax[token] && syntax[token]!.from <= from ? syntax[token]!.className : '',
			matched: !!matches[match] && matches[match]!.from <= from });
	}
	return parts;
}

export function renderFindSnippet(target: HTMLElement, match: SearchMatch, query: string, options: Omit<SearchOptions, 'query'>) {
	for (const part of findSnippetParts(match.text, match.filePath, query, options)) {
		target.createEl(part.matched ? 'mark' : 'span', { text: part.text, cls: part.matched ? 'so-find-match' : part.className });
	}
}

export function renderFindLocation(target: HTMLElement, root: string, match: SearchMatch) {
	const relative = path.relative(root, match.filePath);
	const parent = path.dirname(relative);
	const folders = parent === '.' ? [] : parent.split(path.sep);
	const directory = folders.length > 2 ? `${folders[0]}/…/` : folders.length ? `${folders.join('/')}/` : '';
	target.setAttribute('title', `${match.filePath}:${match.line}:${match.column}`);
	target.createSpan({ cls: 'so-find-path', text: directory });
	target.createSpan({ cls: 'so-find-file-name', text: path.basename(match.filePath) });
	target.createSpan({ cls: 'so-find-line', text: String(match.line) });
}

export function renderFindFileHeader(header: HTMLElement, root: string, match: SearchMatch) {
	header.empty();
	header.setAttribute('title', `${match.filePath}:${match.line}:${match.column}`);
	header.createSpan({ cls: 'so-find-preview-name', text: path.basename(match.filePath) });
	const directory = path.relative(root, path.dirname(match.filePath));
	header.createSpan({ cls: 'so-find-preview-directory', text: directory || path.basename(root) });
}
