# md-task-list

Turn any markdown file with `- [ ]` checkboxes into an interactive web checklist. Toggling a box in the browser writes the change back to the file on disk; editing the file in your editor live-reloads the browser.

## Usage

No install required — run it straight from GitHub with `npx`:

```bash
npx github:girvo/md-task-list ./my-tasks.md
```

That clones the repo on first run, installs deps, picks a free port, opens your browser, and serves the file.

## Install globally

If you'd rather have it on your `PATH`:

```bash
npm install -g github:girvo/md-task-list
md-task-list ./my-tasks.md
```

Pin to a tag or branch with a suffix: `github:girvo/md-task-list#v1.0.0`.

To update, re-run the same install command.

## What it renders

- `# Heading` → page title
- `## Heading` → collapsible section card with its own progress bar
- `### Heading` → subsection label
- `- [ ]` / `- [x]` → interactive checkbox (toggling writes back to the file)
- `- item` → plain bullet
- ` ``` ` fenced blocks → styled code snippets (checkboxes inside fences are left alone)

The sticky header shows overall progress across the whole document.

## How it works

- Express server on a random free port, single inline HTML page, no build step
- `chokidar` watches the markdown file; changes are pushed to the browser over a WebSocket
- Toggles are byte-preserving: only the single character inside `[ ]` is rewritten

## Requirements

Node.js 18+ (for native `fetch` and ESM dynamic import of `open`).
