import { App, Component, Notice, Platform, PluginSettingTab, Setting, type Plugin } from 'obsidian';
import {
	DEFAULT_SHORTCUTS, SHORTCUT_ACTIONS, shortcutFromEvent, shortcutLabel, sameShortcut,
	type ShortcutAction, type SourceObserverSettings, type SyntaxTheme,
} from '../app/index.ts';
import { detectGo, detectGopls, detectIntelephense, detectNode } from '../desktop/index.ts';
import { normalizeExcludedFiles, resolveRipgrep, type RipgrepResolution } from '../files/index.ts';

interface SettingsHost extends Plugin { settings: SourceObserverSettings; saveSettings(): Promise<void> }
type KeysOf<T> = { [K in keyof SourceObserverSettings]: SourceObserverSettings[K] extends T ? K : never }[keyof SourceObserverSettings];

function ripgrepDescription(found: RipgrepResolution): string {
	const skipped = found.configuredError ? `${found.configuredPath} is ${found.configuredError}. ` : '';
	if (!found.executable) {
		return `${skipped}Ripgrep was not found, so text search uses a much slower built-in scan. Install it with brew install ripgrep or enter its path.`;
	}
	return `${skipped}Using ${found.executable}${found.source === 'auto' ? ' (auto-detected)' : ''}. Leave empty to auto-detect.`;
}
/** Obsidian settings tab for configuring font size and hidden-file visibility. */
export class SourceObserverSettingTab extends PluginSettingTab {
	plugin: SettingsHost;
	private shortcutListeners = new Component();

	constructor(app: App, plugin: SettingsHost) {
		super(app, plugin);
		this.plugin = plugin;
		plugin.register(() => this.shortcutListeners.unload());
	}

	display(): void {
		const { containerEl } = this;
		this.shortcutListeners.unload(); this.shortcutListeners.load();
		containerEl.empty();

		const { settings } = this.plugin;
		const setting = (name: string, desc: string) => new Setting(containerEl).setName(name).setDesc(desc);
		const toggle = (key: KeysOf<boolean>, name: string, desc: string) =>
			setting(name, desc).addToggle(input => input.setValue(settings[key]).onChange(value => {
				settings[key] = value;
				return this.plugin.saveSettings();
			}));
		const fontSize = (key: KeysOf<number>, name: string, desc: string) =>
			setting(name, desc).addSlider(input => input.setLimits(10, 20, 1).setDynamicTooltip().setValue(settings[key]).onChange(value => {
				settings[key] = value;
				return this.plugin.saveSettings();
			}));
		const text = (name: string, desc: string, placeholder: string,
			key: 'nodePath' | 'intelephensePath' | 'intelephenseLicence' | 'goPath' | 'goplsPath' | 'editorFontFamily') =>
			setting(name, desc).addText(input => input.setPlaceholder(placeholder).setValue(settings[key]).onChange(value => {
				settings[key] = value.trim() || (key === 'editorFontFamily' ? 'JetBrains Mono' : '');
				return this.plugin.saveSettings();
			}));

		toggle('replaceFileExplorer', 'Replace Obsidian file explorer',
			'Show source folders in the left files panel while the source observer tab is active. Switching to a note restores Obsidian files. Code and diffs stay in the main tab.');
		toggle('doubleShiftSearch', 'Double shift search', 'Open search everywhere with two shift taps while the source view has focus.');
		this.showShortcuts();
		fontSize('fontSize', 'Font size', 'Code viewer font size in px');
		fontSize('sidebarFontSize', 'Sidebar font size', 'Text size of folder tabs, the file tree, changes and their filters in px');
		setting('Syntax theme', 'Colours used by the code viewer').addDropdown(input => input
			.addOptions({ obsidian: 'Obsidian (follows vault theme)', 'cursor-monokai': 'Cursor Monokai Pro', 'dark-plus': 'VS Code Dark+', 'one-dark': 'One Dark' })
			.setValue(settings.syntaxTheme).onChange(value => {
				settings.syntaxTheme = value as SyntaxTheme;
				return this.plugin.saveSettings();
			}));
		text('Editor font family', 'Choose the font used by the code viewer', 'Monospace font', 'editorFontFamily');
		toggle('editorFontLigatures', 'Font ligatures', 'Use programming ligatures when supported by the selected font');

		new Setting(containerEl).setName('Php navigation').setHeading();
		toggle('phpLsp', 'Enable php language server',
			'Cmd-click or f12 jumps to a definition, shift-f12 lists references, cmd-[ goes back. Uses intelephense, one process per composer project.');
		text('Node path', 'Leave empty to auto-detect.', detectNode() || 'not found', 'nodePath');
		text('Intelephense path', 'Path to intelephense.js. Leave empty to use the one bundled with Cursor or VS Code.',
			detectIntelephense() || 'not found', 'intelephensePath');
		text('Intelephense licence key', 'Optional; unlocks premium features such as go to implementation.', '', 'intelephenseLicence');

		new Setting(containerEl).setName('Go navigation').setHeading();
		toggle('goLsp', 'Enable Go language server', 'Browse definitions, references, documentation and symbols using gopls and a locally installed toolchain.');
		text('Go path', 'Path to the go executable. Leave empty to auto-detect.', detectGo() || 'not found', 'goPath');
		text('Gopls path', 'Path to gopls. Install with go install golang.org/x/tools/gopls@latest, then leave empty to auto-detect.',
			detectGopls() || 'not found', 'goplsPath');

		new Setting(containerEl).setName('Search').setHeading();
		let ripgrepCheck = 0;
		const ripgrep = new Setting(containerEl).setName('Ripgrep path');
		const showRipgrep = () => {
			const check = ++ripgrepCheck;
			ripgrep.setDesc('Path to the rg executable used by search. Checking…');
			void resolveRipgrep().then((found) => { if (check === ripgrepCheck) ripgrep.setDesc(ripgrepDescription(found)); });
		};
		ripgrep.addText((input) =>
			input
				.setPlaceholder('Auto-detect')
				.setValue(this.plugin.settings.ripgrepPath)
				.onChange(async (value) => {
					this.plugin.settings.ripgrepPath = value.trim();
					await this.plugin.saveSettings();
					showRipgrep();
				}),
		);
		showRipgrep();

		new Setting(containerEl).setName('Files').setHeading();

		toggle('showHidden', 'Show hidden files', 'Show files and folders starting with a dot');
		new Setting(containerEl)
			.setName('Excluded files')
			.setDesc('Hide matching files and folders from the tree, quick open and search. One glob per line; a pattern without a slash matches a name at any depth.')
			.addTextArea((area) => {
				// eslint-disable-next-line obsidianmd/ui/sentence-case -- A literal filename example.
				area.setPlaceholder('.DS_Store').setValue(this.plugin.settings.excludedFiles.join('\n'));
				area.inputEl.rows = 4;
				// Apply on blur so a half-typed pattern does not hide files.
				area.inputEl.addEventListener('change', () => {
					this.plugin.settings.excludedFiles = normalizeExcludedFiles(area.getValue().split('\n'));
					void this.plugin.saveSettings();
				});
			});

		toggle('includeWorktrees', 'Include worktrees', 'Show Git worktree folders in the file tree');
		toggle('gitPanelHidden', 'Hide Git changes panel', 'Hide the Git changes panel in the sidebar');
	}

	private showShortcuts() {
		const { containerEl } = this;
		const { shortcuts } = this.plugin.settings;
		new Setting(containerEl).setName('Keyboard shortcuts').setDesc('Click a shortcut field and press a key combination. These shortcuts apply while the source view has focus. Commands are also available in Obsidian hotkeys.').setHeading();
		const actions = Object.keys(SHORTCUT_ACTIONS) as ShortcutAction[];
		for (const action of actions) {
			const conflicts = (shortcut: typeof shortcuts[ShortcutAction]) => {
				const conflict = actions.find(key => key !== action && sameShortcut(shortcut, shortcuts[key]));
				if (conflict) new Notice(`This shortcut is assigned to ${SHORTCUT_ACTIONS[conflict]}. Clear it first.`);
				return !!conflict;
			};
			const setting = new Setting(containerEl).setName(SHORTCUT_ACTIONS[action]);
			setting.addText((input) => {
				input.inputEl.readOnly = true;
				input.inputEl.setAttribute('aria-label', `${SHORTCUT_ACTIONS[action]} shortcut`);
				input.setValue(shortcutLabel(shortcuts[action], Platform.isMacOS));
				this.shortcutListeners.registerDomEvent(input.inputEl, 'keydown', (event) => {
					if (event.key === 'Tab') return;
					event.preventDefault(); event.stopPropagation();
					if (event.key === 'Escape') { input.inputEl.blur(); return; }
					const shortcut = shortcutFromEvent(event, Platform.isMacOS); if (!shortcut) return;
					if (conflicts(shortcut)) return;
					shortcuts[action] = shortcut;
					input.setValue(shortcutLabel(shortcut, Platform.isMacOS));
					void this.plugin.saveSettings();
				});
			});
			setting.addExtraButton((button) => button.setIcon('x').setTooltip('Clear shortcut').onClick(async () => {
				shortcuts[action] = null; await this.plugin.saveSettings(); this.display();
			}));
			setting.addExtraButton((button) => button.setIcon('reset').setTooltip('Restore default shortcut').onClick(async () => {
				const shortcut = DEFAULT_SHORTCUTS[action];
				if (conflicts(shortcut)) return;
				shortcuts[action] = shortcut; await this.plugin.saveSettings(); this.display();
			}));
		}
	}
}
