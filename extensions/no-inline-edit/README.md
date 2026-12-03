# no-inline-edit

Rejects bash calls that read or modify a file by feeding source to an
interpreter on the command line, when models intentionally avoid using 
the harness file tools. Motivation: `python -c "open(p,'w').write(...)"`
carries the file content in the command itself, and no edit tool call
is recorded, so the change is invisible to the harness diff and to checkpoints.

## What it rejects

A bash call is blocked when a read (or seek) of a path and a write of
content to the same path are both detected inside inline program text,
or when an in-place editor flag is present.

Inline program flags: `python -c`, `ruby -e`, `node -e`/`-p`,
`perl -e`/`-E`, `lua -e`, `awk`/`gawk` program operand or `-e`, and the
same shapes nested in `bash -c`, pipelines, `$( ... )`, and behind
wrappers (`env`, `nohup`, `timeout`, `nice`, `xargs`).

In-place editor flags: `sed -i`, `gsed -i`, `perl -i`.

Detection is structural. `web-tree-sitter` parses the command line and
the language grammar parses the extracted program text, so a call is
identified by its callee and arguments, not by a keyword in the string:
`print("open is a word")` passes, `open(p, "w").write(s)` does not.

## What it does not reject

- Pure writes of inline content (`fs.writeFileSync(p, text)` with no
  prior read). The rule is read-then-write to the same path.
- Pure reads.
- Script files: `python x.py`, `awk -f prog.awk data`.
- `sed`, `perl`, `ex` invocations without an in-place flag.
- Shell heredocs (`<<`): `@villavic/no-heredoc` rejects those.
- `awk -i inplace`, which has no in-place flag in the bash grammar.
- Anything the parse cannot resolve to a read plus a write on one path.

## Configuration

`config.json`, same shape in both locations; a project config replaces
the global one:

- `~/.pi/agent/extensions/no-inline-edit/config.json`
- `<project>/.pi/extensions/no-inline-edit/config.json`

```json
{
  "mode": "strict",
  "allow": ["^git commit", "^node lab/probes/"]
}
```

| Field  | Type     | Default | Meaning                                      |
| ------ | -------- | ------- | -------------------------------------------- |
| mode   | string   | strict  | read+write + in-place; writes = in-place only |
| allow  | string[] | []      | Regex sources matched against the command    |

An unreadable or malformed config is reported at session start and the
nearest valid config is used. A config change needs a Pi reload to take
effect.

## Dependencies

`web-tree-sitter` is the only runtime dependency. The WASM grammars —
bash, python, ruby, javascript, lua, awk — are vendored under
`extensions/no-inline-edit/grammars/` with their licence texts,
because the grammar packages declare a native `tree-sitter` peer and
`tree-sitter-lua` ships no WASM at all. Resolution order is the
vendored file, then this package, then `~/.pi/agent/npm`, so a plain
`pi -e ./extensions/no-inline-edit/index.ts` works from a checkout.

## Verify

```bash
npm run typecheck
node lab/probes/p98-inline-gate.mjs   # 37 shapes, PASS/FAIL, exit 1 on FAIL
```

The probe loads the extension through `jiti`, evaluates every shape in
`lab/probes/corpus-inline-edit.json`, and prints the verdict with the
read and write forms that triggered it. It needs no model and no
sandbox.
