import { folderAliases, folderSvg } from './materialFolderIconData.ts';

// Material uses the same five spellings and the same open suffix for every alias.
const icons = new Map<string, string>();
for (const [id, aliases] of Object.entries(folderAliases)) {
	for (const name of aliases) {
		for (const key of [name, '.' + name, '_' + name, '-' + name, '__' + name + '__']) icons.set(key, id);
	}
}
const urls = new Map<string, string>();

/** Material Icon Theme folder artwork, bundled locally with no editor dependency. */
export function folderIcon(name: string, expanded: boolean) {
	const base = icons.get(name.toLowerCase()) ?? 'folder';
	const id = expanded ? base + '-open' : base;
	let url = urls.get(id);
	if (!url) {
		url = `url("data:image/svg+xml,${encodeURIComponent(folderSvg[id]!)}")`;
		urls.set(id, url);
	}
	return { id, url };
}

export function setFolderIcon(element: HTMLElement, name: string, expanded: boolean) {
	const icon = folderIcon(name, expanded);
	element.addClass('so-material-folder-icon');
	element.dataset.icon = icon.id;
	element.setCssProps({ '--so-folder-icon': icon.url });
}
