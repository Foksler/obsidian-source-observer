import * as path from 'path';
import { highlightingFor, LanguageSupport, StreamLanguage, StringStream, syntaxTree, type StreamParser } from '@codemirror/language';
import { RangeSetBuilder } from '@codemirror/state';
import { Decoration, type DecorationSet, type EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import type { Tree } from '@lezer/common';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { nginx } from '@codemirror/legacy-modes/mode/nginx';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { diff } from '@codemirror/legacy-modes/mode/diff';
import { xml } from '@codemirror/legacy-modes/mode/xml';
import { standardSQL } from '@codemirror/legacy-modes/mode/sql';
import { tags as t, type Tag } from '@lezer/highlight';
import { isPhpFile } from '../files/index.ts';
import { yamlKeyTag } from './yamlSyntax.ts';

/**
 * One syntax per file, shared by the editor and Find in files snippets.
 * Lezer grammars cover programming languages; CodeMirror legacy modes cover
 * configuration formats that have no Lezer grammar.
 */
export type SyntaxId =
	| 'php' | 'go' | 'javascript' | 'jsx' | 'typescript' | 'tsx' | 'python' | 'rust' | 'css' | 'html'
	| 'json' | 'markdown' | 'yaml'
	| 'properties' | 'toml' | 'shell' | 'nginx' | 'dockerfile' | 'diff' | 'xml' | 'sql' | 'ignore';

/** Maps, not objects: a file named `constructor` must not hit the prototype. */
function lookup(entries: Record<string, SyntaxId>): ReadonlyMap<string, SyntaxId> {
	return new Map(Object.entries(entries));
}

const BY_EXTENSION = lookup({
	go: 'go',
	js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx',
	ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx',
	py: 'python', rs: 'rust', css: 'css', html: 'html', htm: 'html',
	json: 'json', jsonc: 'json', md: 'markdown', mdx: 'markdown', yml: 'yaml', yaml: 'yaml',
	ini: 'properties', cfg: 'properties', conf: 'properties', properties: 'properties', env: 'properties',
	gitconfig: 'properties', editorconfig: 'properties', npmrc: 'properties',
	toml: 'toml',
	sh: 'shell', bash: 'shell', zsh: 'shell', ksh: 'shell',
	dockerfile: 'dockerfile', containerfile: 'dockerfile',
	diff: 'diff', patch: 'diff',
	xml: 'xml', plist: 'xml', svg: 'xml', xsd: 'xml', xsl: 'xml', xslt: 'xml',
	sql: 'sql',
	gitignore: 'ignore', dockerignore: 'ignore',
});

/** Exact lowercase file names without a telling extension. */
const BY_NAME = lookup({
	'.env': 'properties', 'env': 'properties', 'config': 'properties',
	'.gitconfig': 'properties', '.gitmodules': 'properties', '.editorconfig': 'properties',
	'.npmrc': 'properties', '.pypirc': 'properties', '.my.cnf': 'properties',
	'cargo.lock': 'toml', 'poetry.lock': 'toml', 'uv.lock': 'toml', 'pipfile': 'toml',
	'.bashrc': 'shell', '.bash_profile': 'shell', '.bash_aliases': 'shell', '.bash_logout': 'shell',
	'.profile': 'shell', '.zshrc': 'shell', '.zshenv': 'shell', '.zprofile': 'shell', '.zlogin': 'shell',
	'.zlogout': 'shell', '.envrc': 'shell',
	'dockerfile': 'dockerfile', 'containerfile': 'dockerfile',
	'nginx.conf': 'nginx',
	'ignore': 'ignore', '.gitignore': 'ignore', '.dockerignore': 'ignore', '.npmignore': 'ignore',
	'.prettierignore': 'ignore', '.eslintignore': 'ignore', '.ignore': 'ignore', '.rgignore': 'ignore',
	'.fdignore': 'ignore', '.helmignore': 'ignore',
});

const BY_INTERPRETER = lookup({
	sh: 'shell', bash: 'shell', zsh: 'shell', dash: 'shell', ksh: 'shell',
	node: 'javascript', php: 'php',
});

function syntaxForNamePrefix(name: string): SyntaxId | null {
	if (name.startsWith('.env.')) return 'properties';
	if (name.startsWith('dockerfile.') || name.startsWith('containerfile.')) return 'dockerfile';
	return null;
}

/** The interpreter named by a `#!` line: `/bin/bash`, `/usr/bin/env -S python3 -u`. */
function syntaxForShebang(firstLine: string): SyntaxId | null {
	const words = /^#!\s*(\S+)(.*)$/.exec(firstLine)?.slice(1) ?? [];
	if (!words.length) return null;
	let interpreter = path.posix.basename(words[0]!);
	if (interpreter === 'env') interpreter = words[1]!.trim().split(/\s+/).find((word) => !word.startsWith('-') && !word.includes('=')) ?? '';
	if (/^python[\d.]*$/.test(interpreter)) return 'python';
	return BY_INTERPRETER.get(interpreter) ?? null;
}

/**
 * A bare `config` is ini for git and ghostty but YAML for argocd and kubectl.
 * Without content (Find in files snippets) it stays ini.
 */
function sniffConfig(content: string): SyntaxId {
	const lines = content.split(/\r?\n/, 200).map((line) => line.trimEnd())
		.filter((line) => line.trim() && !/^\s*[#;]/.test(line)).slice(0, 50);
	if (lines.some((line) => /^\s*\[|^[^:\s]+\s*=/.test(line))) return 'properties';
	return lines.some((line) => /^---$|^\s*- |^[\w"'.-]+:(\s|$)/.test(line)) ? 'yaml' : 'properties';
}

/**
 * Resolve in order: PHP rules, exact file name, extension (with a parent
 * `nginx` folder turning `.conf` into nginx), name prefix, then the shebang.
 * `content` is the file text when known; snippets resolve by path only.
 */
export function syntaxForFile(filePath: string, content?: string): SyntaxId | null {
	if (isPhpFile(filePath)) return 'php';
	const name = path.basename(filePath).toLowerCase();
	if (name === 'config' && content !== undefined) return sniffConfig(content);
	const byName = BY_NAME.get(name);
	if (byName) return byName;
	const byExtension = BY_EXTENSION.get(path.extname(name).slice(1));
	if (byExtension) return byExtension === 'properties' && isNginxPath(filePath) ? 'nginx' : byExtension;
	return syntaxForNamePrefix(name) ?? (content === undefined ? null : syntaxForShebang(firstLineOf(content)));
}

function isNginxPath(filePath: string): boolean {
	return filePath.split(/[\\/]/).slice(0, -1).some((part) => part.toLowerCase() === 'nginx');
}

/**
 * Legacy modes are typed against `@codemirror/streamparser`, a types-only
 * copy of the same interface whose private `StringStream` fields make the two
 * declarations nominally distinct.
 */
const legacy = (mode: unknown) => mode as StreamParser<unknown>;

const own = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);

/** Legacy token names that do not match a tag name, as `StreamLanguage` maps them. */
const LEGACY_TAGS: Record<string, Tag> = {
	variable: t.variableName, 'variable-2': t.special(t.variableName), 'string-2': t.special(t.string),
	def: t.definition(t.variableName), tag: t.tagName, attribute: t.attributeName, type: t.typeName,
	builtin: t.standard(t.variableName), qualifier: t.modifier, error: t.invalid, header: t.heading,
	property: t.propertyName,
};

/** `variableName.special` style names: a tag followed by modifiers. */
function tagByName(name: string): Tag | null {
	const [base, ...modifiers] = name.split('.');
	let tag = own(t, base!) ? (t as unknown as Record<string, unknown>)[base!] : undefined;
	if (!tag || typeof tag === 'function') return null;
	for (const modifier of modifiers) {
		const apply = own(t, modifier) ? (t as unknown as Record<string, unknown>)[modifier] : undefined;
		if (typeof apply !== 'function') return null;
		tag = (apply as (tag: Tag) => Tag)(tag as Tag);
	}
	return tag as Tag;
}

/** Tags of every legacy token key, shared by all stream parsers so a key means one style. */
const TOKEN_TAGS = new Map<string, readonly Tag[]>();

/**
 * Turn each legacy token into a plugin-wide key whose tags come from the
 * plugin's `@lezer/highlight`, the instance its themes use. Obsidian's
 * `StreamLanguage` attaches styles through its own copy, which no plugin theme
 * matches, so `streamTokenHighlight` colours the keyed nodes instead.
 * `overrides` recolours chosen tokens, such as config keys.
 */
function withPluginTags(parser: StreamParser<unknown>, overrides: Record<string, Tag> = {}): StreamParser<unknown> {
	const tokenTable: Record<string, Tag[]> = {};
	const keys = new Map<string, string | null>();
	const resolve = (token: string): string | null => {
		if (keys.has(token)) return keys.get(token)!;
		const tags = token.split(' ').map((part) => (own(overrides, part) ? overrides[part] : undefined)
			?? (own(LEGACY_TAGS, part) ? LEGACY_TAGS[part] : undefined) ?? tagByName(part))
			.filter((tag): tag is Tag => !!tag);
		const key = tags.length ? `so-${TOKEN_TAGS.size}` : null;
		if (key) { TOKEN_TAGS.set(key, tags); tokenTable[key] = tags; }
		keys.set(token, key);
		return key;
	};
	return {
		...parser,
		token: (stream, state) => {
			const token = parser.token(stream, state);
			return token ? resolve(token) : null;
		},
		// The host emits a node named after the key; its own styling is unused.
		tokenTable,
	};
}

export interface TokenRange { from: number; to: number; tags: readonly Tag[] }

/** Legacy token nodes of `tree` between `from` and `to`. */
export function streamTokenRanges(tree: Tree, from = 0, to = tree.length): TokenRange[] {
	const ranges: TokenRange[] = [];
	tree.iterate({ from, to, enter(node) {
		const tags = TOKEN_TAGS.get(node.name);
		if (tags && node.to > node.from) ranges.push({ from: node.from, to: node.to, tags });
	} });
	return ranges;
}

const streamTokenHighlight = ViewPlugin.fromClass(class {
	decorations: DecorationSet;

	constructor(view: EditorView) {
		this.decorations = this.build(view);
	}

	update(update: ViewUpdate) {
		if (update.docChanged || update.viewportChanged || syntaxTree(update.state) !== syntaxTree(update.startState)
			|| update.transactions.some((transaction) => transaction.reconfigured)) {
			this.decorations = this.build(update.view);
		}
	}

	private build(view: EditorView): DecorationSet {
		const tree = syntaxTree(view.state);
		const builder = new RangeSetBuilder<Decoration>();
		for (const { from, to } of view.visibleRanges) {
			for (const range of streamTokenRanges(tree, from, to)) {
				const className = highlightingFor(view.state, range.tags);
				if (className) builder.add(range.from, range.to, markFor(className));
			}
		}
		return builder.finish();
	}
}, { decorations: (plugin) => plugin.decorations });

const marks = new Map<string, Decoration>();
function markFor(className: string): Decoration {
	let mark = marks.get(className);
	if (!mark) marks.set(className, mark = Decoration.mark({ class: className }));
	return mark;
}

/**
 * The properties mode treats every later `=` or `:` as a separator, leaving
 * the colon of `URL=https://host` uncoloured inside the value.
 */
function propertiesValues(parser: StreamParser<unknown>): StreamParser<unknown> {
	return {
		...parser,
		token: (stream, state) => {
			const inValue = !stream.sol() && (state as { position?: string }).position === 'quote';
			const token = parser.token(stream, state);
			return token === null && inValue ? 'quote' : token;
		},
	};
}

/** Comments and negated patterns of gitignore-style files. */
const ignoreFile: StreamParser<unknown> = {
	name: 'ignore',
	token(stream) {
		if (stream.sol() && stream.peek() === '#') { stream.skipToEnd(); return 'comment'; }
		if (stream.sol() && stream.eat('!')) return 'operator';
		stream.skipToEnd();
		return null;
	},
	languageData: { commentTokens: { line: '#' } },
};

const STREAM_PARSERS = {
	properties: withPluginTags(propertiesValues(legacy(properties)), { def: yamlKeyTag, quote: t.string }),
	toml: withPluginTags(legacy(toml), { property: yamlKeyTag }),
	shell: withPluginTags(legacy(shell)),
	nginx: withPluginTags(legacy(nginx)),
	dockerfile: withPluginTags(legacy(dockerFile)),
	diff: withPluginTags(legacy(diff)),
	xml: withPluginTags(legacy(xml)),
	sql: withPluginTags(legacy(standardSQL)),
	ignore: withPluginTags(ignoreFile),
} satisfies Partial<Record<SyntaxId, StreamParser<unknown>>>;

export type StreamSyntaxId = keyof typeof STREAM_PARSERS;
const streamLanguages = new Map<StreamSyntaxId, StreamLanguage<unknown>>();

export function isStreamSyntax(id: SyntaxId): id is StreamSyntaxId {
	return id in STREAM_PARSERS;
}

/** Cached per id: the language object is stateless and shared by all editors. */
export function streamLanguage(id: StreamSyntaxId): StreamLanguage<unknown> {
	let language = streamLanguages.get(id);
	if (!language) streamLanguages.set(id, language = StreamLanguage.define(STREAM_PARSERS[id]));
	return language;
}

export function streamLanguageSupport(id: StreamSyntaxId): LanguageSupport {
	return new LanguageSupport(streamLanguage(id), streamTokenHighlight);
}

/**
 * Tokenize one line without a parse context: Find in files snippets are
 * single lines, and Obsidian's stream parser needs an editor to run.
 */
export function streamLineTokens(id: StreamSyntaxId, line: string): TokenRange[] {
	const parser = STREAM_PARSERS[id];
	const state = parser.startState ? parser.startState(2) : true;
	const stream = new StringStream(line, 4, 2);
	const ranges: TokenRange[] = [];
	while (!stream.eol()) {
		stream.start = stream.pos;
		const key = parser.token(stream, state);
		if (stream.pos === stream.start) { stream.next(); continue; }
		const tags = key ? TOKEN_TAGS.get(key) : undefined;
		if (!tags) continue;
		// Like StreamLanguage, merge adjacent tokens with the same style (properties emits one per character).
		const last = ranges[ranges.length - 1];
		if (last && last.to === stream.start && last.tags === tags) last.to = stream.pos;
		else ranges.push({ from: stream.start, to: stream.pos, tags });
	}
	return ranges;
}

/** First line of `content` for shebang detection. */
export function firstLineOf(content: string): string {
	const end = content.search(/\r?\n/);
	return end < 0 ? content : content.slice(0, end);
}
