import { type Component, setIcon } from 'obsidian';

let sectionTitleCount = 0;

export function buildSection(owner: Component, parent: HTMLElement, title: string) {
	const section = parent.createDiv({ cls: 'so-section' });
	const header = section.createDiv({ cls: 'so-section-header' });

	const toggle = header.createEl('button', { cls: 'so-section-toggle', attr: { 'aria-label': `Toggle ${title.toLowerCase()}`, 'aria-expanded': 'true' } });
	const chevron = toggle.createSpan({ cls: 'so-section-chevron', text: '▾' });
	const titleId = `so-section-title-${++sectionTitleCount}`;
	toggle.createSpan({ cls: 'so-section-title', text: title, attr: { id: titleId } });

	const headerRight = header.createDiv({ cls: 'so-section-header-right' });
	const searchBtn = headerRight.createEl('button', { cls: 'so-search-icon-btn', attr: { 'aria-label': `Filter ${title.toLowerCase()}` } });
	setIcon(searchBtn, 'search');

	const body = section.createDiv({ cls: 'so-section-body' });
	const searchInput = body.createEl('input', {
		cls: 'so-search-input so-search-input-hidden',
		attr: { type: 'text', placeholder: `Search ${title.toLowerCase()}…` },
	});

	owner.registerDomEvent(toggle, 'click', () => {
		const isOpen = !body.hasClass('so-section-body-hidden');
		body.toggleClass('so-section-body-hidden', isOpen);
		chevron.setText(isOpen ? '▸' : '▾');
		toggle.setAttribute('aria-expanded', String(!isOpen));
	});

	owner.registerDomEvent(searchBtn, 'click', (e) => {
		e.stopPropagation();
		const hidden = searchInput.hasClass('so-search-input-hidden');
		searchInput.toggleClass('so-search-input-hidden', !hidden);
		if (hidden) {
			body.removeClass('so-section-body-hidden');
			chevron.setText('▾');
			toggle.setAttribute('aria-expanded', 'true');
			searchInput.focus();
		} else {
			searchInput.value = '';
			searchInput.dispatchEvent(new Event('input'));
		}
	});

	return { section, body, searchInput, headerRight, titleId };
}
