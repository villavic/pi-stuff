# pi-stuff

Personal Pi coding-agent extensions.

## CI

[![CI](https://github.com/villavic/pi-stuff/actions/workflows/ci.yml/badge.svg)](https://github.com/villavic/pi-stuff/actions/workflows/ci.yml)
[![Publish](https://github.com/villavic/pi-stuff/actions/workflows/publish.yml/badge.svg)](https://github.com/villavic/pi-stuff/actions/workflows/publish.yml)

## Extensions

- **kilo-resolved-model** — Shows which model the `kilo-auto`/`free` router actually selected, and surfaces it in the pi-bar status bar.
- **pi-prompt-rewriter** — Rewrites system prompts and tool descriptions/payloads using configurable rules, including project-scoped rule sets.
- **prompt-capture** — Captures outgoing LLM requests (system prompt, tools, transcript) to `.pi/prompt-capture/` for inspection and analysis. Implementation: `extensions/prompt-capture/index.ts`.
- **no-heredoc** — Blocks shell heredocs (`<<`) in `bash` tool calls via a tree-sitter-bash AST check. Implementation: `extensions/no-heredoc/index.ts`.
- **no-inline-edit** — Blocks bash calls whose inline interpreter program reads a file and writes content back to the same path, and in-place editor flags (`sed -i`, `perl -i`), by parsing the command and the program text with tree-sitter. Implementation: `extensions/no-inline-edit/index.ts`.

## Install

```bash
pi install npm:@villavic/pi-prompt-rewriter
```

## Test

```bash
pi -e ./extensions/pi-prompt-rewriter/index.ts
node tests/test-rewriter.mjs
pi -e ./extensions/no-inline-edit/index.ts
node lab/probes/p98-inline-gate.mjs
node lab/probes/p99-prompt-capture.mjs
```

`lab/probes/*.mjs` and `tests/test-*.mjs` are what CI runs; a probe exits
non-zero when a check fails.

## Vendored grammars

`extensions/no-inline-edit/grammars/` holds tree-sitter WASM grammars copied
from their upstream packages. They are not dependencies of anything, so no
`npm update` notices when upstream fixes a parser bug or changes a licence.
`scripts/grammar-lock.json` records, for each grammar, the package and
version it came from, its sha256 and size, the licence it is redistributed
under, and the notice text — shipped only where that licence requires one.

Run the check before committing, and with `--strict` before tagging:

```bash
npm run check-grammars              # report drift, exit 0 unless something is broken
npm run check-grammars -- --strict  # drift fails too
npm run check-grammars -- --offline # file integrity only, no network
```

It compares each vendored file against its recorded hash, then asks the npm
registry whether the package has moved: a new version warns, a licence change
fails, and a licence text that no longer matches upstream fails. The
`grammars` job in `.github/workflows/ci.yml` runs the non-strict check, so
drift shows up as annotations on the run.

To refresh a grammar, copy upstream's `package/*.wasm` (and its licence text,
if one is required) over the vendored files, then update the version, hashes
and sizes in `scripts/grammar-lock.json`.