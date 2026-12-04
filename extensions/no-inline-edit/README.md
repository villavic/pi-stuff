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

None. What passes is decided by the parse alone. An exemption list would be
a hole rather than a feature: a prefix pattern such as `^git commit` exempts
the whole command line, so an inline edit appended to it, or nested in
`$( ... )` inside it, runs unexamined. To stop blocking, remove the package
(`pi remove <source>`) or launch Pi without
`-e ./extensions/no-inline-edit/index.ts`.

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
node lab/probes/p98-inline-gate.mjs   # 47 shapes, PASS/FAIL, exit 1 on FAIL
```

The probe loads the extension through `jiti`, evaluates every shape in
`lab/probes/corpus-inline-edit.json`, and prints the verdict with the
read and write forms that triggered it. It needs no model and no
sandbox.

## Debug log

While `DEBUG` is `true` at the top of `index.ts`, every bash call the
extension sees is appended to
`~/.pi/agent/extensions/no-inline-edit/logs/gate-YYYY-MM-DD.jsonl`, one
JSON object per line. Calls it allows are recorded too — that is the
point. A shape the gate does not catch looks exactly like an extension
that never ran, and only a record tells those two apart.

The toggle is that constant, not an environment variable: the log belongs
to the code under test, so a run and its log cannot disagree about which
build produced them. It ships `false`: flip it to `true` to trace a
session, then set it back before publishing, since an installed copy
would write the log for every user.

| field | what it holds |
| --- | --- |
| `event` | `load` once per process, then `bash` per call |
| `stage` | `no-command`, `no-candidate`, or `analyzed` |
| `command`, `cwd` | the call as typed |
| `decision` | `block` or `allow` |
| `note` | why nothing was analyzed at all |
| `unanalyzed` | languages whose grammar did not load |
| `steps` | per command: name, program after wrappers, `>` targets |
| `steps[].bodies` | inline program: language, clipped source, `parsed`, bindings |
| `steps[].bodies[].ops` | each read, seek or write found, and how it happened |
| `run` | pid plus start time, separating processes sharing a day |

`stage: "no-candidate"` means the cheap name test rejected the call before
any parsing, which is the commonest reason nothing is blocked. A `load`
record lists the wasm file each grammar resolved to; a `null` there means
that language's programs are allowed without analysis.

```bash
LOG=~/.pi/agent/extensions/no-inline-edit/logs
tail -n 20 "$LOG/gate-$(date +%F).jsonl" \
  | jq -r '[.stage, .decision // "-", .command] | join("  ")'
```
