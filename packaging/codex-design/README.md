# Codex Design {{VERSION}}

Codex Design packages the repository's `codex-design` skill, deterministic CLI,
canvas-first Workbench, schemas, and JavaScript runtime dependencies. It works
locally and does not connect to a hosted service.

先看中文版的 [介绍、安装与使用说明](INTRODUCTION.md)。

## Requirements

- Codex app or CLI with plugin support.
- Node.js `>=20.19.0`. If `node` is not on `PATH`, Codex can use the Node.js
  executable returned by its workspace dependency loader.
- Playwright-managed Chromium for `preview-check` and `verify`. The browser is
  intentionally not embedded in this cross-platform plugin.

## Install from the marketplace bundle

1. Unzip `codex-design-marketplace-{{VERSION}}.zip`.
2. Add the extracted marketplace root:

   ```bash
   codex plugin marketplace add /absolute/path/to/codex-design-marketplace-{{VERSION}}
   ```

3. Install the plugin:

   ```bash
   codex plugin add codex-design@codex-design-local --json
   ```

4. Start a new Codex task and ask it to use `$codex-design`.

The separate `codex-design-plugin-{{VERSION}}.zip` contains one plugin root for a
skills-only upload or for placement inside another marketplace.

## Runtime checks

From the installed plugin root:

```bash
node scripts/codex-design.mjs doctor
node scripts/codex-design.mjs --help
```

`doctor` reports whether the packaged runtime and a Playwright-managed Chromium
executable are present. If Chromium is missing, install it explicitly:

```bash
node scripts/codex-design.mjs install-browser
```

Installing the browser downloads a platform-specific binary. It is never run as
an automatic plugin installation hook.

## Product boundary

The Workbench writes only a local `.codex-design` publication. A verified handoff
creates a request for the Codex conversation; it does not modify the target
project by itself.
