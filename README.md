# Source Observer

A lightweight codebase viewer for [Obsidian](https://obsidian.md). Browse any folder on disk, read files with syntax highlighting, and review git changes — without leaving your vault.

This repository extends [IceKhan13/obsidian-source-observer](https://github.com/IceKhan13/obsidian-source-observer)
with PHP language navigation, fuzzy quick open, source tabs and additional editor themes.
Originally created by [Iskandar Sitdikov](https://github.com/IceKhan13).
This fork is maintained by [Foksler](https://github.com/Foksler).
The original author's MIT licence and Git history are preserved.

![Source Observer](obsidian-plugin.png)

## Features

- **File tree** — open any folder, navigate directories, see file-type icons with language colours. Symlinks open like their targets, so a link to a folder expands in place; they are marked ↗ with the target in the tooltip, and broken links are dimmed. Search and the filename index do not follow them.
- **File actions** — right-click a tree row or press Shift+F10 to create a file or folder, copy its absolute or project-relative path, reveal it in Finder, or open its folder in Terminal on macOS. Markdown notes in the current vault offer **Open in Obsidian** to open the note in a separate native tab, including from a diff tab. HTML files also offer **Open in browser**, which uses the default browser even when `.html` is bound to an editor. Files and folders also offer **Delete**, which moves them to the system Trash and closes the code/diff tabs of everything removed; folders ask for confirmation first, and the open folder itself cannot be deleted. Deleting a symlink trashes the link only, never its target. **New file…** and **New folder…** create an empty entry inside the selected folder, or next to the selected file; a name such as `app/Http/Kernel.php` also creates the missing folders. An existing path is never overwritten, and a new file opens right away.
- **Syntax highlighting** — PHP, Go, JS/TS, Python, Rust, CSS, HTML, JSON, YAML and Markdown; choose Cursor Monokai Pro, VS Code Dark+, One Dark or your Obsidian theme
- **Language navigation** — local Intelephense for PHP and opt-in gopls for Go: definitions, references, hover documentation and symbols
- **Quick open** — search filenames and paths with fuzzy matching in a separate keyboard-driven picker
- **Source tabs** — open multiple files and diffs, with cursor and scroll position restoration
- **Editing** — edit any text file; changes are saved a second after you stop typing, when you switch files and on Cmd+S (Ctrl+S). A file changed on disk elsewhere is never overwritten unasked, and an open file without unsaved edits reloads when it changes on disk
- **Folder tabs** — open several folders from the toolbar, switch between them above the file tree, and close a folder with its × button. Each folder keeps its own files, cursor positions, navigation history, and search while the view is open; the folder list and active folder also survive a restart.
- **Git diff** — changed files listed in the sidebar with M/A/D badges and new/modified counts; click any file to see its diff or full content
- **Git tree colours** — modified files appear in amber, added/untracked files in green, deletions/conflicts in red. Files carry a status badge; folders carry a dot when they contain changes, even while collapsed. Decorations refresh automatically without resetting the tree. Nested repositories and worktrees are detected as their parent directories are opened.
- **Collapsible sections** — Files and Changes panels collapse independently
- **Search** — search content with regex and filters, or search filenames; worktrees are excluded by default and can be included
- **Search windows** — PhpStorm-style Search Everywhere and Find in Files windows with a source preview
- **Keyboard shortcuts** — record, clear or reset view shortcuts in the plugin settings

## Usage

1. Click the `</>` icon in the ribbon or run **Open Source Observer** from the command palette
2. Select **Open new project** (folder with a plus sign) in the toolbar to open one or more directories on your machine
3. Browse files in the **Files** panel — click to open with syntax highlighting
4. Switch to the **Changes** panel to see modified, added, and deleted files relative to git HEAD; click any file to view its diff
5. Use **Ctrl+P** or **Ctrl+Shift+O** for quick open (**Cmd** on macOS); use **Ctrl+Shift+F** for content search

## Open a source location from a link

Open a project folder in Source Observer once. The project can live outside the
vault. For example, with the folder `callsrunner` open in the `context-docs` vault,
this URI focuses the first digit of the Go version in `router/go.mod`:

```text
obsidian://source-observer?vault=context-docs&file=router%2Fgo.mod&line=3&column=4
```

- Include the exact vault name to route the link to the right window. Some
  desktop builds consume it before dispatch. If omitted, Obsidian chooses
  the vault and only that vault's open roots are eligible. Use a slash-separated
  path with at least two components.
  A unique open folder named by the first component wins. If `router` is open,
  the example selects that tab and opens `go.mod`. Otherwise it looks for
  `router/go.mod` under the open folders and requires exactly one match.
  To select the parent explicitly, use `callsrunner/router/go.mod`.
- Line and column default to 1. Use positive decimal integers. Columns count
  UTF-16 code units, including one unit per tab. The editor clamps positions
  past the end, scrolls to the caret and highlights its line. Normal autosave
  and conflict handling apply. Cancelling a save stops navigation.
- Encode each query value once with `encodeURIComponent`, including slashes
  and spaces (`%2F`, `%20`). Obsidian decodes the query before dispatch.
  Do not repeat keys. Only `vault`, `file`, `line` and `column` are supported.
- Links cannot add folders or invoke actions. Absolute paths, dot segments,
  symlinks, missing files, duplicate folder names and multiple matches are
  rejected. Filename exclusions apply. Only keep folders open whose files
  you are comfortable displaying from a link.

### Codex and Herdr on macOS

The optional [Herdr plugin](integrations/herdr) maps a short terminal link
to the Obsidian URI above. It targets the `context-docs` vault on this Mac.
Herdr 0.9.5 recognizes HTTP(S) text and explicit terminal hyperlinks.
Codex CLI 0.177.4 does not emit a terminal hyperlink for `obsidian://`,
and Ghostty 1.4.0 does not detect it as a bare URL. Leave `file_opener`
unchanged.

With Node.js 24.2+ on Herdr's PATH, run the following from the fork root.
Linking registers the local directory across Herdr sessions. Keep that
directory available and only link code you trust.

```sh
herdr plugin link "$PWD/integrations/herdr" --enabled
herdr plugin list --plugin local.source-observer --json
```

Hold **Control (⌃)** and left-click [go.mod · 1:15](https://so.invalid/#router/go.mod:1:15)
in a Codex reply inside Herdr with `ui.mouse_capture` enabled. The expected
position is line 1, column 15 in `router/go.mod`. Use a short Markdown label
so the entire destination travels with the link even in a narrow pane.
A hard line break in a visible URL can leave Herdr with a partial address.

Herdr dispatches matching clicks locally. The path and coordinates live in the
fragment. No web server or system URL registration is needed. Opening the link
in a browser or using Cmd-click can skip Herdr's handler. If a browser opens,
check the modifier, mouse capture and whether the link was split. Check the
action log with `herdr plugin log list --plugin local.source-observer --limit 3`.

Suggested Codex instruction for the `callsrunner` workspace

```text
For local source references use [NAME · L:C](https://so.invalid/#PATH:L:C).
Use a short filename for NAME. Make PATH relative to callsrunner, encode
each segment with encodeURIComponent and keep the slashes. Prefix root-level
files with callsrunner/. Use one-based lines and UTF-16 columns, defaulting
to 1. Keep each Markdown link intact and outside code formatting.
```

Generate Markdown for a source reference locally with Node.js.

```sh
node -e 'const [file,l=1,c=1] = process.argv.slice(1); const parts = file.split("/"); const path = parts.map(encodeURIComponent).join("/"); console.log(`[${parts.at(-1)} · ${l}:${c}](https://so.invalid/#${path}:${l}:${c})`)' -- router/go.mod 1 15
```

To test Obsidian independently, use the direct URI. This skips Herdr and does
not verify terminal click handling.

```sh
open 'obsidian://source-observer?vault=context-docs&file=router%2Fgo.mod&line=3&column=4'
```

To remove the integration, run `herdr plugin unlink local.source-observer`.
This leaves the fork and the Obsidian plugin in place.

**Fallback B** requires a separate local macOS app and a working click on a
supported editor link. For example, an adapter for `cursor://file/…:3:4` could
accept only file locations, resolve the canonical file under a fixed workspace,
validate the coordinates and send the encoded relative URI to Obsidian using
`NSWorkspace.open`. It must never pass URL input to a shell. Registering the
adapter would affect other apps using that scheme and needs separate approval.
An adapter cannot recover clicks that never reach macOS. This plugin installs
no adapter or system handlers.

## Installation

1. Copy `main.js`, `styles.css`, and `manifest.json` into `<vault>/.obsidian/plugins/source-observer/`
2. Enable the plugin in **Settings → Community plugins**
3. Click the `</>` icon in the ribbon or run **Open Source Observer** from the command palette

## Development

```bash
git clone https://github.com/Foksler/obsidian-source-observer.git
cd obsidian-source-observer
npm ci
npm run dev    # watch mode
npm run build  # production build
```

Use Node.js 24 or newer. CI checks Node.js 24 and 26; release builds use Node.js 24.
To install a build, copy the three release files
from the repository root as described above; preserve an existing `data.json`
when updating the plugin. This repository is not installed through the Obsidian
community catalog automatically.

## License

MIT

## Local code navigation

Enable **Settings → Source observer → Replace Obsidian file explorer** to put
source folders, folder tabs, search and Git changes in the left Files panel while
Source Observer is active. Selecting its main tab or ribbon icon shows the source
tree; switching to a note restores Obsidian's Files panel. Clicking within the
sidebar keeps the current workspace context. Code and diffs open in the main tab.
Switching the setting off, closing Source Observer or disabling the plugin restores
Files. Moving the tree preserves open source files and folder state; the setting
is off by default.

**Changes** and its resize divider appear only for a Git working tree. Selecting a
folder in the tree or opening a source file selects its owning repository, including
nested repositories and Git worktrees. A non-Git selection hides the section.

**Search everywhere** handles quick open and workspace search in a single modal. Press
**Shift twice** while Source Observer has focus or run the **Search everywhere**
command. **All** searches files,
PHP and Go symbols, the plugin's navigation actions and every text occurrence. Named
results and text matches share a compact list above a read-only source preview.
**Search filters** (or **F6**) reveals the folder scope and search options. **Search in**
selects all open folders or a specific folder; choosing a result switches to its
folder before opening the file. Overlapping folders do not duplicate matches.
Text totals cover the entire search, with **Load more** exposing results beyond
the first page. An empty **All** query shows
files opened during this view session. **Files**, **Classes**, **Symbols**,
**Actions** and **Text** narrow the search. **Tab / Shift+Tab** changes category,
**↑↓** or a single click previews a result; **Enter** or a double-click opens it.
**Esc** closes the window. The window has no close button.
**Ctrl+↑ / Ctrl+↓** jumps to the first or last result.
**Alt+↓ / Alt+↑** jumps to text or named results. The query, filters and
folder scope are retained when you reopen the window during this view session.
**Cmd/Ctrl+P** opens **Files**. **Cmd/Ctrl+Shift+F** opens a separate **Find in files** window.
Text supports match case, whole words, regex and include/exclude globs;
file lookup supports fuzzy names, CamelCase abbreviations and path filters.
The modal's worktree toggle applies to files and text for that window; PHP
indexing follows the plugin's **Include worktrees** setting. **Classes** and
**Symbols** require PHP language navigation. Document symbols continue using
the current-file picker. Results come from the selected folders and local PHP
server; the plugin makes no network requests for search. This implements the
source-navigation parts of Search Everywhere, without PhpStorm's Git,
calculator, global IDE settings or plugin-management providers.

**Find in files** searches only the active folder tab. Its area tabs select
**In Project** (the active folder), **Module** (a Composer project inside it),
**Directory** (a selected directory, optionally recursive), or **Scope**
(project files, open files, the current file or a custom path scope). When the
file tree has focus, the shortcut starts in **Directory** using the selected
folder or the selected file's parent. The directory remains editable, within
the active folder. Include/exclude globs are relative to the selected search
root; comma-separated file masks such as `*.php,*.ts` further restrict results.
Match case, whole words, regex and worktree inclusion are available.
The file mask sits in the window header. **Search filters** reveals the path
filters and worktree toggle above the search field. Result snippets show syntax colors and highlighted
matches; the preview header separates the filename from its relative directory.
The **?** button beside **.*** opens a regular expression syntax reference with
examples. Closing help restores the search field without changing the query.
Click a row or use **↑↓** to inspect its source in the lower preview without
changing the main file. **Enter** or a double-click opens the matching location.
Drag the horizontal divider to resize results and preview in either search window;
the divider also supports **↑↓** when focused.
**Load more** reveals further results while the
counter covers the entire search. Query and filter state are retained per
folder while the view is open.

The first four entries in **Settings → Source observer → Keyboard shortcuts**
match the toolbar from left to right. **Open new project** and **Locate current
file in tree** start unassigned. **Go back** and **Go forward** default to
**Cmd/Ctrl+[** and **Cmd/Ctrl+]**.

Select a shortcut field and press the desired combination. **Clear shortcut**
removes it and **Restore default shortcut** restores its default. Conflicting
assignments are rejected. Changes apply immediately while Source Observer has focus.
**Double shift search** can be disabled independently. Plugin commands can
also receive global shortcuts in Obsidian's **Hotkeys** settings.

This desktop plugin reads the folder you select outside the vault. Navigation,
search and diffs never change the codebase. Only two things do: typing in the
code viewer, and the file context menu, which creates empty files and folders
and moves entries to the system Trash.

- **Editing:** edits are written to disk one second after the last keystroke,
  when you switch to another file, tab, folder, diff or preview, when you close
  the view, and on Cmd+S (Ctrl+S). Undo history belongs to the open file and
  resets when another file replaces it. Line endings (LF or CRLF) and a UTF-8
  BOM are kept. Files that are not valid UTF-8, such as images, open read-only.
- **Changes on disk:** a file opened without unsaved edits reloads when it
  changes on disk, e.g. when an agent edits it in a terminal. A save first checks
  that the file still holds the text the editor loaded; if it changed or was
  removed, a dialog asks whether to overwrite (or recreate) it with your edits or
  discard them and load the disk version.

- **Language navigation:** Cmd-click (Ctrl-click on Windows/Linux) or F12 opens a
  definition. On a declaration, the same shortcut shows usages next to the symbol.
  Multiple definitions also open there. Type to filter by path, use ↑/↓ and Enter or
  click to jump, and press Escape to dismiss. Shift+F12 opens the full references panel.
  Both actions are also available under **Search everywhere → Actions**.
  Select a result to navigate to its file. Hover displays documentation from the enabled language server.
  Use Cmd+[ / Cmd+] or the toolbar arrows to return and move forward.
- **Symbols:** Cmd+Alt+O lists the current PHP or Go file's symbols. Cmd+T searches
  workspace symbols across enabled languages, including nested Composer and Go projects.
  These actions are also available in the command palette.
- **Quick open:** Cmd+P or Cmd+Shift+O opens **Files** in Search Everywhere,
  regardless of the current file or language navigation settings.
  On Windows/Linux use Ctrl instead of Cmd. Type a filename, abbreviation or
  path/name terms, use the arrow keys to select a result and Enter to open it;
  Escape closes the window. Matching ignores case and tolerates gaps:
  `DashboardController` also finds `DashboardStatsController.php`, and exact
  filename matches rank first. The **Quick open file** command opens
  the same window. These shortcuts apply while Source Observer has focus.
- **Search:** Cmd+Shift+F opens **Find in files**. The file-tree filter uses the
  same fuzzy filename matching as quick open. Match case, whole word, regular
  expressions and include/exclude globs are available. Content search respects ignore files and
  skips dependency/build folders. File search and the file-tree filter share a
  cached filename index, including `vendor` and ignored source files; both skip
  `.git`, `.obsidian` and `node_modules`. The hidden-files and worktrees settings
  also apply to quick open. Local ripgrep builds the index when available, with a local
  filesystem fallback; no search data leaves your computer. File creation,
  removal and renaming refresh the index in the background.
- **Worktrees:** duplicate checkouts are excluded by default. Select **Include
  worktrees** in search or settings to show and index them. This restarts PHP
  indexing. The toggle bypasses parent ignore rules for worktree folders, while
  preserving each worktree’s own ignore files for content search and your search
  filters.
- **Tabs:** source files and diffs have separate closable tabs; switching source
  tabs restores cursor and scroll positions. Long tab rows wrap.
  Arrow keys switch focused tabs.
- **Locate:** the crosshair toolbar button **Locate current file in tree** reveals
  the active source or diff file, expands its parent folders, clears the tree
  filter and scrolls to the selected file. It is also available in **Actions**.
- **Folder icons:** bundled Material Icon Theme artwork identifies common project
  folders such as app, config, database, routes and tests. A right-pointing chevron
  marks a collapsed folder; a downward chevron and open icon mark an expanded one.
- **Context menu:** right-click a file or folder (including the project root and
  filtered files) for **New file…**, **New folder…**, **Copy path**,
  **Copy relative path**, **Reveal in Finder**, and **Open in terminal**. Relative paths start at the active project folder
  (`.` for the root itself); **Copy path** uses the absolute path.
  On macOS, Terminal opens the selected directory or
  the file's parent; other desktop platforms support copying and revealing only.
  **Shift+F10** opens the same menu for the focused tree row.
- **Git:** select **Hide Git changes** to reduce the panel to its header at the
  bottom of the sidebar; select **Restore Git changes** to expand it. The choice
  persists across reloads. Drag the horizontal border above **Changes** to resize
  the panel; it starts at its minimum height of 80px so Files uses the maximum
  available space.
- **Appearance:** Cursor Monokai Pro includes a PHP token palette,
  JetBrains Mono, ligatures, 15px text, four-space tabs and the 120-column ruler.
  Install JetBrains Mono locally for exact font rendering. CodeMirror uses a
  different syntax grammar from Cursor, so some token coloring may differ.

PHP navigation requires a local Node.js executable and Intelephense. The plugin
can auto-detect the server installed by Cursor/VS Code, or you can set both paths
in **Settings → Source observer**. It starts one local server per project, stores
its index under `~/.cache/source-observer-intelephense`, disables telemetry and
stops servers when the view closes. No code is uploaded to an external service.
An optional Intelephense licence is not required for definitions, references,
hover or symbols. Go navigation is opt-in: enable **Go language server** in **Settings → Source observer**.
Install Go and `gopls` (`go install golang.org/x/tools/gopls@latest`), then set
**Go path** and **Gopls path** if auto-detection does not find them. The plugin
launches gopls directly and makes the selected Go executable available on its PATH.
A containing `go.work` takes precedence over `go.mod`; nested modules are discovered
for workspace symbol search. `go.mod`, `go.work` and sum files also use their
corresponding gopls language identifiers. Worktrees are excluded by default.
Gopls may download dependencies through the Go module proxy while resolving imports.
Switching folders, changing navigation settings, restarting navigation or closing
the view stops the old server processes. Go to implementation and refactoring
are not exposed.

Run the checks with Node.js 24 or newer: `npm test`, `npm run lint` and `npm run build` before installing the three
release files into `<vault>/.obsidian/plugins/source-observer/`. Real-server
tests are skipped when their binaries are absent; search/framing tests always run.
For Go integration tests with explicit paths, set `SOURCE_OBSERVER_GO` and
`SOURCE_OBSERVER_GOPLS` to the executable paths before running `npm test`.

For an opt-in filename benchmark against Cursor's bundled ripgrep, run
`node tests/searchBenchmark.mjs /absolute/project/path StatsController 10`.
The comparison uses identical file coverage and worktree exclusions. It measures
the search engines rather than Cursor's interface, and does not flush OS caches.
