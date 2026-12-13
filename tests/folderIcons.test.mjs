import assert from 'node:assert/strict';
import test from 'node:test';
import { folderIcon } from '../src/ui/folderIcons.ts';
import { folderAliases, folderSvg } from '../src/ui/materialFolderIconData.ts';

test('folder families have unique aliases and complete open and closed artwork', () => {
	const names = new Set();
	for (const [family, aliases] of Object.entries(folderAliases)) {
		for (const alias of aliases) {
			for (const name of [alias, '.' + alias, '_' + alias, '-' + alias, '__' + alias + '__']) {
				assert.ok(!names.has(name), name);
				names.add(name);
				// The original upstream catalogue includes case-sensitive keys unreachable after lowercasing.
				const base = name === name.toLowerCase() ? family : 'folder';
				for (const expanded of [false, true]) {
					const { id, url } = folderIcon(name, expanded);
					assert.equal(id, expanded ? base + '-open' : base, name);
					assert.ok(folderSvg[id]?.includes('<svg'), id);
					assert.ok(url.includes(encodeURIComponent(folderSvg[id])));
				}
			}
		}
	}
	assert.equal(names.size, 1665);
	assert.equal(folderIcon('Src', true).id, 'folder-src-open');
	assert.equal(folderIcon('constructor', false).id, 'folder');
});
